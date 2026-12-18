import type { FloorDelta, FloorTimeMark, ProjectedGraph } from '../types/graph';
import type { LlmApiPreset } from '../types/settings';
import { simulationPredicates, collectSimulationEntityIds, isSimulationEnabledForChat, nextSimulationCreatedAt, selectEligibleDirectorSeeds, type FactionStateRecord, type NpcAgendaRecord, type ProjectedSimulation, type SimulationItem, type SimulationItemGroup, type SimulationSettings, type SimulationTickRecord, type SimulationVisibility, type TensionReason, type WorldEventClock } from '../types/simulation';
import { devLogger, redactText, type DevLogger } from './devLogger';
import { parseModelJson, splitLeadingThinking } from './extractor';
import type { LlmClient, LlmMessage } from './llmClient';
import { parseFloorTimeMark } from './timeline';
import { resolveSimulationStage } from './tensionEngine';
import { commitValidatedSimulationItem, observableSimulationSummary, SIMULATION_GROUPS } from './simulationLedger';
import { buildNpcPlannerBatches, planWorldSimulation, plannerSeeds, validateProposedNpcAgendas } from './simulationPlanner';
export { buildIsolatedNpcPlannerPrompt, groupOffstageActorsByView, validateProposedNpcAgendas } from './simulationPlanner';

export interface SimulationPromptInput {
  chatId: string; floorId: number; swipeId: number; mode: 'ripple' | 'epoch';
  graph: ProjectedGraph; simulation: ProjectedSimulation; settings: SimulationSettings;
  shockEntityIds: string[]; triggeredSeedIds: string[];
  activeEntityIds?: string[]; delta?: FloorDelta; timeAdvance?: FloorTimeMark;
  tensionReasons?: TensionReason[];
  now?: number;
  retryTickId?: string;
  groupActorIds?: readonly string[];
}
const cognitiveKinds = new Set(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
export function buildSimulationPrompt(input: SimulationPromptInput, validatedAgendas?: readonly NpcAgendaRecord[]): LlmMessage[] {
  const { graph, simulation, settings } = input;
  if (!isSimulationEnabledForChat(settings, input.chatId) || !Object.values(settings.modules).some(Boolean)) return [];
  const panoramic = input.mode === 'epoch';
  const planNpcs = settings.modules.npcAutonomy && !validatedAgendas;
  const seeds = selectEligibleDirectorSeeds(simulation, input.mode, input.triggeredSeedIds);
  const stage = resolveSimulationStage(graph, input.floorId, input.activeEntityIds, input.delta);
  const roots = new Set([
    ...input.shockEntityIds, ...stage.onstageEntityIds, ...stage.newlyOffstageCharacterIds, ...seeds.flatMap(seed => seed.involvedEntityIds),
    ...(planNpcs ? [...simulation.npcAgendas.values()].filter(item => item.status === 'active' && item.offstage).flatMap(collectSimulationEntityIds) : []),
    ...(settings.modules.factionDynamics ? [...simulation.factionStates.values()].filter(item => item.status === 'active').flatMap(collectSimulationEntityIds) : []),
  ]);
  const selected = new Set(roots);
  const edges = [...graph.edges.values()].filter(edge => edge.sourceFloor <= input.floorId && edge.validFromFloor <= input.floorId
    && (edge.invalidAtFloor === undefined || input.floorId < edge.invalidAtFloor));
  // Traverse a frozen frontier per round, so graph iteration order never expands beyond two hops.
  for (let hop = 0; hop < 2; hop++) {
    const frontier = new Set(selected);
    for (const edge of edges) if (frontier.has(edge.fromId) || frontier.has(edge.toId)) { selected.add(edge.fromId); selected.add(edge.toId); }
    for (const event of graph.events.values()) if (frontier.has(event.id) || [...event.actorIds, ...event.targetIds].some(id => frontier.has(id))) {
      selected.add(event.id); [...event.actorIds, ...event.targetIds].forEach(id => selected.add(id));
    }
  }
  const related = (item: SimulationItem) => item.status === 'active' && (panoramic || collectSimulationEntityIds(item).some(id => selected.has(id)));
  const limit = panoramic ? 48 : 16;
  const compact = (item: SimulationItem) => ({ id: item.id, summary: item.summary.slice(0, 300), visibility: item.visibility, status: item.status, involvedEntityIds: item.involvedEntityIds,
    ...(item.locked ? { locked: true } : {}), ...(item.observableSummary ? { observableSummary: item.observableSummary.slice(0, 240) } : {}),
    ...(item.linkedOpenLoopId !== undefined ? { linkedOpenLoopId: item.linkedOpenLoopId } : {}),
    ...(item.requiredStateEdgeIds !== undefined ? { requiredStateEdgeIds: item.requiredStateEdgeIds } : {}),
    ...(item.sourceEventIds !== undefined ? { sourceEventIds: item.sourceEventIds } : {}) });
  const offstageIds = new Set(stage.offstageCharacterIds);
  const priority = (entity: { id: string; kind: string }) => offstageIds.has(entity.id) ? 3 : entity.kind === 'faction' ? 2 : roots.has(entity.id) ? 1 : 0;
  const selectedEntities = [...graph.entities.values()].filter(entity => (panoramic || selected.has(entity.id) || offstageIds.has(entity.id)
    || (settings.modules.factionDynamics && entity.kind === 'faction' && entity.firstFloor <= input.floorId))
    && (entity.kind !== 'faction' || settings.modules.factionDynamics))
    .sort((a, b) => priority(b) - priority(a) || b.lastFloor - a.lastFloor || a.id.localeCompare(b.id))
    .slice(0, panoramic ? 120 : 40);
  const payload: Record<string, unknown> = {
    mode: input.mode, floorId: input.floorId,
    onstageEntityIds: [...stage.onstageEntityIds].sort(),
    offstageEntityIds: selectedEntities.filter(entity => offstageIds.has(entity.id)).map(entity => entity.id),
    entities: selectedEntities.map(({ id, name, kind, summary }) => ({ id, name, kind,
      summary: validatedAgendas && kind === 'character' ? '' : summary.slice(0, 240), onstage: stage.onstageEntityIds.has(id) })),
    recentEvents: [...graph.events.values()].filter(event => panoramic || selected.has(event.id)).sort((a, b) => b.floorId - a.floorId || a.id.localeCompare(b.id))
      .slice(0, panoramic ? 50 : 16).map(({ id, modality, atom, actorIds, targetIds, openLoop }) => ({
        id, modality, atom: atom.slice(0, 360), actorIds, targetIds,
        ...(openLoop ? { openLoop: { id: openLoop.id, status: openLoop.status, description: openLoop.description.slice(0, 160),
          triggerCondition: openLoop.triggerCondition.slice(0, 160) } } : {}),
      })),
    knowledgeGaps: validatedAgendas ? undefined : edges.filter(edge => cognitiveKinds.has(edge.kind) && (panoramic || selected.has(edge.fromId) || selected.has(edge.toId)))
      .slice(0, panoramic ? 80 : 24).map(({ kind, fromId, toId, label, detail }) => ({ kind, fromId, toId, label: label.slice(0, 160), ...(detail ? { detail: detail.slice(0, 240) } : {}) })),
    directorSeeds: seeds.map(({ id, instruction, visibility, involvedEntityIds }) => ({ id, instruction: instruction.slice(0, 800), visibility, involvedEntityIds })),
  };
  const hasItemModules = settings.modules.causalRipple || planNpcs || settings.modules.factionDynamics || settings.modules.dynamicEvents;
  const schema: Record<string, unknown> = {
    thought: hasItemModules
      ? '①正文事实、锁定约束与在场/离场名单 ②离场角色、势力、认知差与导演指令 ③本次幕后进展、进度与时间 ④可见度与可感知迹象 ⑤结构依赖继承或解除'
      : '①正文事实、锁定约束与玩家选择 ②导演指令与时间推进',
  };
  const common = { id: 'string', summary: 'internal summary', visibility: 'latent|rumor|surfaced', status: 'active|resolved|diverged', involvedEntityIds: ['entity ID'], sourceEventIds: ['event ID'], linkedOpenLoopId: 'optional open loop ID', requiredStateEdgeIds: ['STATE edge ID'], observableSummary: '表面可感知迹象' };
  if (settings.modules.causalRipple) {
    payload.causalBeats = [...simulation.causalBeats.values()].filter(related).slice(0, limit).map(item => ({ ...compact(item), ...(item.causeEventIds !== undefined ? { causeEventIds: item.causeEventIds } : {}) }));
    schema.causalBeats = [{ ...common, causeEventIds: ['event ID'] }];
  }
  if (validatedAgendas) {
    payload.readOnlyNpcSignals = validatedAgendas.flatMap(item => {
      const observableSummary = observableSimulationSummary(item);
      return observableSummary ? [{ entityId: item.entityId, observableSummary }] : [];
    });
  }
  if (planNpcs) {
    payload.npcAgendas = [...simulation.npcAgendas.values()].filter(related).slice(0, limit).map(item => ({ ...compact(item), entityId: item.entityId, goal: item.goal.slice(0, 240), offstage: item.offstage }));
    schema.npcAgendas = [{ ...common, entityId: 'character ID', goal: '内部目标', offstage: true }];
  }
  if (settings.modules.factionDynamics) {
    payload.factionStates = [...simulation.factionStates.values()].filter(related).slice(0, limit).map(item => ({ ...compact(item), entityId: item.entityId, stance: item.stance.slice(0, 240) }));
    schema.factionStates = [{ ...common, entityId: 'faction ID', stance: '内部立场' }];
  }
  if (settings.modules.dynamicEvents) {
    payload.eventClocks = [...simulation.eventClocks.values()].filter(related).slice(0, limit).map(item => ({ ...compact(item), title: item.title.slice(0, 160), progress: item.progress, ...(item.triggerCondition ? { triggerCondition: item.triggerCondition.slice(0, 240) } : {}) }));
    schema.eventClocks = [{ ...common, title: '事件名', progress: 35, triggerCondition: '可选触发条件' }];
  }
  if (settings.modules.timeProgression) {
    if (simulation.effectiveClock) payload.effectiveClock = simulation.effectiveClock;
    if (input.timeAdvance) payload.timeAdvance = input.timeAdvance;
    schema.timeAdvance = { days: 1, slot: '晨|午|暮|夜', jump: 'optional time span' };
    if (panoramic) schema.chronicle = '跨过这段时间后的局势简报，把选择留给玩家';
  }
  const requiredEdges = new Set(Object.keys(schema).flatMap(group => {
    const rows = payload[group];
    return Array.isArray(rows) ? rows.flatMap(item => item.requiredStateEdgeIds ?? []) : [];
  }));
  const selectedIds = new Set(selectedEntities.map(entity => entity.id));
  payload.stateEdges = edges.filter(edge => edge.kind === 'STATE'
    && (requiredEdges.has(edge.id) || selectedIds.has(edge.fromId) || selectedIds.has(edge.toId)))
    .sort((a, b) => Number(requiredEdges.has(b.id)) - Number(requiredEdges.has(a.id))
      || b.sourceFloor - a.sourceFloor || a.id.localeCompare(b.id))
    .slice(0, panoramic ? 48 : 24)
    .map(({ id, fromId, toId, label, detail }) => ({ id, fromId, toId, label: label.slice(0, 160), ...(detail ? { detail: detail.slice(0, 240) } : {}) }));
  schema.triggeredSeedIds = ['本次实际执行的输入 directorSeeds ID'];
  const npcInstruction = validatedAgendas
    ? '离场行动已由独立规划器裁定，readOnlyNpcSignals 仅提供只读外部迹象，限于推演世界后果。'
    : planNpcs ? 'npcAgendas 记录 offstageEntityIds 离场角色在镜头外的动向（offstage 填 true）；角色回到前台或旧打算结束时，将原条目更新为 resolved 或 diverged 收尾。' : '';
  return [{ role: 'system', content: `你是 ChronoWeave World Pulse 后台世界推演器，采用“先思考、后执行”形式：直接输出单个合法 JSON 对象，先在顶层首字段 "thought" 用简明中文逐项核对，再输出其余已启用模块字段。输入仅作资料参考，以正文 FACT 为准，尊重人工锁定与否决，把决定权留给玩家。在场角色（onstageEntityIds）与眼前正在进行的场景由正文直接呈现，后台专注推进镜头外的离场角色（offstageEntityIds）、异地暗线、幕后势力和跨时段变化，按各角色已知信息与认知差行动。${npcInstruction}${settings.modules.causalRipple ? 'causalBeats 记录当前事件向镜头外、异地或后续时段扩散的连锁后果。' : ''}${settings.modules.dynamicEvents ? 'eventClocks 记录镜头外或跨时段的倒计时与暗线进程（eventClocks.progress 填 0~100 的数字）；眼前的即时倒计时交由正文推进。' : ''}${settings.modules.factionDynamics ? 'factionStates 记录势力在镜头外的整体策略与资源调动。' : ''}${hasItemModules ? '已有幕后条目在正文落地或失效时更新为 resolved 或 diverged 收尾；暂无新进展时对应数组留空 []。visibility 分 latent（暗流）、rumor（风声）、surfaced（已显露）；summary 写幕后实情，visibility 为 rumor 或 surfaced 时在 observableSummary 中只写现场能察觉的表面迹象，将内部动机与隐情留在 summary。更新已有条目时省略未改动字段即继承，依赖字段传空数组 [] 或 linkedOpenLoopId 空字符串 "" 即解除。' : ''}未使用的可选字段直接省略。${settings.modules.timeProgression ? 'timeAdvance 仅在时间推进时输出，days 填正整数。' : ''}仅输出下列已启用模块的 JSON。${panoramic ? '本次为全景推演，梳理离场角色与势力在这段时间内的变化。' : '本次为局部推演，只跟进受波及的离场角色与幕后连锁，保持精简。'}\n结构：${JSON.stringify(schema)}` }, { role: 'user', content: JSON.stringify(payload) }];
}
function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`推演 ${label} 必须是对象`);
  return value as Record<string, unknown>;
}
const string = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim() || (label === 'id' && ['__proto__', 'constructor', 'prototype'].includes(value))) throw new Error(`推演 ${label} 必须是非空文本`);
  return value;
};
function optionalText(value: unknown, label: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw new Error(`推演 ${label} 必须是非空文本`);
  return value.trim() ? value : undefined;
}
const strings = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(`推演 ${label} 必须是字符串数组`);
  return [...new Set(value)];
};
function parseProgress(value: unknown): number {
  const numeric = typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%?$/.test(value.trim())
    ? Number(value.trim().replace(/%$/, '')) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) throw new Error('推演 progress 必须是有限数值');
  return Math.max(0, Math.min(100, numeric));
}
function resolvePartialUpdateBase<Group extends SimulationItemGroup>(context: SimulationPromptInput, group: Group, id: string): SimulationTickRecord[Group][number] | undefined {
  const projected = context.simulation[group].get(id);
  if (!projected) return undefined;
  const active = new Map(context.simulation.activeFloorSwipes.map(source => [source.floorId, source.swipeId]));
  const matchesPath = (path: SimulationItem['sourcePath']) => !path || path.every(source => active.get(source.floorId) === source.swipeId);
  let latestTickItem: SimulationTickRecord[Group][number] | undefined;
  for (let index = context.simulation.ticks.length - 1; index >= 0; index--) {
    const tick = context.simulation.ticks[index];
    if (tick.status !== 'ok' || tick.mode === 'pulse' || !matchesPath(tick.sourcePath)) continue;
    latestTickItem = tick[group].find(item => item.id === id && matchesPath(item.sourcePath)
      && (!item.source || active.get(item.source.floorId) === item.source.swipeId));
    if (latestTickItem) break;
  }
  // Only fact-derived divergence may recover through a partial update; terminal and vetoed views cannot.
  if (latestTickItem) {
    return latestTickItem.status === 'active' && (projected.status === 'active' || projected.status === 'diverged')
      ? latestTickItem : undefined;
  }
  return projected.status === 'active' && !projected.locked ? projected : undefined;
}
function parseItem(value: Record<string, unknown>, id: string, context: SimulationPromptInput, existing: SimulationItem | undefined): SimulationItem {
  if (value.visibility != null && !['latent', 'rumor', 'surfaced'].includes(value.visibility as string)) throw new Error('推演 visibility 无效');
  const visibility = (value.visibility ?? existing?.visibility ?? 'latent') as SimulationVisibility;
  if (value.status != null && !['active', 'resolved', 'diverged', 'vetoed'].includes(value.status as string)) throw new Error('推演 status 无效');
  const item: SimulationItem = { id, summary: value.summary === undefined && existing ? existing.summary : string(value.summary, 'summary'), visibility,
    status: (value.status ?? existing?.status ?? 'active') as SimulationItem['status'],
    involvedEntityIds: value.involvedEntityIds === undefined && existing ? [...existing.involvedEntityIds] : strings(value.involvedEntityIds, 'involvedEntityIds'),
    source: { floorId: context.floorId, swipeId: context.swipeId }, sourcePath: context.simulation.activeFloorSwipes.filter(path => path.floorId <= context.floorId).map(path => ({ ...path })) };
  if (!item.sourcePath!.some(path => path.floorId === context.floorId)) item.sourcePath!.push(item.source!);
  for (const key of ['sourceEventIds', 'requiredStateEdgeIds'] as const) if (value[key] != null) item[key] = strings(value[key], key);
  if (value.preconditions !== undefined) {
    if (!Array.isArray(value.preconditions)) throw new Error('推演 preconditions 必须是数组');
    item.preconditions = value.preconditions.map(entry => {
      const condition = record(entry, 'precondition');
      const predicate = simulationPredicates.find(key => key === condition.predicate);
      if (!predicate) throw new Error('推演 precondition.predicate 无效');
      return { subject: string(condition.subject, 'subject'), predicate, expectedValue: string(condition.expectedValue, 'expectedValue') };
    });
  }
  for (const key of ['linkedOpenLoopId', 'observableSummary'] as const) if (value[key] != null) {
    if (typeof value[key] !== 'string') throw new Error(`推演 ${key} 必须是文本`);
    item[key] = value[key];
  }
  if (value.observableSummary === undefined && existing?.observableSummary !== undefined) item.observableSummary = existing.observableSummary;
  return item;
}
export function parseSimulationResponse(raw: string, context: SimulationPromptInput): SimulationTickRecord {
  return parseSimulationOutcome(raw, context).tick;
}
function createSimulationTick(context: SimulationPromptInput): SimulationTickRecord {
  const sourcePath = context.simulation.activeFloorSwipes.filter(path => path.floorId <= context.floorId).map(path => ({ ...path }));
  if (!sourcePath.some(path => path.floorId === context.floorId)) sourcePath.push({ floorId: context.floorId, swipeId: context.swipeId });
  const createdAt = nextSimulationCreatedAt(context.simulation, context.now);
  return { sourcePath, id: context.retryTickId ?? `${context.mode}_${context.floorId}_${context.swipeId}_${createdAt}`, mode: context.mode, status: 'ok', createdAt,
    tension: { value: 0, lastLlmFloorId: context.floorId, reasons: context.tensionReasons ?? context.simulation.tension.reasons }, npcAgendas: [], factionStates: [], eventClocks: [], causalBeats: [], triggeredSeedIds: [] };
}

function parseSimulationOutcome(raw: string, context: SimulationPromptInput, baseTick = createSimulationTick(context), logger = devLogger): { tick: SimulationTickRecord; thought: string; executionOutput: Record<string, unknown> } {
  const stage = resolveSimulationStage(context.graph, context.floorId, context.activeEntityIds, context.delta);
  const offstageCharacterSet = new Set(stage.offstageCharacterIds);
  const knownCharacterSet = new Set([...context.graph.entities.values()]
    .filter(entity => entity.kind === 'character' && entity.firstFloor <= context.floorId).map(entity => entity.id));
  const { outerThought } = splitLeadingThinking(raw);
  const output = parseModelJson(raw);
  const innerThought = typeof output.thought === 'string' ? output.thought.trim() : '';
  const thought = [outerThought, innerThought].filter(Boolean).join('\n\n');
  const { thought: _discardedThought, ...executionOutput } = output;
  const tick: SimulationTickRecord = {
    ...baseTick, npcAgendas: [], factionStates: [], eventClocks: [], causalBeats: [], triggeredSeedIds: [],
  };
  const actors = context.groupActorIds && new Set(context.groupActorIds);
  const groups = { npcAgendas: 'npcAutonomy', factionStates: 'factionDynamics', eventClocks: 'dynamicEvents', causalBeats: 'causalRipple' } as const;
  const seen = new Set<string>();
  let firstError: unknown;
  function attempt(group: string, parse: () => void, index?: number) {
    try { parse(); }
    catch (error) {
      firstError ??= error;
      logger.log('warn', 'simulation', '跳过无效推演条目', { floorId: context.floorId, group, index, actorIds: context.groupActorIds, error });
    }
  }
  function append(group: SimulationItemGroup, raw: unknown) {
    const value = record(raw, 'item');
    const id = string(value.id, 'id');
    if (actors) {
      const previous = context.simulation.npcAgendas.get(id);
      const owner = string(value.entityId ?? previous?.entityId, 'entityId');
      if (!actors.has(owner) || !offstageCharacterSet.has(owner)
        || previous && (previous.locked || previous.status === 'vetoed' || previous.entityId !== owner)) return;
    }
    if (seen.has(id)) {
      logger.log('warn', 'simulation', '跳过同一响应中的重复推演条目', { floorId: context.floorId, group, id });
      return;
    }
    const base = resolvePartialUpdateBase(context, group, id);
    const item = parseItem(value, id, context, base);
    if (group === 'npcAgendas') {
      const existing = base as NpcAgendaRecord | undefined;
      const offstage = value.offstage === undefined && existing ? existing.offstage : value.offstage;
      if (typeof offstage !== 'boolean') throw new Error('推演 offstage 必须是布尔值');
      const entityId = value.entityId === undefined && existing ? existing.entityId : string(value.entityId, 'entityId');
      const goal = value.goal === undefined && existing ? existing.goal : string(value.goal, 'goal');
      if (actors) {
        if (!offstage) return;
        tick.npcAgendas.push({ ...item, entityId, goal, offstage, propagationStage: 'proposed' });
      } else if (item.status === 'active') {
        if (!offstage || !offstageCharacterSet.has(entityId)) return;
        tick.npcAgendas.push({ ...item, entityId, goal, offstage });
      } else if (knownCharacterSet.has(entityId)) {
        tick.npcAgendas.push({ ...item, entityId, goal, offstage });
      } else if (existing) {
        tick.npcAgendas.push({ ...item, entityId: existing.entityId, goal, offstage });
      } else return;
    } else if (group === 'factionStates') {
      const existing = base as FactionStateRecord | undefined;
      const entityId = value.entityId === undefined && existing ? existing.entityId : string(value.entityId, 'entityId');
      const stance = value.stance === undefined && existing ? existing.stance : string(value.stance, 'stance');
      tick.factionStates.push({ ...item, entityId, stance });
    } else if (group === 'eventClocks') {
      const existing = base as WorldEventClock | undefined;
      const title = value.title === undefined && existing ? existing.title : string(value.title, 'title');
      const progress = value.progress === undefined && existing ? existing.progress : parseProgress(value.progress);
      const triggerCondition = value.triggerCondition === undefined ? existing?.triggerCondition : optionalText(value.triggerCondition, 'triggerCondition');
      tick.eventClocks.push({ ...item, title, progress, ...(triggerCondition !== undefined ? { triggerCondition } : {}) });
    } else tick.causalBeats.push({ ...item, ...(value.causeEventIds != null ? { causeEventIds: strings(value.causeEventIds, 'causeEventIds') } : {}) });
    seen.add(item.id);
  }
  for (const group of SIMULATION_GROUPS) {
    if (actors && group !== 'npcAgendas') continue;
    if (!context.settings.modules[groups[group]] || output[group] == null) continue;
    const rows = output[group];
    attempt(group, () => {
      if (!Array.isArray(rows)) throw new Error(`推演 ${group} 必须是数组`);
      rows.forEach((row, index) => attempt(group, () => append(group, row), index));
    });
  }
  if (Object.values(context.settings.modules).some(Boolean) && output.triggeredSeedIds != null) {
    attempt('triggeredSeedIds', () => {
      const eligible = new Set(selectEligibleDirectorSeeds(context.simulation, context.mode, context.triggeredSeedIds).map(seed => seed.id));
      tick.triggeredSeedIds = strings(output.triggeredSeedIds, 'triggeredSeedIds').filter(id => eligible.has(id));
    });
  }
  if (!actors && context.settings.modules.timeProgression) {
    attempt('timeAdvance', () => {
      const advance = parseFloorTimeMark(context.timeAdvance ?? output.timeAdvance, context.graph.timeline);
      if (advance) tick.timeAdvance = advance;
    });
    attempt('chronicle', () => {
      const chronicle = optionalText(output.chronicle, 'chronicle');
      if (chronicle !== undefined) tick.chronicle = chronicle;
    });
  }
  // Empty arrays are a valid no-op. An entirely malformed response must remain retryable.
  if (firstError && !SIMULATION_GROUPS.some(group => tick[group].length)
    && !tick.triggeredSeedIds.length && !tick.timeAdvance && !tick.chronicle) throw firstError;
  return { tick, thought, executionOutput };
}
export class SimulationRunner {
  constructor(private readonly llm: Pick<LlmClient, 'complete'>, private readonly logger: DevLogger = devLogger) {}
  async run(input: SimulationPromptInput, preset: LlmApiPreset, signal?: AbortSignal): Promise<SimulationTickRecord> {
    signal?.throwIfAborted();
    const { graph, settings, simulation, floorId, mode } = input;
    const { modules } = settings;
    if (!isSimulationEnabledForChat(settings, input.chatId) || !Object.values(modules).some(Boolean)) {
      throw new Error('当前聊天未启用推演模块');
    }
    this.logger.log('info', 'simulation', 'World Pulse 推演开始', { mode, floorId });
    const stage = resolveSimulationStage(graph, floorId, input.activeEntityIds, input.delta);
    const eligible = plannerSeeds(input);
    const batches = modules.npcAutonomy ? buildNpcPlannerBatches(input, stage, eligible) : [];
    const world = planWorldSimulation(input, stage, eligible, batches);

    const tick = createSimulationTick(input);
    let llmCalls = 0, successes = 0;
    let lastError: unknown;
    const debug: Array<{ thought?: string; output: Record<string, unknown> }> = [];
    const execute = async (messages: LlmMessage[], context: SimulationPromptInput) => {
      signal?.throwIfAborted();
      llmCalls++;
      let raw: string | undefined;
      try {
        raw = await this.llm.complete(preset, messages, signal);
        signal?.throwIfAborted();
        const { tick: result, thought, executionOutput } = parseSimulationOutcome(raw, context, tick, this.logger);
        if (this.logger.debugLogging) debug.push({ ...(thought && { thought }), output: executionOutput });
        tick.triggeredSeedIds.push(...result.triggeredSeedIds);
        successes++;
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        lastError = error;
        this.logger.log('error', 'simulation', raw === undefined ? '推演批次调用失败' : '推演 JSON 校验失败', {
          mode, floorId, actorIds: context.groupActorIds, responseLength: raw?.length ?? 0, error,
          rawOutput: Array.from(redactText(raw ?? '')).slice(0, 6000).join('') });
      }
    };
    const ids = new Set<string>();
    const projectedId = (id: string) => SIMULATION_GROUPS.some(group => simulation[group].has(id));
    const append = (group: SimulationItemGroup, item: SimulationItem) => {
      const original = item.id;
      let id = original;
      if (ids.has(id) || !simulation[group].has(id) && projectedId(id)) {
        let suffix = llmCalls;
        do { id = `${original}_${suffix++}`; }
        while (ids.has(id) || projectedId(id));
        this.logger.log('warn', 'simulation', '推演条目 ID 冲突，已重新分配', { mode, floorId, group, original, id });
      }
      ids.add(id);
      (tick[group] as SimulationItem[]).push({ ...item, id });
    };
    for (const batch of batches) {
      const context = { ...input, groupActorIds: batch.actorIds, triggeredSeedIds: batch.seeds.map(s => s.id),
        simulation: { ...simulation, directorSeeds: batch.seeds } };
      const result = await execute(batch.messages, context);
      if (!result) continue;
      for (const agenda of validateProposedNpcAgendas(result.npcAgendas, context)) append('npcAgendas', agenda);
    }
    if (world) {
      const messages = buildSimulationPrompt(world, modules.npcAutonomy ? tick.npcAgendas : undefined);
      const result = await execute(messages, { ...world, settings: { ...settings, modules: { ...modules, npcAutonomy: false } } });
      if (result) {
        for (const group of ['factionStates', 'eventClocks', 'causalBeats'] as const) {
          for (const item of result[group]) {
            const validated = { ...item, propagationStage: 'validated' as const };
            append(group, commitValidatedSimulationItem(validated, simulation[group].get(item.id)));
          }
        }
        if (result.timeAdvance) tick.timeAdvance = result.timeAdvance;
        if (result.chronicle) tick.chronicle = result.chronicle;
      }
    }
    signal?.throwIfAborted();
    if (!llmCalls) return { ...tick, status: 'skipped', tension: structuredClone(simulation.tension) };
    if (!successes) throw lastError;
    // 世界批次失败时，成功的 NPC 批次仍应随用户指定的时间一起提交。
    if (modules.timeProgression && input.timeAdvance && !tick.timeAdvance) {
      const advance = parseFloorTimeMark(input.timeAdvance, graph.timeline);
      if (advance) tick.timeAdvance = advance;
    }
    this.logger.log('info', 'simulation', 'World Pulse 推演完成', { mode, floorId, llmCalls, swipeId: input.swipeId,
      npcAgendas: tick.npcAgendas.length, factionStates: tick.factionStates.length, eventClocks: tick.eventClocks.length,
      causalBeats: tick.causalBeats.length, triggeredSeeds: tick.triggeredSeedIds.length,
      ...(this.logger.debugLogging && debug.length && { ...debug.at(-1), ...(tick.timeAdvance && { timeAdvance: tick.timeAdvance }),
        ...(debug.length > 1 && { requests: debug }) }) });
    return tick;
  }
}

import type { FloorDelta, FloorTimeMark, ProjectedGraph } from '../types/graph';
import type { LlmApiPreset } from '../types/settings';
import { collectSimulationEntityIds, isSimulationEnabledForChat, nextSimulationCreatedAt, selectEligibleDirectorSeeds, type ProjectedSimulation, type SimulationItem, type SimulationSettings, type SimulationTickRecord, type SimulationVisibility, type TensionReason } from '../types/simulation';
import { devLogger, type DevLogger } from './devLogger';
import { parseModelJson } from './extractor';
import { LlmClient, type LlmMessage } from './llmClient';
import { parseFloorTimeMark } from './timeline';

export interface SimulationPromptInput {
  chatId: string; floorId: number; swipeId: number; mode: 'ripple' | 'epoch';
  graph: ProjectedGraph; simulation: ProjectedSimulation; settings: SimulationSettings;
  shockEntityIds: string[]; triggeredSeedIds: string[];
  activeEntityIds?: string[]; delta?: FloorDelta; timeAdvance?: FloorTimeMark;
  tensionReasons?: TensionReason[];
  now?: number;
  retryTickId?: string;
}
const cognitiveKinds = new Set(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
export function buildSimulationPrompt(input: SimulationPromptInput): LlmMessage[] {
  const { graph, simulation, settings } = input;
  if (!isSimulationEnabledForChat(settings, input.chatId) || !Object.values(settings.modules).some(Boolean)) return [];
  const panoramic = input.mode === 'epoch';
  const seeds = selectEligibleDirectorSeeds(simulation, input.mode, input.triggeredSeedIds);
  const activeEntities = input.activeEntityIds ?? input.delta?.nextTurnHooks?.activeEntityIds
    ?? [...graph.events.values()].filter(event => event.floorId === input.floorId).flatMap(event => [...event.actorIds, ...event.targetIds]);
  const roots = new Set([...input.shockEntityIds, ...activeEntities, ...seeds.flatMap(seed => seed.involvedEntityIds)]);
  const selected = new Set(roots);
  const edges = [...graph.edges.values()].filter(edge => edge.invalidAtFloor === undefined);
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
  const payload: Record<string, unknown> = {
    mode: input.mode, floorId: input.floorId,
    entities: [...graph.entities.values()].filter(entity => (panoramic || selected.has(entity.id)) && (entity.kind !== 'faction' || settings.modules.factionDynamics))
      .sort((a, b) => Number(roots.has(b.id)) - Number(roots.has(a.id)) || b.lastFloor - a.lastFloor || a.id.localeCompare(b.id))
      .slice(0, panoramic ? 120 : 40).map(({ id, name, kind, summary }) => ({ id, name, kind, summary: summary.slice(0, 240) })),
    recentEvents: [...graph.events.values()].filter(event => panoramic || selected.has(event.id)).sort((a, b) => b.floorId - a.floorId || a.id.localeCompare(b.id))
      .slice(0, panoramic ? 50 : 16).map(({ id, modality, atom, actorIds, targetIds }) => ({ id, modality, atom: atom.slice(0, 360), actorIds, targetIds })),
    knowledgeGaps: edges.filter(edge => cognitiveKinds.has(edge.kind) && (panoramic || selected.has(edge.fromId) || selected.has(edge.toId)))
      .slice(0, panoramic ? 80 : 24).map(({ kind, fromId, toId, label, detail }) => ({ kind, fromId, toId, label: label.slice(0, 160), ...(detail ? { detail: detail.slice(0, 240) } : {}) })),
    directorSeeds: seeds.map(({ id, instruction, visibility, involvedEntityIds }) => ({ id, instruction: instruction.slice(0, 800), visibility, involvedEntityIds })),
  };
  const schema: Record<string, unknown> = {};
  const common = { id: 'string', summary: 'internal summary', visibility: 'latent|rumor|surfaced', status: 'active|resolved|diverged', involvedEntityIds: ['entity ID'], sourceEventIds: ['event ID'], linkedOpenLoopId: 'optional open loop ID', requiredStateEdgeIds: ['STATE edge ID'], observableSummary: '仅可感知的外部迹象；不能包含内部动机和秘密' };
  if (settings.modules.causalRipple) {
    payload.causalBeats = [...simulation.causalBeats.values()].filter(related).slice(0, limit).map(item => ({ ...compact(item), ...(item.causeEventIds !== undefined ? { causeEventIds: item.causeEventIds } : {}) }));
    schema.causalBeats = [{ ...common, causeEventIds: ['event ID'] }];
  }
  if (settings.modules.npcAutonomy) {
    payload.npcAgendas = [...simulation.npcAgendas.values()].filter(related).slice(0, limit).map(item => ({ ...compact(item), entityId: item.entityId, goal: item.goal.slice(0, 240), offstage: item.offstage }));
    schema.npcAgendas = [{ ...common, entityId: 'character ID', goal: '内部目标', offstage: true }];
  }
  if (settings.modules.factionDynamics) {
    payload.factionStates = [...simulation.factionStates.values()].filter(related).slice(0, limit).map(item => ({ ...compact(item), entityId: item.entityId, stance: item.stance.slice(0, 240) }));
    schema.factionStates = [{ ...common, entityId: 'faction ID', stance: '内部立场' }];
  }
  if (settings.modules.dynamicEvents) {
    payload.eventClocks = [...simulation.eventClocks.values()].filter(related).slice(0, limit).map(item => ({ ...compact(item), title: item.title.slice(0, 160), progress: item.progress, ...(item.triggerCondition ? { triggerCondition: item.triggerCondition.slice(0, 240) } : {}) }));
    schema.eventClocks = [{ ...common, title: '事件名', progress: '0..100', triggerCondition: '可选触发条件' }];
  }
  if (settings.modules.timeProgression) {
    if (simulation.effectiveClock) payload.effectiveClock = simulation.effectiveClock;
    if (input.timeAdvance) payload.timeAdvance = input.timeAdvance;
    schema.timeAdvance = { days: 'optional positive integer', slot: '晨|午|暮|夜', jump: 'optional time span' };
    if (panoramic) schema.chronicle = '跨越目标时间后的编年简报；不能代替玩家做决定';
  }
  const requiredEdges = new Set(Object.keys(schema).flatMap(group => {
    const rows = payload[group];
    return Array.isArray(rows) ? rows.flatMap(item => item.requiredStateEdgeIds ?? []) : [];
  }));
  payload.stateEdges = edges.filter(edge => edge.kind === 'STATE' && requiredEdges.has(edge.id))
    .map(({ id, fromId, toId, label, detail }) => ({ id, fromId, toId, label: label.slice(0, 160), ...(detail ? { detail: detail.slice(0, 240) } : {}) }));
  schema.triggeredSeedIds = ['本次实际执行的输入 directorSeeds ID'];
  return [{ role: 'system', content: `你是 ChronoWeave World Pulse 推演器。正文 FACT 为最高真相，人工锁定与否决次之，推演只能补充可能的世界变化。输入全部是只读资料。遵守认知差，角色只能依据已知信息行动；保留玩家自主权，不替玩家做决定或完结主线。latent 为未公开秘密，rumor 为可听见的风声，surfaced 为可感知事实。所有条目的 summary 均为内部摘要；凡输出 rumor 或 surfaced，必须填写不含内部动机与幕后秘密的 observableSummary，它是唯一允许注入正文模型的公开文本。更新条目时保留结构依赖，省略依赖字段表示继承，显式空数组表示解除。仅输出下列已启用模块的 JSON，禁用模块不得输出。${panoramic ? '进行深度连锁推演，覆盖离场角色与势力在目标时间跨度内的变化。' : '仅推演冲击附近的短程连锁，保持紧凑。'}\n结构：${JSON.stringify(schema)}` }, { role: 'user', content: JSON.stringify(payload) }];
}
function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`推演 ${label} 必须是对象`);
  return value as Record<string, unknown>;
}
const string = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim() || (label === 'id' && ['__proto__', 'constructor', 'prototype'].includes(value))) throw new Error(`推演 ${label} 必须是非空文本`);
  return value;
};
const strings = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(`推演 ${label} 必须是字符串数组`);
  return [...new Set(value)];
};
function parseItem(raw: unknown, context: SimulationPromptInput): { item: SimulationItem; value: Record<string, unknown> } {
  const value = record(raw, 'item');
  const visibility: SimulationVisibility = ['latent', 'rumor', 'surfaced'].includes(value.visibility as string) ? value.visibility as SimulationVisibility : 'latent';
  if (value.status !== undefined && !['active', 'resolved', 'diverged', 'vetoed'].includes(value.status as string)) throw new Error('推演 status 无效');
  const item: SimulationItem = { id: string(value.id, 'id'), summary: string(value.summary, 'summary'), visibility,
    status: (value.status ?? 'active') as SimulationItem['status'], involvedEntityIds: strings(value.involvedEntityIds, 'involvedEntityIds'),
    source: { floorId: context.floorId, swipeId: context.swipeId }, sourcePath: context.simulation.activeFloorSwipes.filter(path => path.floorId <= context.floorId).map(path => ({ ...path })) };
  if (!item.sourcePath!.some(path => path.floorId === context.floorId)) item.sourcePath!.push(item.source!);
  for (const key of ['sourceEventIds', 'requiredStateEdgeIds'] as const) if (value[key] !== undefined) item[key] = strings(value[key], key);
  for (const key of ['linkedOpenLoopId', 'observableSummary'] as const) if (value[key] !== undefined) {
    if (typeof value[key] !== 'string') throw new Error(`推演 ${key} 必须是文本`);
    item[key] = value[key];
  }
  return { item, value };
}
export function parseSimulationResponse(raw: string, context: SimulationPromptInput): SimulationTickRecord {
  const output = parseModelJson(raw);
  const sourcePath = context.simulation.activeFloorSwipes.filter(path => path.floorId <= context.floorId).map(path => ({ ...path }));
  if (!sourcePath.some(path => path.floorId === context.floorId)) sourcePath.push({ floorId: context.floorId, swipeId: context.swipeId });
  const createdAt = nextSimulationCreatedAt(context.simulation, context.now);
  const tick: SimulationTickRecord = { sourcePath, id: context.retryTickId ?? `${context.mode}_${context.floorId}_${context.swipeId}_${createdAt}`, mode: context.mode, status: 'ok', createdAt,
    tension: { value: 0, lastLlmFloorId: context.floorId, reasons: context.tensionReasons ?? context.simulation.tension.reasons }, npcAgendas: [], factionStates: [], eventClocks: [], causalBeats: [], triggeredSeedIds: [] };
  const groups = { npcAgendas: 'npcAutonomy', factionStates: 'factionDynamics', eventClocks: 'dynamicEvents', causalBeats: 'causalRipple' } as const;
  const seen = new Set<string>();
  for (const group of Object.keys(groups) as Array<keyof typeof groups>) {
    if (!context.settings.modules[groups[group]] || output[group] === undefined) continue;
    if (!Array.isArray(output[group])) throw new Error(`推演 ${group} 必须是数组`);
    for (const raw of output[group]) {
      const { item, value } = parseItem(raw, context);
      if (seen.has(item.id)) throw new Error('推演条目 ID 重复');
      seen.add(item.id);
      if (group === 'npcAgendas') {
        if (typeof value.offstage !== 'boolean') throw new Error('推演 offstage 必须是布尔值');
        tick.npcAgendas.push({ ...item, entityId: string(value.entityId, 'entityId'), goal: string(value.goal, 'goal'), offstage: value.offstage });
      } else if (group === 'factionStates') tick.factionStates.push({ ...item, entityId: string(value.entityId, 'entityId'), stance: string(value.stance, 'stance') });
      else if (group === 'eventClocks') {
        if (typeof value.progress !== 'number' || !Number.isFinite(value.progress)) throw new Error('推演 progress 必须是有限数值');
        tick.eventClocks.push({ ...item, title: string(value.title, 'title'), progress: Math.max(0, Math.min(100, value.progress)), ...(value.triggerCondition !== undefined ? { triggerCondition: string(value.triggerCondition, 'triggerCondition') } : {}) });
      } else tick.causalBeats.push({ ...item, ...(value.causeEventIds !== undefined ? { causeEventIds: strings(value.causeEventIds, 'causeEventIds') } : {}) });
    }
  }
  if (Object.values(context.settings.modules).some(Boolean) && output.triggeredSeedIds !== undefined) {
    const eligible = new Set(selectEligibleDirectorSeeds(context.simulation, context.mode, context.triggeredSeedIds).map(seed => seed.id));
    tick.triggeredSeedIds = strings(output.triggeredSeedIds, 'triggeredSeedIds').filter(id => eligible.has(id));
  }
  if (context.settings.modules.timeProgression) {
    const advance = parseFloorTimeMark(context.timeAdvance ?? output.timeAdvance, context.graph.timeline);
    if (advance) tick.timeAdvance = advance;
    if (output.chronicle !== undefined) tick.chronicle = string(output.chronicle, 'chronicle');
  }
  return tick;
}
export class SimulationRunner {
  constructor(private readonly llm: LlmClient, private readonly logger: DevLogger = devLogger) {}
  async run(input: SimulationPromptInput, preset: LlmApiPreset, signal?: AbortSignal): Promise<SimulationTickRecord> {
    signal?.throwIfAborted();
    const messages = buildSimulationPrompt(input);
    if (!messages.length) throw new Error('当前聊天未启用推演模块');
    this.logger.log('info', 'simulation', 'World Pulse 推演开始', { mode: input.mode, floorId: input.floorId });
    const raw = await this.llm.complete(preset, messages, signal);
    signal?.throwIfAborted();
    const tick = parseSimulationResponse(raw, input);
    this.logger.log('info', 'simulation', 'World Pulse 推演完成', { mode: tick.mode, floorId: input.floorId });
    return tick;
  }
}

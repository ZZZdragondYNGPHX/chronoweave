import type { EventNode, FloorDelta, ProjectedGraph } from '../types/graph';
import { getProjectionSource } from './ledger';
import { collectSimulationEntityIds, type ProjectedSimulation, type SimulationItem, type SimulationSettings, type TensionReason, type TensionState } from '../types/simulation';

export interface WorldTensionInput {
  delta: FloorDelta; graph: ProjectedGraph; simulation: ProjectedSimulation; settings: SimulationSettings;
}
export interface SimulationStageSnapshot {
  onstageEntityIds: Set<string>;
  offstageCharacterIds: string[];
  newlyOffstageCharacterIds: string[];
}
function eventParticipants(events: EventNode[]): string[] {
  return events.flatMap(event => [...event.actorIds, ...(event.modality === 'FACT' ? event.targetIds : [])]);
}
export function resolveSimulationStage(graph: ProjectedGraph, floorId: number, activeEntityIds?: string[], delta?: FloorDelta): SimulationStageSnapshot {
  const events = [...graph.events.values()];
  const projectedFloorEvents = events.filter(event => event.floorId === floorId);
  const provenance = getProjectionSource(graph);
  const deletedEventIds = new Set(graph.manualOverrides.deletedEventIds);
  const seenFloorEventIds = provenance?.projectedFloorEventIds?.get(floorId);
  const floorEventsSkipped = provenance?.skippedEventFloors?.has(floorId) ?? false;
  const currentFloorEvents = projectedFloorEvents.length > 0
    ? projectedFloorEvents
    : (delta?.floorId === floorId && !floorEventsSkipped
      ? delta.upsertEvents.filter(event => !seenFloorEventIds?.has(event.id) && !deletedEventIds.has(event.id))
      : []);
  const prevEventFloor = Math.max(-1, ...events.filter(event => event.floorId < floorId).map(event => event.floorId));
  const prevHookFloor = Math.max(-1, ...[...(graph.floorActiveEntityIds?.entries() ?? [])]
    .filter(([f, ids]) => f < floorId && ids.length > 0).map(([f]) => f));
  const prevStageFloor = Math.max(prevEventFloor, prevHookFloor);
  const prevOnstageIds = new Set(prevStageFloor >= 0 ? [
    ...eventParticipants(events.filter(event => event.floorId === prevStageFloor)),
    ...(graph.floorActiveEntityIds?.get(prevStageFloor) ?? []),
  ] : []);
  const currentHooks = graph.floorActiveEntityIds?.has(floorId)
    ? graph.floorActiveEntityIds.get(floorId)!
    : (delta?.floorId === floorId && !floorEventsSkipped ? delta.nextTurnHooks?.activeEntityIds ?? [] : []);
  const rawCurrent = new Set([...currentHooks, ...eventParticipants(currentFloorEvents)]);
  const onstageEntityIds = activeEntityIds !== undefined ? new Set(activeEntityIds)
    : rawCurrent.size > 0 ? rawCurrent : new Set(prevOnstageIds);
  const offstageCharacterIds = [...graph.entities.values()]
    .filter(entity => entity.kind === 'character' && entity.firstFloor <= floorId && !onstageEntityIds.has(entity.id))
    .map(entity => entity.id).sort();
  const newlyOffstageCharacterIds = rawCurrent.size > 0 && prevStageFloor >= 0
    ? offstageCharacterIds.filter(id => prevOnstageIds.has(id)) : [];
  return { onstageEntityIds, offstageCharacterIds, newlyOffstageCharacterIds };
}
export function evaluateWorldTension({ delta, graph, simulation, settings }: WorldTensionInput): {
  nextTension: TensionState; mode: 'idle' | 'pulse' | 'ripple' | 'epoch';
  shockEntityIds: string[]; triggeredSeedIds: string[]; reasons: TensionReason[];
} {
  const stage = resolveSimulationStage(graph, delta.floorId, undefined, delta);
  const reasons: TensionReason[] = [];
  const add = (kind: TensionReason['kind'], amount: number, description: string) => reasons.push({ kind, delta: amount, description });
  const touched = new Set(delta.upsertEvents.flatMap(event => [...event.actorIds, ...event.targetIds]));
  for (const edge of delta.upsertEdges) for (const id of [edge.fromId, edge.toId]) {
    if (graph.entities.has(id)) touched.add(id);
    const event = graph.events.get(id);
    if (event) [...event.actorIds, ...event.targetIds].forEach(id => touched.add(id));
  }
  const high = settings.modules.causalRipple ? delta.upsertEvents.filter(event => event.modality === 'FACT' && event.salience >= 0.8) : [];
  const hasContradiction = settings.modules.causalRipple && delta.upsertEdges.some(edge => edge.kind === 'CONTRADICTS');
  if (settings.modules.causalRipple) {
    if (high.length) add('causal', Math.min(24, high.reduce((sum, event) => sum + Math.round(event.salience * 18), 0)), '重大剧情转折');
    if (hasContradiction) add('causal', 20, '事实冲突反转');
    else if (delta.upsertEdges.some(edge => ['STATE', 'FULFILLS'].includes(edge.kind)) || delta.invalidateEdgeIds.length) add('causal', 6, '关系或局势变动');
    if (delta.resolveLoopIds.length || delta.upsertEvents.some(event => event.openLoop)) add('causal', 10, '伏笔推进');
    if (!high.length && delta.upsertEvents.some(event => event.salience >= 0.5)) add('causal', 6, '剧情延续');
  }
  if ((settings.modules.npcAutonomy || settings.modules.causalRipple) && stage.newlyOffstageCharacterIds.length) add('resonance', 14, '角色转入幕后');
  const mark = settings.modules.timeProgression ? delta.timeMark : undefined;
  const epoch = !!mark?.jump || (mark?.days ?? 0) >= 3;
  if (epoch) add('time', 75, '时间大幅跨越');
  else if ((mark?.days ?? 0) >= 1) add('time', 25, '进入新的一天');
  else if (mark?.slot) add('time', 5, '时段流转');
  const active = (item: SimulationItem) => item.status === 'active' && collectSimulationEntityIds(item).some(id => touched.has(id));
  if (settings.modules.dynamicEvents && [...simulation.eventClocks.values()].some(clock => active(clock) && (collectSimulationEntityIds(clock).some(id => !stage.onstageEntityIds.has(id)) || clock.progress >= 75))) add('resonance', 6, '触发暗线事件');
  if (settings.modules.npcAutonomy && [...simulation.npcAgendas.values()].some(item => item.offstage && active(item))) add('resonance', 10, '波及离场人物');
  if (settings.modules.factionDynamics && [...simulation.factionStates.values()].some(active)) add('resonance', 10, '牵动势力局势');
  const triggeredSeedIds = Object.values(settings.modules).some(Boolean)
    ? simulation.directorSeeds.filter(seed => seed.status === 'pending').map(seed => seed.id) : [];
  if (triggeredSeedIds.length) add('seed', 30, '响应导演指令');
  const bypassCooldown = epoch || hasContradiction || triggeredSeedIds.length > 0;
  const routine = reasons.length === 0;
  if (routine) add('routine', 0, '日常互动，世界暂稳');
  const hasItemModule = settings.modules.causalRipple || settings.modules.npcAutonomy || settings.modules.factionDynamics || settings.modules.dynamicEvents;
  const hasOffstageCharacters = hasItemModule && stage.offstageCharacterIds.length > 0;
  const hasFactions = settings.modules.factionDynamics && ([...graph.entities.values()].some(entity => entity.kind === 'faction' && entity.firstFloor <= delta.floorId)
    || [...simulation.factionStates.values()].some(item => item.status === 'active'));
  const hasActiveBackgroundItems = (settings.modules.npcAutonomy && [...simulation.npcAgendas.values()].some(item => item.status === 'active'))
    || (settings.modules.dynamicEvents && [...simulation.eventClocks.values()].some(item => item.status === 'active'))
    || (settings.modules.causalRipple && [...simulation.causalBeats.values()].some(item => item.status === 'active'));
  const hasCrossDayTime = settings.modules.timeProgression && ((mark?.days ?? 0) >= 1 || epoch);
  const hasBackgroundTargets = hasCrossDayTime || triggeredSeedIds.length > 0 || hasOffstageCharacters || hasFactions || hasActiveBackgroundItems;
  // Cooldown only damps actionable background changes; foreground-only floors keep accumulating tension.
  const last = simulation.tension.lastLlmFloorId;
  if (hasBackgroundTargets && !routine && !bypassCooldown && last !== undefined && delta.floorId >= last) {
    if (delta.floorId - last <= 2) add('cooldown', -28, '刚推演过，短暂冷却');
    else if (delta.floorId - last <= 4) add('cooldown', -18, '推演冷却中');
    else if (delta.floorId - last <= 6) add('cooldown', -10, '冷却尾声，缓慢蓄能');
  }
  const value = Math.max(0, Math.min(100, simulation.tension.value + reasons.reduce((sum, reason) => sum + reason.delta, 0)));
  const threshold = { calm: 75, balanced: 50, keen: 30 }[settings.sensitivity];
  const waitingForBackground = !routine && !epoch && value >= threshold && !hasBackgroundTargets;
  if (waitingForBackground) add('routine', 0, '全员在场，等待离场或跨日再推');
  const mode = routine ? 'idle' : epoch ? 'epoch' : value >= threshold && !waitingForBackground ? 'ripple' : 'pulse';
  return { nextTension: { ...simulation.tension, value, reasons }, mode, shockEntityIds: [...new Set([...touched, ...stage.newlyOffstageCharacterIds])].sort(), triggeredSeedIds, reasons };
}

import type { EventNode, FloorDelta, ProjectedGraph } from '../types/graph';
import { getProjectionSource } from './ledger';
import { collectSimulationEntityIds, type FactionStateRecord, type WorldEventClock, type ProjectedSimulation, type SimulationItem, type SimulationSettings, type TensionReason, type TensionState } from '../types/simulation';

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
  const touchedEdges = [
    ...delta.upsertEdges,
    ...delta.invalidateEdgeIds.flatMap(patch => { const edge = graph.edges.get(patch.edgeId); return edge ? [edge] : []; }),
  ];
  for (const edge of touchedEdges) for (const id of [edge.fromId, edge.toId]) {
    if (graph.entities.has(id)) touched.add(id);
    const event = graph.events.get(id);
    if (event) [...event.actorIds, ...event.targetIds].forEach(id => touched.add(id));
  }
  const calm = settings.sensitivity === 'calm';
  const keen = settings.sensitivity === 'keen';
  const hasContradiction = settings.modules.causalRipple && delta.upsertEdges.some(edge => edge.kind === 'CONTRADICTS');
  const mark = settings.modules.timeProgression ? delta.timeMark : undefined;
  const epoch = !!mark?.jump || (mark?.days ?? 0) >= 3;
  const hasCrossDayTime = settings.modules.timeProgression && ((mark?.days ?? 0) >= 1 || epoch);
  const active = (item: SimulationItem) => item.status === 'active' && collectSimulationEntityIds(item).some(id => touched.has(id));
  const activeFactionOffstageOrSelf = (item: FactionStateRecord) => item.status === 'active'
    && (touched.has(item.entityId) || item.involvedEntityIds.some(id => id !== item.entityId && !stage.onstageEntityIds.has(id) && touched.has(id)));
  const clockHasOffstage = (clock: WorldEventClock) => collectSimulationEntityIds(clock).some(id => !stage.onstageEntityIds.has(id));
  const triggeredSeedIds = Object.values(settings.modules).some(Boolean)
    ? simulation.directorSeeds.filter(seed => seed.status === 'pending').map(seed => seed.id) : [];
  if (settings.modules.causalRipple && !calm) {
    const high = delta.upsertEvents.filter(event => event.modality === 'FACT' && event.salience >= (keen ? 0.8 : 0.9));
    if (high.length) add('causal', keen
      ? Math.min(28, high.reduce((sum, event) => sum + Math.round(event.salience * 20), 0))
      : Math.min(16, high.length * 12), '重大剧情转折');
    if (hasContradiction) add('causal', keen ? 40 : 36, '事实冲突反转');
    if (!hasContradiction && (delta.upsertEdges.some(edge => ['STATE', 'FULFILLS'].includes(edge.kind)) || delta.invalidateEdgeIds.length)) add('causal', keen ? 8 : 4, '关系或局势变动');
    if (delta.resolveLoopIds.length || delta.upsertEvents.some(event => event.openLoop)) add('causal', keen ? 12 : 6, '伏笔推进');
    if (!high.length && delta.upsertEvents.some(event => event.salience >= 0.5)) add('causal', keen ? 8 : 6, '剧情延续');
  }
  if (calm && hasContradiction) add('causal', 50, '事实冲突反转');
  if ((settings.modules.npcAutonomy || settings.modules.causalRipple) && stage.newlyOffstageCharacterIds.length) add('resonance', calm ? 40 : keen ? 32 : 28, '角色转入幕后');
  if (epoch) add('time', 100, '时间大幅跨越');
  else if ((mark?.days ?? 0) >= 1) add('time', calm ? 100 : keen ? 60 : 56, '进入新的一天');
  else if (!calm && mark?.slot) add('time', keen ? 20 : 12, '时段流转');
  if (settings.modules.dynamicEvents && [...simulation.eventClocks.values()].some(clock => active(clock) && (clockHasOffstage(clock) || (keen && clock.progress >= 75)))) add('resonance', calm ? 12 : keen ? 16 : 10, '触发暗线事件');
  if (settings.modules.npcAutonomy && [...simulation.npcAgendas.values()].some(item => item.offstage && !stage.onstageEntityIds.has(item.entityId) && active(item))) add('resonance', calm || keen ? 20 : 16, '波及离场人物');
  if (settings.modules.factionDynamics && [...simulation.factionStates.values()].some(keen ? active : activeFactionOffstageOrSelf)) add('resonance', calm || keen ? 16 : 12, '牵动势力局势');
  if (triggeredSeedIds.length) add('seed', calm ? 100 : 70, '响应导演指令');
  const routine = reasons.length === 0;
  if (routine) add('routine', 0, '日常互动，世界暂稳');
  const hasItemModule = settings.modules.causalRipple || settings.modules.npcAutonomy || settings.modules.factionDynamics || settings.modules.dynamicEvents;
  const hasOffstageCharacters = hasItemModule && stage.offstageCharacterIds.length > 0;
  const hasActiveBackgroundItems = (settings.modules.npcAutonomy && [...simulation.npcAgendas.values()].some(item => item.status === 'active'))
    || (settings.modules.factionDynamics && [...simulation.factionStates.values()].some(item => item.status === 'active'))
    || (settings.modules.dynamicEvents && [...simulation.eventClocks.values()].some(item => item.status === 'active'))
    || (settings.modules.causalRipple && [...simulation.causalBeats.values()].some(item => item.status === 'active'));
  const hasFactionEntities = settings.modules.factionDynamics && [...graph.entities.values()].some(entity => entity.kind === 'faction' && entity.firstFloor <= delta.floorId);
  const hasBackgroundTargets = hasCrossDayTime || triggeredSeedIds.length > 0 || hasOffstageCharacters || hasActiveBackgroundItems || (keen && hasFactionEntities);
  const bypassCooldown = epoch || hasContradiction || triggeredSeedIds.length > 0 || (calm && hasCrossDayTime);
  const shockEntityIds = [...new Set([...touched, ...stage.newlyOffstageCharacterIds])].sort();
  const last = simulation.tension.lastLlmFloorId;
  if (!routine && !bypassCooldown && last !== undefined && delta.floorId >= last) {
    const distance = delta.floorId - last;
    if (calm && distance <= 4) {
      const reasons: TensionReason[] = [{ kind: 'cooldown', delta: 0, description: '刚推演过，等待下个节点' }];
      return { nextTension: { ...simulation.tension, value: simulation.tension.value, reasons }, mode: 'idle', shockEntityIds, triggeredSeedIds, reasons };
    }
    if (hasBackgroundTargets && !calm) {
      if (distance <= 2) add('cooldown', keen ? -16 : -28, '刚推演过，短暂冷却');
      else if (!keen && distance <= 4) add('cooldown', -18, '推演冷却中');
      else if (!keen && distance <= 6) add('cooldown', -10, '冷却尾声，缓慢蓄能');
    }
  }
  const value = Math.max(0, Math.min(100, simulation.tension.value + reasons.reduce((sum, reason) => sum + reason.delta, 0)));
  const threshold = 100;
  const waitingForBackground = !routine && !epoch && value >= threshold && !hasBackgroundTargets;
  if (waitingForBackground) add('routine', 0, '全员在场，等待离场或跨日再推');
  const mode = routine ? 'idle' : epoch ? 'epoch' : value >= threshold && !waitingForBackground ? 'ripple' : 'pulse';
  return { nextTension: { ...simulation.tension, value, reasons }, mode, shockEntityIds, triggeredSeedIds, reasons };
}

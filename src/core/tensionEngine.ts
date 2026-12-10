import type { FloorDelta, ProjectedGraph } from '../types/graph';
import { collectSimulationEntityIds, type ProjectedSimulation, type SimulationItem, type SimulationSettings, type TensionReason, type TensionState } from '../types/simulation';

export interface WorldTensionInput {
  delta: FloorDelta; graph: ProjectedGraph; simulation: ProjectedSimulation; settings: SimulationSettings;
}
export function evaluateWorldTension({ delta, graph, simulation, settings }: WorldTensionInput): {
  nextTension: TensionState; mode: 'idle' | 'pulse' | 'ripple' | 'epoch';
  shockEntityIds: string[]; triggeredSeedIds: string[]; reasons: TensionReason[];
} {
  const reasons: TensionReason[] = [];
  const add = (kind: TensionReason['kind'], amount: number, description: string) => reasons.push({ kind, delta: amount, description });
  const touched = new Set(delta.upsertEvents.flatMap(event => [...event.actorIds, ...event.targetIds]));
  for (const edge of delta.upsertEdges) for (const id of [edge.fromId, edge.toId]) {
    if (graph.entities.has(id)) touched.add(id);
    const event = graph.events.get(id);
    if (event) [...event.actorIds, ...event.targetIds].forEach(id => touched.add(id));
  }
  const high = settings.modules.causalRipple ? delta.upsertEvents.filter(event => event.modality === 'FACT' && event.salience >= 0.8) : [];
  if (settings.modules.causalRipple) {
    if (high.length) add('causal', Math.min(70, high.reduce((sum, event) => sum + Math.round(event.salience * 70), 0)), '重大剧情转折');
    if (delta.upsertEdges.some(edge => ['STATE', 'CONTRADICTS', 'FULFILLS'].includes(edge.kind)) || delta.invalidateEdgeIds.length) add('causal', 18, '关系或局势变动');
    if (delta.resolveLoopIds.length || delta.upsertEvents.some(event => event.openLoop)) add('causal', 20, '伏笔推进');
    if (!high.length && delta.upsertEvents.some(event => event.salience >= 0.5)) add('causal', 12, '剧情延续');
  }
  const mark = settings.modules.timeProgression ? delta.timeMark : undefined;
  const epoch = !!mark?.jump || (mark?.days ?? 0) >= 3;
  if (epoch) add('time', 75, '时间大幅跨越');
  else if ((mark?.days ?? 0) >= 1) add('time', 35, '进入新的一天');
  else if (mark?.slot) add('time', 8, '时段流转');
  const active = (item: SimulationItem) => item.status === 'active' && collectSimulationEntityIds(item).some(id => touched.has(id));
  if (settings.modules.dynamicEvents && [...simulation.eventClocks.values()].some(active)) add('resonance', 16, '触发暗线事件');
  if (settings.modules.npcAutonomy && [...simulation.npcAgendas.values()].some(item => item.offstage && active(item))) add('resonance', 12, '波及离场人物');
  if (settings.modules.factionDynamics && [...simulation.factionStates.values()].some(active)) add('resonance', 12, '牵动势力局势');
  const triggeredSeedIds = Object.values(settings.modules).some(Boolean)
    ? simulation.directorSeeds.filter(seed => seed.status === 'pending').map(seed => seed.id) : [];
  if (triggeredSeedIds.length) add('seed', 30, '响应导演指令');
  const major = epoch || high.length > 0 || (settings.modules.causalRipple && delta.upsertEdges.some(edge => edge.kind === 'CONTRADICTS'));
  const routine = reasons.length === 0;
  if (routine) add('routine', 0, '日常互动，世界暂稳');
  // Routine floors never accumulate or consume tension. Recent non-major changes decay gently.
  const last = simulation.tension.lastLlmFloorId;
  if (!routine && !major && last !== undefined && delta.floorId >= last && delta.floorId - last <= 2) add('cooldown', -20, '刚推演过，暂缓节奏');
  const value = Math.max(0, Math.min(100, simulation.tension.value + reasons.reduce((sum, reason) => sum + reason.delta, 0)));
  const threshold = { calm: 75, balanced: 50, keen: 30 }[settings.sensitivity];
  const mode = routine ? 'idle' : epoch ? 'epoch' : value >= threshold ? 'ripple' : 'pulse';
  return { nextTension: { ...simulation.tension, value, reasons }, mode, shockEntityIds: [...touched].sort(), triggeredSeedIds, reasons };
}

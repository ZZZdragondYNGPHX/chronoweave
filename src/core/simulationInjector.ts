import type { ProjectedGraph } from '../types/graph';
import { collectSimulationEntityIds, isSimulationEnabledForChat, type ProjectedSimulation, type SimulationInjectionSnapshot, type SimulationItem, type SimulationSettings } from '../types/simulation';
import { estimateTokens } from './wireEncoder';

export interface SimulationInjectionInput {
  chatId: string; simulation: ProjectedSimulation; settings: SimulationSettings;
  activeEntityIds?: string[]; graph?: ProjectedGraph;
}
export function encodeSimulationInjection({ chatId, simulation, settings, activeEntityIds, graph }: SimulationInjectionInput): SimulationInjectionSnapshot {
  const snapshot: SimulationInjectionSnapshot = { chatId, promptText: '', estimatedTokens: 0, injectedItemIds: [], suppressedLatentCount: 0 };
  if (!isSimulationEnabledForChat(settings, chatId) || settings.injectStyle === 'silent') return snapshot;
  const all: Array<{ item: SimulationItem; kind: string }> = [
    ...(settings.modules.dynamicEvents ? [...simulation.eventClocks.values()].map(item => ({ item, kind: '事件' })) : []),
    ...(settings.modules.causalRipple ? [...simulation.causalBeats.values()].map(item => ({ item, kind: '涟漪' })) : []),
    ...(settings.modules.npcAutonomy ? [...simulation.npcAgendas.values()].map(item => ({ item, kind: '人物迹象' })) : []),
    ...(settings.modules.factionDynamics ? [...simulation.factionStates.values()].map(item => ({ item, kind: '势力表征' })) : []),
  ];
  snapshot.suppressedLatentCount = all.filter(({ item }) => item.visibility === 'latent').length;
  const currentFloor = graph ? Math.max(-1, ...graph.activeFloorSwipes.map(path => path.floorId)) : -1;
  const active = new Set(activeEntityIds ?? [...(graph?.events.values() ?? [])].filter(event => event.floorId === currentFloor).flatMap(event => [...event.actorIds, ...event.targetIds]));
  const related = (item: SimulationItem) => collectSimulationEntityIds(item).some(id => active.has(id));
  const candidates = all.filter(({ item }) => item.status === 'active' && (item.visibility === 'rumor' || item.visibility === 'surfaced'))
    .sort((a, b) => Number(related(b.item)) - Number(related(a.item)) || Number(b.item.visibility === 'surfaced') - Number(a.item.visibility === 'surfaced') || a.item.id.localeCompare(b.item.id));
  const header = 'ChronoWeave World Live\n';
  const guard = settings.injectStyle === 'proactive'
    ? '\n仅通过可感知迹象推动世界，保留玩家选择。严禁替玩家决定、全知剧透或替玩家完结主线。'
    : '\n仅在场景自然相关时点到为止，不抢戏。严禁替玩家决定、全知剧透或替玩家完结主线。';
  const lines: string[] = [];
  for (const { item, kind } of candidates) {
    const summary = item.observableSummary;
    if (!summary?.trim()) continue;
    const line = `${item.visibility === 'rumor' ? '风声' : kind}：${summary.trim()}`;
    const text = header + [...lines, line].join('\n') + guard;
    if (estimateTokens(text) > settings.injectTokenBudget) continue;
    lines.push(line); snapshot.injectedItemIds.push(item.id);
  }
  if (lines.length) {
    snapshot.promptText = header + lines.join('\n') + guard;
    snapshot.estimatedTokens = estimateTokens(snapshot.promptText);
  }
  return snapshot;
}

import type { ChapterSummaryNode, EdgeKind, ProjectedGraph } from '../types/graph';
export type SparseAdjacency = Map<string, Map<string, number>>;
export const EDGE_WEIGHTS: Record<EdgeKind, number> = { CAUSES: 1.8, ENABLES: 1.5, FULFILLS: 1.5, CONTRADICTS: 1.3, STATE: 1.4, KNOWS: 1, UNAWARE_OF: 1.8, MISBELIEVES: 1.8, CONCEALS: 1.8, SYNONYM: 0.9 };
export function buildAdjacency(graph: ProjectedGraph, chapters: ChapterSummaryNode[] = []): SparseAdjacency {
  const validChapters = chapters.filter(chapter => chapter.status === 'ok' && chapter.chatId === graph.chatId);
  const eventNeighbors = new Map<string, Set<string>>();
  const associate = (entityId: string, eventId: string) => {
    if (!graph.entities.has(entityId) || !graph.events.has(eventId)) return;
    const ids = eventNeighbors.get(entityId) ?? new Set<string>(); ids.add(eventId); eventNeighbors.set(entityId, ids);
  };
  for (const event of graph.events.values()) for (const id of [...event.actorIds, ...event.targetIds]) associate(id, event.id);
  for (const edge of graph.edges.values()) { associate(edge.fromId, edge.toId); associate(edge.toId, edge.fromId); }
  const adjacency: SparseAdjacency = new Map([...graph.entities.keys(), ...graph.events.keys(), ...graph.spans.keys(), ...validChapters.map(chapter => chapter.id)].map(id => [id, new Map()]));
  const link = (from: string, to: string, weight: number) => {
    if (!adjacency.has(from) || !adjacency.has(to) || !Number.isFinite(weight) || weight <= 0) return;
    const entityId = graph.entities.has(from) && graph.events.has(to) ? from : graph.entities.has(to) && graph.events.has(from) ? to : undefined;
    const eventDeg = entityId ? eventNeighbors.get(entityId)?.size ?? 0 : 0;
    if (eventDeg > 16) weight *= 1 / Math.sqrt(eventDeg / 16);
    const a = adjacency.get(from)!, b = adjacency.get(to)!;
    a.set(to, (a.get(to) ?? 0) + weight); b.set(from, (b.get(from) ?? 0) + weight);
  };
  for (const edge of graph.edges.values()) link(edge.fromId, edge.toId, edge.weight * EDGE_WEIGHTS[edge.kind] * (edge.invalidAtFloor === undefined ? 1 : 0.7));
  for (const event of graph.events.values()) for (const id of new Set([...event.actorIds, ...event.targetIds])) link(event.id, id, 1);
  for (const span of graph.spans.values()) for (const id of [...span.entityIds, ...span.eventIds]) link(span.id, id, 0.6);
  for (const chapter of validChapters) {
    for (const id of new Set(chapter.keyEntityIds)) if (graph.entities.has(id)) link(chapter.id, id, 1);
    for (const id of new Set(chapter.milestoneEventIds)) if (graph.events.has(id)) link(chapter.id, id, 1.4);
  }
  return adjacency;
}
export function personalizedPageRank(adjacency: SparseAdjacency, seeds: Map<string, number>, damping = 0.85, iterations = 18): Map<string, number> {
  const total = [...seeds].reduce((sum, [id, score]) => sum + (adjacency.has(id) ? Math.max(0, score) : 0), 0);
  const restart = new Map([...adjacency.keys()].map(id => [id, total ? Math.max(0, seeds.get(id) ?? 0) / total : 0]));
  let scores = new Map(restart);
  for (let iteration = 0; iteration < iterations; iteration++) {
    const next = new Map([...restart].map(([id, value]) => [id, (1 - damping) * value]));
    let dangling = 0;
    for (const [from, links] of adjacency) {
      const weight = [...links.values()].reduce((a, b) => a + b, 0);
      if (!weight) { dangling += scores.get(from) ?? 0; continue; }
      for (const [to, value] of links) next.set(to, next.get(to)! + damping * (scores.get(from) ?? 0) * value / weight);
    }
    for (const [id, value] of restart) next.set(id, next.get(id)! + damping * dangling * value);
    scores = next;
  }
  return scores;
}

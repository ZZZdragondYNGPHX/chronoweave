import type { EntityNode, EventNode, GraphEdge, ProjectedGraph } from '../types/graph';
import type { ExtractionInput } from './extractor';
import { BM25Index } from './bm25';

export function selectEntityContext(graph: ProjectedGraph, queryTexts: string[], options: { recentFloors?: number; maxEntities?: number; primaryTexts?: string[] } = {}) {
  const { recentFloors = 8, maxEntities = 100 } = options;
  const entities = [...graph.entities.values()].reverse();
  const latest = Math.max(-1, ...graph.activeFloorSwipes.map(path => path.floorId), ...entities.map(entity => entity.lastFloor));
  const lastSeen = new Map(entities.map(entity => [entity.id, entity.lastFloor]));
  const frequency = new Map<string, number>();
  const mention = (id: string, floor: number) => {
    frequency.set(id, (frequency.get(id) ?? 0) + 1);
    lastSeen.set(id, Math.max(lastSeen.get(id) ?? -1, floor));
  };
  for (const event of graph.events.values()) for (const id of [...event.actorIds, ...event.targetIds]) mention(id, event.floorId);
  for (const edge of graph.edges.values()) for (const id of [edge.fromId, edge.toId]) mention(id, edge.sourceFloor);
  for (const span of graph.spans.values()) for (const id of span.entityIds) lastSeen.set(id, Math.max(lastSeen.get(id) ?? -1, span.floorId));
  const selected = new Map<string, EntityNode>();
  const entityWeights = new Map<string, number>();
  const add = (rows: EntityNode[], weight: number) => {
    for (const entity of rows) {
      entityWeights.set(entity.id, Math.max(entityWeights.get(entity.id) ?? 0, weight));
      if (selected.has(entity.id) || selected.size < maxEntities) selected.set(entity.id, entity);
    }
  };
  const primaryQuery = (options.primaryTexts ?? queryTexts).join('\n').toLowerCase();
  const query = queryTexts.join('\n').toLowerCase();
  const mentions = (text: string) => (entity: EntityNode) => !!text && [entity.name, ...entity.aliases].some(name => name && text.includes(name.toLowerCase()));
  add(entities.filter(mentions(primaryQuery)), 100);
  if (options.primaryTexts) add(entities.filter(mentions(query)), 25);
  add(entities.filter(entity => lastSeen.get(entity.id)! > latest - recentFloors).sort((a, b) => lastSeen.get(b.id)! - lastSeen.get(a.id)!), 10);
  const scores = new BM25Index(entities.map(entity => ({ id: entity.id, text: `${entity.name} ${entity.aliases.join(' ')} ${entity.summary}`, names: [entity.name, ...entity.aliases] }))).search(query);
  const matches = entities.filter(entity => scores.get(entity.id)! > 0).sort((a, b) => scores.get(b.id)! - scores.get(a.id)!);
  for (const entity of matches) entityWeights.set(entity.id, Math.max(entityWeights.get(entity.id) ?? 0, 5));
  add(matches.slice(0, 20), 5);
  const importance = (entity: EntityNode) => (frequency.get(entity.id) ?? 0) + 8 / (1 + Math.max(0, latest - lastSeen.get(entity.id)!));
  add([...entities].sort((a, b) => importance(b) - importance(a)), 1);
  return { entities: [...selected.values()], entityWeights };
}

export function selectEntitiesForContext(graph: ProjectedGraph, queryTexts: string[], options: { recentFloors?: number; maxEntities?: number } = {}): EntityNode[] {
  return selectEntityContext(graph, queryTexts, options).entities;
}

export function rankOpenLoops(graph: ProjectedGraph, entityWeights: ReadonlyMap<string, number>): EventNode[] {
  const relevance = (event: EventNode) => [...new Set([...event.actorIds, ...event.targetIds])].reduce((sum, id) => sum + (entityWeights.get(id) ?? 0), 0);
  return [...graph.events.values()].reverse().filter(event => event.openLoop?.status === 'open')
    .sort((a, b) => relevance(b) - relevance(a) || b.floorId - a.floorId);
}

type ContextTier = 1 | 2 | 3;

export function selectExtractionContext(graph: ProjectedGraph, input: Pick<ExtractionInput, 'floorId' | 'cleanedProse' | 'previousProse' | 'pairedUserMessage'>, limits: { maxEntities?: number; maxEdges?: number; maxEvents?: number } = {}) {
  const primaryTexts = [input.cleanedProse, input.pairedUserMessage?.cleanedProse ?? ''];
  const { entities, entityWeights } = selectEntityContext(graph, [...primaryTexts, ...input.previousProse.slice(-2)], { maxEntities: limits.maxEntities ?? 100, primaryTexts });
  const entityTiers = new Map<string, ContextTier>(entities.map(entity => [entity.id, entityWeights.get(entity.id)! >= 100 ? 1 : entityWeights.get(entity.id)! >= 10 ? 2 : 3]));
  const highPriority = (ids: string[]) => ids.some(id => (entityWeights.get(id) ?? 0) >= 10);
  const stateKinds = new Set(['STATE', 'KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
  const edgeTier = (edge: GraphEdge): ContextTier => stateKinds.has(edge.kind) && highPriority([edge.fromId, edge.toId]) ? 2 : 3;
  const edges = [...graph.edges.values()].filter(edge => edge.invalidAtFloor === undefined)
    .sort((a, b) => edgeTier(a) - edgeTier(b) || b.sourceFloor - a.sourceFloor).slice(0, limits.maxEdges ?? 120);
  const edgeTiers = new Map(edges.map(edge => [edge.id, edgeTier(edge)]));
  const selected = new Map<string, EventNode>();
  const maxEvents = limits.maxEvents ?? 60;
  const add = (events: EventNode[]) => { for (const event of events) if (selected.size < maxEvents) selected.set(event.id, event); };
  add(rankOpenLoops(graph, entityWeights).slice(0, 30));
  const events = [...graph.events.values()];
  add(events.filter(event => event.floorId >= input.floorId - 8).sort((a, b) => b.floorId - a.floorId));
  const distant = events.filter(event => event.floorId < input.floorId - 8 && !selected.has(event.id));
  const scores = new BM25Index(distant.map(event => ({ id: event.id, text: `${event.atom} ${event.causalNotes ?? ''} ${event.openLoop?.description ?? ''}` }))).search(`${input.cleanedProse}\n${input.pairedUserMessage?.cleanedProse ?? ''}`);
  add(distant.filter(event => scores.get(event.id)! > 0).sort((a, b) => scores.get(b.id)! - scores.get(a.id)! || b.floorId - a.floorId).slice(0, 15));
  const eventTiers = new Map<string, ContextTier>([...selected.values()].map(event => [event.id,
    event.openLoop?.status === 'open' && highPriority([...event.actorIds, ...event.targetIds]) ? 1
      : event.openLoop?.status === 'open' || event.floorId >= input.floorId - 8 ? 2 : 3]));
  return { entities, entityWeights, edges, events: [...selected.values()], entityTiers, edgeTiers, eventTiers };
}

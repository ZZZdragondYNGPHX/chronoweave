import type { EntityNode, EventNode, GraphEdge, ProjectedGraph } from '../types/graph';
import type { ExtractionInput } from './extractor';
import { classifyKnowsEdge, collectEpistemicGapTargetIds, EPISTEMIC_GAP_KINDS, isRoutineKnowsSignal } from './epistemic';
import { getOrBuildRetrievalIndex, type RetrievalIndex } from './retrievalIndex';

export interface SelectEntityContextOptions {
  recentFloors?: number;
  maxEntities?: number;
  primaryTexts?: string[];
  /** Strictly exclusive upper floor bound (`floor < maxFloorExclusive`) to prevent future-floor leakage. Callers extracting floor N should still pass a graph projected up to floor N-1 for alias/summary provenance. */
  maxFloorExclusive?: number;
  /** Optional pre-fetched RetrievalIndex for the same scope to avoid duplicate scope fingerprinting. */
  retrievalIndex?: RetrievalIndex;
}

export function selectEntityContext(
  graph: ProjectedGraph,
  queryTexts: string[],
  options: SelectEntityContextOptions = {},
) {
  const { recentFloors = 8, maxEntities = 100, maxFloorExclusive } = options;
  const floorAllowed = (floorId: number) => maxFloorExclusive === undefined || floorId < maxFloorExclusive;

  const entities = [...graph.entities.values()]
    .filter(entity => floorAllowed(entity.firstFloor))
    .reverse();
  const entityMap = new Map(entities.map(entity => [entity.id, entity]));

  const lastSeen = new Map(
    entities.map(entity => [
      entity.id,
      maxFloorExclusive !== undefined ? Math.min(entity.firstFloor, maxFloorExclusive - 1) : entity.lastFloor,
    ]),
  );
  const frequency = new Map<string, number>();
  const mention = (id: string, floor: number) => {
    if (!entityMap.has(id)) return;
    frequency.set(id, (frequency.get(id) ?? 0) + 1);
    lastSeen.set(id, Math.max(lastSeen.get(id) ?? -1, floor));
  };
  for (const event of graph.events.values()) {
    if (!floorAllowed(event.floorId)) continue;
    for (const id of [...event.actorIds, ...event.targetIds]) mention(id, event.floorId);
  }
  for (const edge of graph.edges.values()) {
    if (!floorAllowed(edge.sourceFloor)) continue;
    for (const id of [edge.fromId, edge.toId]) mention(id, edge.sourceFloor);
  }
  for (const span of graph.spans.values()) {
    if (!floorAllowed(span.floorId)) continue;
    for (const id of span.entityIds) {
      if (entityMap.has(id)) lastSeen.set(id, Math.max(lastSeen.get(id) ?? -1, span.floorId));
    }
  }

  const latest = Math.max(
    -1,
    ...graph.activeFloorSwipes.filter(path => floorAllowed(path.floorId)).map(path => path.floorId),
    ...lastSeen.values(),
  );

  const selected = new Map<string, EntityNode>();
  const entityWeights = new Map<string, number>();
  const add = (rows: EntityNode[], weight: number) => {
    for (const entity of rows) {
      entityWeights.set(entity.id, Math.max(entityWeights.get(entity.id) ?? 0, weight));
      if (selected.has(entity.id) || selected.size < maxEntities) selected.set(entity.id, entity);
    }
  };

  const retrievalIndex = options.retrievalIndex ?? getOrBuildRetrievalIndex(graph, {
    ...(maxFloorExclusive !== undefined ? { maxFloorExclusive } : {}),
    includeSpans: false,
  });

  const primaryQuery = (options.primaryTexts ?? queryTexts).join('\n');
  const query = queryTexts.join('\n');

  const primaryEntityScores = primaryQuery ? retrievalIndex.matchEntities(primaryQuery) : new Map<string, number>();
  add(
    entities.filter(entity => (primaryEntityScores.get(entity.id) ?? 0) > 0),
    100,
  );
  if (options.primaryTexts && query) {
    const queryEntityScores = retrievalIndex.matchEntities(query);
    add(
      entities.filter(entity => (queryEntityScores.get(entity.id) ?? 0) > 0),
      25,
    );
  }

  add(
    entities
      .filter(entity => (lastSeen.get(entity.id) ?? -1) > latest - recentFloors)
      .sort((a, b) => (lastSeen.get(b.id) ?? -1) - (lastSeen.get(a.id) ?? -1)),
    10,
  );

  const scores = query ? retrievalIndex.searchBm25f(query) : new Map<string, number>();
  const matches = entities
    .filter(entity => (scores.get(entity.id) ?? 0) > 0)
    .sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
  for (const entity of matches) entityWeights.set(entity.id, Math.max(entityWeights.get(entity.id) ?? 0, 5));
  add(matches.slice(0, 20), 5);

  const importance = (entity: EntityNode) =>
    (frequency.get(entity.id) ?? 0) + 8 / (1 + Math.max(0, latest - (lastSeen.get(entity.id) ?? 0)));
  add([...entities].sort((a, b) => importance(b) - importance(a)), 1);

  return { entities: [...selected.values()], entityWeights };
}

export function selectEntitiesForContext(
  graph: ProjectedGraph,
  queryTexts: string[],
  options: { recentFloors?: number; maxEntities?: number } = {},
): EntityNode[] {
  return selectEntityContext(graph, queryTexts, options).entities;
}

export function rankOpenLoops(
  graph: ProjectedGraph,
  entityWeights: ReadonlyMap<string, number>,
  options: { maxFloorExclusive?: number; lexicalScores?: ReadonlyMap<string, number> } = {},
): EventNode[] {
  const { maxFloorExclusive, lexicalScores } = options;
  const relevance = (event: EventNode) => {
    const entityScore = [...new Set([...event.actorIds, ...event.targetIds])].reduce(
      (sum, id) => sum + (entityWeights.get(id) ?? 0),
      0,
    );
    const lex = lexicalScores?.get(event.id) ?? 0;
    const lexicalBonus = lex > 0 ? Math.min(40, lex * 6) : 0;
    return entityScore + lexicalBonus;
  };
  return [...graph.events.values()]
    .reverse()
    .filter(
      event => {
        if (maxFloorExclusive !== undefined && event.floorId >= maxFloorExclusive) return false;
        if (!event.openLoop) return false;
        if (event.openLoop.status === 'open') return true;
        // If resolved/broken at or after `maxFloorExclusive`, the loop was still open prior to that floor.
        return maxFloorExclusive !== undefined
          && event.openLoop.resolvedAtFloor !== undefined
          && event.openLoop.resolvedAtFloor >= maxFloorExclusive;
      },
    )
    .map(event => {
      if (
        maxFloorExclusive !== undefined
        && event.openLoop?.resolvedAtFloor !== undefined
        && event.openLoop.resolvedAtFloor >= maxFloorExclusive
      ) {
        const { resolvedAtFloor: _, ...loop } = event.openLoop;
        return { ...event, openLoop: { ...loop, status: 'open' as const } };
      }
      return event;
    })
    .sort((a, b) => relevance(b) - relevance(a) || b.floorId - a.floorId);
}

type ContextTier = 1 | 2 | 3;

/**
 * Select historical extraction context strictly before `input.floorId`.
 * Contract: callers should pass a `ProjectedGraph` projected up to `< input.floorId` (such as
 * controller's `graphBefore`) so entity aliases and summaries reflect that floor boundary; this
 * selector additionally guards edges and open loops resolved/invalidated at `>= input.floorId`.
 */
export function selectExtractionContext(
  graph: ProjectedGraph,
  input: Pick<ExtractionInput, 'floorId' | 'cleanedProse' | 'previousProse' | 'pairedUserMessage'>,
  limits: { maxEntities?: number; maxEdges?: number; maxEvents?: number } = {},
) {
  const maxFloorExclusive = input.floorId;
  // Construct point-in-time historical events first so both the retrieval index and open-loop
  // ranking see loops resolved/broken at `>= maxFloorExclusive` as still open.
  const events = [...graph.events.values()]
    .filter(event => event.floorId < maxFloorExclusive)
    .map(event => {
      if (event.openLoop?.resolvedAtFloor !== undefined && event.openLoop.resolvedAtFloor >= maxFloorExclusive) {
        const { resolvedAtFloor: _, ...loop } = event.openLoop;
        return { ...event, openLoop: { ...loop, status: 'open' as const } };
      }
      return event;
    });
  const historicalEventMap = new Map(events.map(event => [event.id, event]));
  // Build or hit the fingerprinted index once and reuse across entity selection and event/loop scoring.
  const retrievalIndex = getOrBuildRetrievalIndex(graph, {
    maxFloorExclusive,
    events: historicalEventMap,
    includeSpans: false,
  });
  const primaryTexts = [input.cleanedProse, input.pairedUserMessage?.cleanedProse ?? ''];
  const { entities, entityWeights } = selectEntityContext(
    graph,
    [...primaryTexts, ...input.previousProse.slice(-2)],
    {
      maxEntities: limits.maxEntities ?? 100,
      primaryTexts,
      maxFloorExclusive,
      retrievalIndex,
    },
  );
  const entityTiers = new Map<string, ContextTier>(
    entities.map(entity => [
      entity.id,
      entityWeights.get(entity.id)! >= 100 ? 1 : entityWeights.get(entity.id)! >= 10 ? 2 : 3,
    ]),
  );
  const highPriority = (ids: string[]) => ids.some(id => (entityWeights.get(id) ?? 0) >= 10);
  const historicalEdges = [...graph.edges.values()].filter(edge => edge.sourceFloor < maxFloorExclusive);
  const gapTargetIds = collectEpistemicGapTargetIds(historicalEdges);
  const isRoutineKnows = (edge: GraphEdge) => isRoutineKnowsSignal(classifyKnowsEdge(edge, historicalEventMap, gapTargetIds));
  const stateKinds = new Set(['STATE', 'KNOWS', ...EPISTEMIC_GAP_KINDS]);
  const edgeTier = (edge: GraphEdge): ContextTier =>
    stateKinds.has(edge.kind) && !isRoutineKnows(edge) && highPriority([edge.fromId, edge.toId]) ? 2 : 3;

  const historicalEntityIds = new Set(
    [...graph.entities.values()].filter(entity => entity.firstFloor < maxFloorExclusive).map(entity => entity.id),
  );
  const existsBeforeFloor = (id: string) => historicalEntityIds.has(id) || historicalEventMap.has(id);

  const edges = historicalEdges
    .filter(
      edge =>
        (edge.invalidAtFloor === undefined || edge.invalidAtFloor >= maxFloorExclusive) &&
        existsBeforeFloor(edge.fromId) &&
        existsBeforeFloor(edge.toId),
    )
    .map((edge): GraphEdge => {
      if (edge.invalidAtFloor !== undefined && edge.invalidAtFloor >= maxFloorExclusive) {
        const { invalidAtFloor: _, ...activeAtFloor } = edge;
        return activeAtFloor;
      }
      return edge;
    })
    .sort((a, b) => edgeTier(a) - edgeTier(b) || Number(isRoutineKnows(a)) - Number(isRoutineKnows(b)) || b.sourceFloor - a.sourceFloor)
    .slice(0, limits.maxEdges ?? 120);
  const edgeTiers = new Map(edges.map(edge => [edge.id, edgeTier(edge)]));

  const extractionQuery = `${input.cleanedProse}\n${input.pairedUserMessage?.cleanedProse ?? ''}`;
  const eventScores = retrievalIndex.searchBm25f(extractionQuery);
  const conceptScores = retrievalIndex.searchConcepts(extractionQuery);
  const highPriorityEntityIds = new Set(
    [...entityWeights.entries()].filter(([, weight]) => weight >= 10).map(([id]) => id),
  );
  const openLoopScores = retrievalIndex.searchOpenLoops(extractionQuery, highPriorityEntityIds);
  const mergedLoopScores = new Map<string, number>(eventScores);
  for (const [id, score] of openLoopScores) {
    mergedLoopScores.set(id, (mergedLoopScores.get(id) ?? 0) + score);
  }
  const mergedDistantScores = new Map<string, number>(eventScores);
  for (const [id, score] of conceptScores) {
    mergedDistantScores.set(id, (mergedDistantScores.get(id) ?? 0) + score * 0.5);
  }

  const selected = new Map<string, EventNode>();
  const maxEvents = limits.maxEvents ?? 60;
  let selectedOpenLoopCount = 0;
  const add = (rows: EventNode[], capOpenLoops = false) => {
    for (const event of rows) {
      if (selected.size >= maxEvents) break;
      if (selected.has(event.id)) continue;
      if (capOpenLoops && event.openLoop?.status === 'open' && selectedOpenLoopCount >= 30) continue;
      selected.set(event.id, event);
      if (event.openLoop?.status === 'open') selectedOpenLoopCount++;
    }
  };

  add(rankOpenLoops(graph, entityWeights, { maxFloorExclusive, lexicalScores: mergedLoopScores }).slice(0, 30));
  add(events.filter(event => event.floorId >= input.floorId - 8).sort((a, b) => b.floorId - a.floorId));

  const distant = events.filter(event => event.floorId < input.floorId - 8 && !selected.has(event.id));
  add(
    distant
      .filter(event => (mergedDistantScores.get(event.id) ?? 0) > 0)
      .sort((a, b) => (mergedDistantScores.get(b.id) ?? 0) - (mergedDistantScores.get(a.id) ?? 0) || b.floorId - a.floorId)
      .slice(0, 15),
    true,
  );

  const eventTiers = new Map<string, ContextTier>(
    [...selected.values()].map(event => [
      event.id,
      event.openLoop?.status === 'open' && highPriority([...event.actorIds, ...event.targetIds])
        ? 1
        : event.openLoop?.status === 'open' || event.floorId >= input.floorId - 8
          ? 2
          : 3,
    ]),
  );
  return { entities, entityWeights, edges, events: [...selected.values()], entityTiers, edgeTiers, eventTiers };
}

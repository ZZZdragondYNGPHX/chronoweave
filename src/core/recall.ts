import type { GraphEdge, ProjectedGraph } from '../types/graph';
import type { RecallDiagnostics, RecallExcludedItem, RecallRequest, RecallSeedScore, RecallSnapshot } from '../types/recall';
import { classifyRecallIntent, compactRecallQueries, requestedPerspectiveIds, retrievalText, shortReplyContext, type ClassifyRecallIntentInput, type LocalRecallIntent } from './queryPlanner';
import {
  allocateGatedSeeds,
  CHANNEL_MIN_SIGNIFICANCE,
  collectDirectChannelScores,
  computeNodeVectorScores,
  fuseEventCandidates,
  scoreEventEvidence,
  selectEffectiveQueries,
  STRONG_CONTENT_EVIDENCE,
  type EventFusionResult,
  type GatedSeedCandidate,
} from './rankFusion';
import { getOrBuildAssociativeIndex } from './associativeIndex';
import { getOrBuildRetrievalIndexWithStatus, HUB_MIN_FLOORS } from './retrievalIndex';
import { buildAdjacency, DEFAULT_PPR_DAMPING, directedPersonalizedPageRank, personalizedPageRank } from './ppr';
import { reconstructBoundedEvidence, type ReconstructResult } from './reconstruct';
import { buildRelationGraph } from './relationGraph';
import { selectDiverseEventsMMR } from './mmr';
import { encodeWire } from './wireEncoder';
import { hashJson } from './hash';
import { devLogger, type DevLogger } from './devLogger';
import { buildStateSlotIndex, sliceProjectedGraphAsOfFloor } from './temporal';
import { classifyKnowsEdge, collectEpistemicGapTargetIds, EPISTEMIC_GAP_KINDS, filterByPerspective, isRoutineKnowsSignal } from './epistemic';
import { buildProspectiveIndex, scoreProspectiveTriggers } from './prospective';
import { coordinateHierarchy } from './hierarchy';
import { getProjectionSource } from './ledger';

/**
 * WP5 experimental defaults kept off after A7 ablation:
 * both PMI and PRF had 0 regression and small val-only lift, but +0.00pp net gain on blind-test
 * and Budget=1024, so they remain opt-in experimental switches (`nextOptions.usePmi` / `usePrf`).
 */
export const DEFAULT_USE_PMI = false;
export const DEFAULT_USE_PRF = false;

type ContextualRecallRequest = RecallRequest & Pick<ClassifyRecallIntentInput, 'latestAssistantText' | 'hasAwaitingCovenant'>;

export function prepareRecallCandidates(graph: ProjectedGraph, request: ContextualRecallRequest) {
  const prepareStart = performance.now();
  const excludedItems: RecallExcludedItem[] = [];
  const context = { latestUserText: request.queryText, recentTexts: request.recentTexts,
    latestAssistantText: request.latestAssistantText, hasAwaitingCovenant: request.hasAwaitingCovenant };
  const temporalIntent = request.nextOptions?.intent ?? classifyRecallIntent(context);
  const timeConstraint = request.nextOptions?.useTemporal !== false ? temporalIntent?.timeConstraint : undefined;
  const asOfFloor = request.nextOptions?.useTemporal !== false
    ? request.nextOptions?.asOfFloor ?? timeConstraint?.asOfFloor ?? timeConstraint?.toFloor : undefined;
  const lowerFloor = request.nextOptions?.asOfFloor === undefined ? timeConstraint?.fromFloor : undefined;
  const fromFloor = lowerFloor !== undefined && Number.isInteger(lowerFloor) && lowerFloor >= 0 ? lowerFloor : undefined;
  let authorityGraph: ProjectedGraph = request.nextOptions?.authorityGraph ?? graph;
  const perspective = request.nextOptions?.perspective;
  const audience = perspective ? undefined : requestedPerspectiveIds(request.queryText, authorityGraph, temporalIntent);
  const effectivePerspective = audience?.length ? { mode: 'character' as const, entityIds: audience }
    : perspective?.mode === 'character' || request.nextOptions?.useEpistemic !== false ? perspective : undefined;
  if (asOfFloor !== undefined) {
    const original = graph;
    const originalAuthority = authorityGraph;
    const historical = originalAuthority.activeFloorSwipes.some(path => path.floorId > asOfFloor)
      || (getProjectionSource(originalAuthority)?.deltas ?? []).some(delta => delta.chatId === originalAuthority.chatId && delta.floorId > asOfFloor);
    authorityGraph = sliceProjectedGraphAsOfFloor(originalAuthority, asOfFloor, { historical, preserveDeletions: true });
    graph = original === originalAuthority ? authorityGraph : sliceProjectedGraphAsOfFloor(original, asOfFloor, { historical, preserveDeletions: true });
    graph.timeline = authorityGraph.timeline;
    for (const [nodeType, before, after] of [
      ['event', original.events, graph.events], ['edge', original.edges, graph.edges], ['span', original.spans, graph.spans],
    ] as const) for (const id of before.keys()) if (!after.has(id)) excludedItems.push({ id, nodeType, reason: `after asOfFloor ${asOfFloor}` });
    for (const chapter of request.chapters ?? []) if (chapter.floorEnd > asOfFloor) excludedItems.push({ id: chapter.id, nodeType: 'chapter', reason: `after asOfFloor ${asOfFloor}` });
  }
  const allowed = new Set(request.truncationPlan.truncatedFloorIds.filter(id => !request.truncationPlan.sentFloorIds.includes(id)));
  if (fromFloor !== undefined) {
    for (const [nodeType, nodes] of [['event', graph.events], ['edge', graph.edges], ['span', graph.spans]] as const) {
      for (const node of nodes.values()) {
        const floorId = 'sourceFloor' in node ? node.sourceFloor : node.floorId;
        if (allowed.has(floorId) && floorId < fromFloor) excludedItems.push({ id: node.id, nodeType, reason: `before fromFloor ${fromFloor}` });
      }
    }
    for (const chapter of request.chapters ?? []) if (chapter.floorStart < fromFloor) excludedItems.push({ id: chapter.id, nodeType: 'chapter', reason: `before fromFloor ${fromFloor}` });
    for (const id of allowed) if (id < fromFloor || (asOfFloor !== undefined && fromFloor > asOfFloor)) allowed.delete(id);
  }
  const sent = new Set(request.truncationPlan.sentFloorIds);
  const currentFloor = asOfFloor ?? Math.max(-1, ...allowed, ...sent);
  const farFloors = new Set(request.truncationPlan.farTruncatedFloorIds.filter(id => allowed.has(id) && !request.truncationPlan.bridgeFloorIds.includes(id)));
  let events = new Map([...graph.events].filter(([, e]) => allowed.has(e.floorId)).map(([id, e]) => {
    if (e.openLoop?.resolvedAtFloor !== undefined && sent.has(e.openLoop.resolvedAtFloor)) {
      const { resolvedAtFloor: _, ...loop } = e.openLoop;
      return [id, { ...e, openLoop: { ...loop, status: 'open' as const } }];
    }
    return [id, e];
  }));
  let spans = new Map([...graph.spans].filter(([, span]) => {
    if (!allowed.has(span.floorId)) return false;
    if (!span.eventIds.length || span.eventIds.every(id => events.has(id))) return true;
    if (fromFloor !== undefined && span.eventIds.some(id => (graph.events.get(id)?.floorId ?? Infinity) < fromFloor)) {
      excludedItems.push({ id: span.id, nodeType: 'span', reason: `before fromFloor ${fromFloor}` });
    } else excludedItems.push({ id: span.id, nodeType: 'span', reason: 'span references unavailable event' });
    return false;
  }));
  const entityIds = new Set([...events.values()].flatMap(e => [...e.actorIds, ...e.targetIds]).concat([...spans.values()].flatMap(s => s.entityIds)));
  let validEdges: GraphEdge[] = [...graph.edges.values()].filter(e => allowed.has(e.sourceFloor) && e.validFromFloor <= currentFloor).map(e => {
    if (e.kind === 'KNOWS' || EPISTEMIC_GAP_KINDS.has(e.kind)) {
      const invalidAtFloor = authorityGraph.edges.get(e.id)?.invalidAtFloor;
      if (invalidAtFloor !== undefined) return { ...e, invalidAtFloor };
    }
    if (e.kind === 'STATE' && e.invalidAtFloor !== undefined && sent.has(e.invalidAtFloor)) { const { invalidAtFloor: _, ...historical } = e; return historical; }
    return e;
  });
  if (request.nextOptions?.useTemporal !== false) {
    const slots = buildStateSlotIndex({ ...graph, events, edges: new Map(validEdges.map(edge => [edge.id, edge])) });
    const intervals = new Map([...graph.entities.keys()].flatMap(id => slots.getStateHistory(id)).map(state => [state.edge.id, state]));
    validEdges = validEdges.map(edge => {
      const interval = intervals.get(edge.id);
      return interval?.invalidAtFloor !== undefined && interval.invalidAtFloor !== edge.invalidAtFloor
        ? { ...edge, invalidAtFloor: interval.invalidAtFloor } : edge;
    });
  }
  for (const edge of validEdges) for (const id of [edge.fromId, edge.toId]) if (graph.entities.has(id) && graph.entities.get(id)!.firstFloor <= edge.sourceFloor) entityIds.add(id);
  let chapters = (request.chapters ?? []).filter(chapter => {
    if (chapter.chatId !== graph.chatId || chapter.status !== 'ok') return false;
    if (asOfFloor !== undefined && chapter.floorEnd > asOfFloor) return false;
    if (fromFloor !== undefined && chapter.floorStart < fromFloor) return false;
    for (let f = chapter.floorStart; f <= chapter.floorEnd; f++) if (!request.truncationPlan.farTruncatedFloorIds.includes(f)) return false;
    return true;
  });
  for (const chapter of chapters) for (const id of chapter.keyEntityIds) entityIds.add(id);
  let entities = new Map([...graph.entities].filter(([id, entity]) => entityIds.has(id) && entity.firstFloor <= Math.max(-1, ...allowed)));
  const exists = (id: string) => entities.has(id) || events.has(id);
  // Keep full epistemic evidence up to asOfFloor (including sent-floor edges) for access control,
  // while floor cropping (`allowed`) only determines which records may be recalled/emitted.
  const perspectiveGraph: ProjectedGraph = authorityGraph;
  // Omniscient preparation is an identity view; its highlights are only used at injection.
  if (effectivePerspective?.mode === 'character') {
    const view = filterByPerspective(perspectiveGraph, effectivePerspective, {
      events: [...events.values()], edges: validEdges, spans: [...spans.values()], chapters, entities: [...entities.values()], asOfFloor, timeline: graph.timeline,
    });
    excludedItems.push(...view.excludedItems);
    events = new Map(view.events!.map(event => [event.id, event]));
    spans = new Map(view.spans!.map(span => [span.id, span]));
    entities = new Map(view.entities!.map(entity => [entity.id, entity]));
    chapters = view.chapters!;
    validEdges = view.edges!;
    graph = { ...graph, timeline: view.timeline };
  }
  const filtered: ProjectedGraph = { ...graph, entities, events, spans, edges: new Map(validEdges.filter(e => exists(e.fromId) && exists(e.toId)).map(e => [e.id, e])) };
  const documents = [
    ...chapters.map(chapter => ({ id: chapter.id, type: 'chapter' as const, embedding: request.nodeEmbeddings?.get(chapter.id) ?? chapter.embedding })),
    ...[...entities.values()].map(e => ({ id: e.id, type: 'entity' as const, embedding: e.embedding ?? (graph.invalidatedEmbeddingIds?.has(e.id) ? undefined : request.nodeEmbeddings?.get(e.id)) })),
    ...[...events.values()].map(e => ({ id: e.id, type: 'event' as const, embedding: e.embedding ?? (graph.invalidatedEmbeddingIds?.has(e.id) ? undefined : request.nodeEmbeddings?.get(e.id)) })),
    ...[...spans.values()].map(s => ({ id: s.id, type: 'span' as const, embedding: s.embedding ?? request.nodeEmbeddings?.get(s.id) })),
  ];
  const queryEmbeddings = request.queryEmbeddings?.length ? request.queryEmbeddings : request.queryEmbedding ? [request.queryEmbedding] : [];
  const authoritativeOpenLoopIds = new Set<string>();
  // Wire replays historical state. Search and trigger scoring use current status
  // without importing unfiltered atoms, names or cues from the authority graph.
  const searchEvents = new Map(events);
  for (const [id, event] of events) {
    const authEvent = authorityGraph.events.get(id) ?? graph.events.get(id) ?? event;
    if (authEvent.openLoop?.status === 'open') authoritativeOpenLoopIds.add(id);
    if (event.openLoop && authEvent.openLoop?.status !== event.openLoop.status) {
      searchEvents.set(id, { ...event, openLoop: authEvent.openLoop && { ...event.openLoop, status: authEvent.openLoop.status } });
    }
  }
  const anchors = new Map<string, number>();
  for (const { entityId, weight } of request.activeEntityAnchors ?? []) if (entities.has(entityId) && Number.isFinite(weight) && weight > 0) anchors.set(entityId, Math.max(anchors.get(entityId) ?? 0, weight));
  for (const id of request.plannerEntityIds ?? []) if (entities.has(id)) anchors.set(id, Math.max(anchors.get(id) ?? 0, 1));
  for (const id of request.plannerLoopIds ?? []) {
    const loopOpen = authoritativeOpenLoopIds.has(id);
    if (loopOpen) anchors.set(id, 1);
  }

  const lexicalNormalized = new Map<string, number>();
  let fusionResult: EventFusionResult | undefined;
  let evidence: ReturnType<typeof scoreEventEvidence> | undefined;
  let prfResult: ReconstructResult | undefined;
  let spanDirectScores: Map<string, number> | undefined;
  let chapterDirectScores: Map<string, number> | undefined;
  let seedScores: RecallSeedScore[];
  let seeds: Map<string, number>;
  let ppr: Map<string, number>;
  let indexCacheHit = false;

  const nextOpts = request.nextOptions;
  const useEntityChannel = nextOpts?.useEntityChannel ?? true;
  const fusionMode = nextOpts?.fusionMode ?? 'intent_rrf';
  const indexLookup = getOrBuildRetrievalIndexWithStatus(graph, {
    allowedFloors: allowed,
    entities,
    events: searchEvents,
    spans,
    chapters,
    bm25f: nextOpts?.bm25f,
    useUniformWeights: nextOpts?.useUniformWeights,
    cueMode: nextOpts?.cueMode,
  });
  const retrievalIndex = indexLookup.index;
  const small = retrievalIndex.totalEventFloors < HUB_MIN_FLOORS;
  indexCacheHit = indexLookup.cacheHit;
  // The initial pass can predate the assistant context or the covenant projection.
  const supplied = nextOpts?.intent;
  const local = supplied && supplied.primary !== 'low_info' ? supplied : classifyRecallIntent({
    ...context,
    graph: authorityGraph,
    activeEntityIds: (request.activeEntityAnchors ?? []).map(a => a.entityId),
    retrievalIndex,
  });
  const resolvedIntent: LocalRecallIntent = local.primary === 'continue' ? local : supplied ?? local;
  const previous = resolvedIntent.primary === 'continue' && shortReplyContext(context);
  if (previous) {
    for (const id of retrievalIndex.matchEntities(previous).keys()) if (entities.has(id)) anchors.set(id, 1);
    if (!request.usedQueryRewrite && !request.rewrittenQueries?.length
      && !request.queries?.some(text => text.trim() && text.trim() !== request.queryText.trim())) {
      request = { ...request, queries: [previous] };
    }
  }
  const selection = selectEffectiveQueries(request, resolvedIntent, retrievalIndex);
  const { queries, decaySecondary } = selection;
  const nodeVectors = computeNodeVectorScores(documents, queryEmbeddings, selection);
  const sceneIds = new Set((request.activeEntityAnchors ?? [])
    .filter(a => a.weight >= 0.5 && authorityGraph.entities.has(a.entityId)).map(a => a.entityId));
  if (!request.activeEntityAnchors?.length) {
    for (const id of resolvedIntent.activeEntityIds) if (!resolvedIntent.explicitEntityIds.includes(id)) sceneIds.add(id);
  }
  // A newly arrived participant may have no document in the cropped index.
  // Only supplement a scene that lacks any distinctive in-scope anchors.
  if (effectivePerspective?.mode !== 'character' && sent.size && [...sceneIds].every(id => retrievalIndex.entityStats.get(id)?.isHub)) {
    const latest = Math.max(...sent);
    for (const event of authorityGraph.events.values()) {
      if (!sent.has(event.floorId) || event.floorId < latest - 2) continue;
      for (const id of [...event.actorIds, ...event.targetIds]) sceneIds.add(id);
    }
  }
  for (const id of resolvedIntent.excludedEntityIds ?? []) {
    anchors.delete(id);
    sceneIds.delete(id);
  }
  const prospectiveScores = nextOpts?.useProspective !== false
    ? scoreProspectiveTriggers(buildProspectiveIndex({ ...filtered, events: searchEvents }), {
      queryText: queries[0] ?? '', recentTexts: queries.slice(1), decaySecondary, retrievalIndex,
      activeEntityIds: resolvedIntent.activeEntityIds,
      eventIds: request.plannerLoopIds, loopIds: request.plannerLoopIds,
    }) : new Map<string, number>();
  const triggerWeight = resolvedIntent.kinds.includes('prospective') ? 1 : 0.5;
  const explicit = new Set(resolvedIntent.explicitEntityIds);
  const protectedKinds = new Set(['STATE', ...EPISTEMIC_GAP_KINDS]);
  const isCurrentEdge = (edge: GraphEdge) => edge.invalidAtFloor === undefined && authorityGraph.edges.get(edge.id)?.invalidAtFloor === undefined;
  const canProtect = (id: string) => !evidence?.conflicts.has(id) && (!events.get(id)?.openLoop || authoritativeOpenLoopIds.has(id));
  const targetsExplicit = (edge: GraphEdge) => protectedKinds.has(edge.kind)
    && (explicit.has(edge.fromId) || explicit.has(edge.toId)) && canProtect(edge.fromId) && canProtect(edge.toId);
  const runPpr = (restart: Map<string, number>) => {
    const mode = nextOpts?.pprMode ?? 'relation';
    if (mode === 'none') return new Map<string, number>();
    const damping = nextOpts?.pprDamping ?? DEFAULT_PPR_DAMPING;
    if (!Number.isFinite(damping) || damping < 0 || damping > 1) throw new RangeError('pprDamping must be in [0, 1]');
    return mode === 'legacy'
      ? personalizedPageRank(buildAdjacency(filtered, chapters), restart, damping)
      : directedPersonalizedPageRank(buildRelationGraph(filtered, resolvedIntent, chapters, {
        queryText: request.queryText,
      }), restart, { damping });
  };

  if (fusionMode === 'legacy_linear') {
    const bm25Scores = retrievalIndex.searchBm25fMulti(queries, decaySecondary);
    for (const [id, score] of prospectiveScores) bm25Scores.set(id, Math.max(bm25Scores.get(id) ?? 0, score * triggerWeight));
    const entityChannelScores = useEntityChannel
      ? retrievalIndex.matchEntitiesMulti(queries, decaySecondary)
      : new Map<string, number>();

    // Normalize per node type to eliminate cross-type lexicalMax suppression (V1③ / V3①).
    const typeMax: Record<'chapter' | 'entity' | 'event' | 'span', number> = {
      chapter: 1,
      entity: 1,
      event: 1,
      span: 1,
    };
    for (const document of documents) {
      const raw = bm25Scores.get(document.id) ?? 0;
      if (raw > typeMax[document.type]) typeMax[document.type] = raw;
    }
    for (const document of documents) {
      const raw = bm25Scores.get(document.id) ?? 0;
      const bm25Norm = raw > 0 ? raw / typeMax[document.type] : 0;
      if (document.type === 'entity' && useEntityChannel) {
        const entityScore = entityChannelScores.get(document.id) ?? 0;
        const combined = 0.65 * entityScore + 0.35 * bm25Norm;
        if (combined > 0) lexicalNormalized.set(document.id, Math.min(1, combined));
      } else if (bm25Norm > 0) {
        lexicalNormalized.set(document.id, bm25Norm);
      }
    }

    seedScores = documents.map(document => {
      const lexicalScore = lexicalNormalized.get(document.id) ?? 0;
      const hasVector = nodeVectors.hasVector.has(document.id);
      const vectorScore = nodeVectors.scores.get(document.id) ?? 0;
      return {
        nodeId: document.id, nodeType: document.type, lexicalScore, vectorScore,
        fusedSeedScore: hasVector ? 0.35 * lexicalScore + 0.65 * vectorScore : lexicalScore, pprScore: 0,
        ...(anchors.has(document.id) ? { anchorScore: anchors.get(document.id) } : {}),
      };
    });
    seeds = new Map<string, number>();
    for (const type of ['entity', 'event', 'span', 'chapter'] as const) {
      const group = seedScores.filter(score => score.nodeType === type && score.fusedSeedScore > 0).sort((a, b) => b.fusedSeedScore - a.fusedSeedScore).slice(0, 8);
      const total = group.reduce((sum, score) => sum + score.fusedSeedScore, 0) || 1;
      for (const score of group) seeds.set(score.nodeId, score.fusedSeedScore / total);
    }
    const anchorTotal = [...anchors.values()].reduce((sum, score) => sum + score, 0) || 1;
    for (const [id, weight] of anchors) seeds.set(id, (seeds.get(id) ?? 0) + weight / anchorTotal);
    ppr = runPpr(seeds);
    for (const score of seedScores) score.pprScore = ppr.get(score.nodeId) ?? 0;
    seedScores.sort((a, b) => b.pprScore - a.pprScore || b.fusedSeedScore - a.fusedSeedScore);
  } else {
    const direct = collectDirectChannelScores({
      retrievalIndex,
      selection,
      openLoopIds: authoritativeOpenLoopIds,
      request,
      intent: resolvedIntent,
      events,
      spans,
      chapters,
      queryEmbeddings,
      nodeVectorScores: nodeVectors.scores,
      nodeHasVector: nodeVectors.hasVector,
    });
    // Remove any loops that were already resolved/broken in authoritative state (e.g. on sent floors)
    // so sent-floor Wire display rollback never reactivates the openLoop trigger channel.
    for (const id of [...direct.openLoopEvents.keys()]) {
      if (!authoritativeOpenLoopIds.has(id)) direct.openLoopEvents.delete(id);
    }
    for (const [id, score] of prospectiveScores) {
      if (authoritativeOpenLoopIds.has(id)) {
        direct.openLoopEvents.set(id, Math.max(direct.openLoopEvents.get(id) ?? 0, score * triggerWeight));
      }
    }
    spanDirectScores = direct.spanDirectScores;
    chapterDirectScores = direct.chapterDirectScores;
    if (nextOpts?.enableEmptyGating !== false) {
      evidence = scoreEventEvidence({
        index: retrievalIndex, selection, queryText: request.queryText, intent: resolvedIntent, direct, events, spans, entities: authorityGraph.entities,
        sceneIds, farFloors, plannerEntityIds: request.plannerEntityIds, plannerLoopIds: request.plannerLoopIds,
        prospective: prospectiveScores,
      });
      for (const id of evidence.conflicts) {
        spanDirectScores.delete(id);
        chapterDirectScores.delete(id);
      }
      for (const id of spanDirectScores.keys()) {
        const span = spans.get(id)!;
        if (!farFloors.has(span.floorId)) continue;
        // A paired user quote may precede its assistant event by one floor.
        if ((evidence.content.get(id) ?? 0) >= 0.5 && !span.eventIds.some(eventId => evidence!.conflicts.has(eventId))) continue;
        if (span.eventIds.length ? !span.eventIds.some(eventId => evidence!.scores.has(eventId)) : !small) spanDirectScores.delete(id);
      }
      if (!small && !resolvedIntent.kinds.includes('overview')) {
        for (const id of chapterDirectScores.keys()) {
          if ((evidence.content.get(id) ?? 0) < 0.5 && !chapters.find(c => c.id === id)?.keyEntityIds
            .some(entityId => resolvedIntent.explicitEntityIds.includes(entityId))) chapterDirectScores.delete(id);
        }
      }
    }

    // Normalize per node type for diagnostic `lexicalScore` without cross-type suppression.
    const typeMax: Record<'chapter' | 'entity' | 'event' | 'span', number> = {
      chapter: 1,
      entity: 1,
      event: 1,
      span: 1,
    };
    for (const document of documents) {
      const raw = document.type === 'event'
        ? Math.max(
            direct.bm25fEvents.get(document.id) ?? 0,
            direct.conceptEvents.get(document.id) ?? 0,
            direct.openLoopEvents.get(document.id) ?? 0,
          )
        : (direct.bm25RawByDoc.get(document.id) ?? 0);
      if (raw > typeMax[document.type]) typeMax[document.type] = raw;
    }

    const gatedCandidates: GatedSeedCandidate[] = [];
    seedScores = documents.map(document => {
      const rawBm25 = direct.bm25RawByDoc.get(document.id) ?? 0;
      let rawLexicalScore = rawBm25;
      let lexicalScore = 0;

      if (document.type === 'entity') {
        const entityConf = direct.entityConfById.get(document.id) ?? 0;
        const bm25Norm = rawBm25 > 0 ? rawBm25 / typeMax.entity : 0;
        if (useEntityChannel) {
          lexicalScore = Math.min(1, 0.65 * entityConf + 0.35 * bm25Norm);
          rawLexicalScore = Math.max(entityConf, rawBm25 / 3.5);
        } else {
          lexicalScore = bm25Norm;
          rawLexicalScore = rawBm25 / 3.5;
        }
      } else if (document.type === 'event') {
        const evBm25 = direct.bm25fEvents.get(document.id) ?? 0;
        const evLoopRaw = direct.openLoopEvents.get(document.id) ?? 0;
        const evLoop = evLoopRaw >= 1.15 ? evLoopRaw : 0;
        const loopBoost = resolvedIntent.primary === 'prospective' || resolvedIntent.kinds.includes('prospective') ? 1.5 : 0.9;
        rawLexicalScore = Math.max(evBm25, evLoop * loopBoost);
        const lexPeak = Math.max(evBm25, evLoop);
        lexicalScore = lexPeak > 0 ? Math.min(1, lexPeak / typeMax.event) : 0;
      } else {
        lexicalScore = rawBm25 > 0 ? rawBm25 / typeMax[document.type] : 0;
        rawLexicalScore = rawBm25;
      }
      if (lexicalScore > 0) lexicalNormalized.set(document.id, lexicalScore);

      const hasVector = nodeVectors.hasVector.has(document.id);
      const vectorScore = hasVector ? (nodeVectors.scores.get(document.id) ?? 0) : 0;
      const fusedSeedScore = hasVector ? 0.35 * lexicalScore + 0.65 * vectorScore : lexicalScore;

      if (!evidence || (document.type === 'event' ? evidence.scores.has(document.id) : !evidence.conflicts.has(document.id))) gatedCandidates.push({
        nodeId: document.id,
        nodeType: document.type,
        rawLexicalScore,
        lexicalScore,
        vectorScore,
        hasVector,
      });

      return {
        nodeId: document.id,
        nodeType: document.type,
        lexicalScore,
        vectorScore,
        fusedSeedScore,
        pprScore: 0,
        ...(anchors.has(document.id) ? { anchorScore: anchors.get(document.id) } : {}),
      };
    });

    const hasPlannerAnchor = request.plannerEntityIds?.some(id => entities.has(id)) || request.plannerLoopIds?.some(id => authoritativeOpenLoopIds.has(id));
    const suppressAnchorsForLowInfo = (nextOpts?.enableEmptyGating ?? true)
      && resolvedIntent.primary === 'low_info'
      && resolvedIntent.confidence >= 0.8
      && resolvedIntent.explicitEntityIds.length === 0
      && !hasPlannerAnchor;
    const seedAlloc = allocateGatedSeeds(gatedCandidates, {
      entityStats: retrievalIndex.entityStats,
      explicitEntityIds: new Set(resolvedIntent.explicitEntityIds),
      anchors: suppressAnchorsForLowInfo ? undefined : anchors,
      minRawLexicalByType: {
        event: direct.dynamicThresholds.bm25f * 0.55,
        span: direct.dynamicThresholds.bm25f * 0.5,
        chapter: direct.dynamicThresholds.chapter,
      },
    });
    seeds = seedAlloc.seeds;
    ppr = runPpr(seeds);

    const eventPprScores = new Map<string, number>();
    for (const score of seedScores) {
      score.pprScore = ppr.get(score.nodeId) ?? 0;
      if (score.nodeType === 'event' && score.pprScore > 0) {
        eventPprScores.set(score.nodeId, score.pprScore);
      }
    }

    const usePmi = nextOpts?.usePmi ?? DEFAULT_USE_PMI;
    const usePrf = nextOpts?.usePrf ?? DEFAULT_USE_PRF;

    let pmiEvents: Map<string, number> | undefined;
    if (usePmi) {
      if (suppressAnchorsForLowInfo) {
        pmiEvents = new Map();
      } else {
        const associativeIndex = getOrBuildAssociativeIndex(graph, {
          allowedFloors: allowed,
          entities,
          events,
          cueMode: nextOpts?.cueMode,
          minSupport: nextOpts?.pmiMinSupport,
          maxNeighbors: nextOpts?.pmiMaxNeighbors,
        });
        const seedEntityIds = new Set<string>([
          ...resolvedIntent.explicitEntityIds,
          ...(request.plannerEntityIds ?? []),
        ]);
        for (const [eid, conf] of direct.entityConfById) {
          if (conf >= 0.5) seedEntityIds.add(eid);
        }
        const seedConcepts = new Set<string>(
          associativeIndex.matchQueryConcepts(direct.effectiveQueries[0] ?? request.queryText),
        );
        const topBm25Seeds = [...direct.bm25fEvents.entries()]
          .filter(([, score]) => score >= direct.dynamicThresholds.bm25f)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 2);
        const topConceptSeeds = [...direct.conceptEvents.entries()]
          .filter(([, score]) => score >= direct.dynamicThresholds.concept)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 2);
        for (const [evId] of [...topBm25Seeds, ...topConceptSeeds]) {
          const ev = events.get(evId);
          if (!ev) continue;
          if (ev.sceneTag) seedConcepts.add(ev.sceneTag);
          for (const c of ev.retrievalCues?.concepts ?? []) seedConcepts.add(c);
        }
        pmiEvents = associativeIndex.expandEventsByPmi(seedEntityIds, seedConcepts, events);
      }
    }

    const hasStructuralEvidence = explicit.size > 0 && evidence?.scores.size === 0
      && validEdges.some(edge => filtered.edges.has(edge.id) && isCurrentEdge(edge) && targetsExplicit(edge));
    const runFusion = (prfScores?: ReadonlyMap<string, number>) => fuseEventCandidates({
      intent: resolvedIntent,
      evidence: evidence?.scores,
      events,
      channels: {
        bm25f: direct.bm25fEvents,
        entity: direct.entityEvents,
        concept: direct.conceptEvents,
        openLoop: direct.openLoopEvents,
        vector: direct.vectorEvents,
        ppr: eventPprScores,
        ...(usePmi ? { pmi: pmiEvents } : {}),
        ...(prfScores ? { prf: prfScores } : {}),
      },
      channelAvailability: {
        entityEnabled: direct.entityChannelEnabled,
        hasVectorQuery: direct.hasVectorQuery,
        hasMatchingEventEmbeddings: direct.hasMatchingEventEmbeddings,
        ...(usePmi ? { pmiEnabled: true } : {}),
        ...(prfScores ? { prfEnabled: true } : {}),
      },
      hasPlannerAnchor: hasPlannerAnchor || (resolvedIntent.primary === 'low_info'
        && resolvedIntent.confidence < 0.8 && anchors.size > 0),
      hasSignificantChapter: direct.chapterDirectScores.size > 0,
      hasStructuralEvidence,
      hasSignificantSpan: [...direct.spanDirectScores.keys()].some(id => farFloors.has(spans.get(id)!.floorId)),
      fusionMode,
      rrfK: nextOpts?.rrfK,
      channelTopK: nextOpts?.channelTopK,
      eventPoolSize: nextOpts?.eventPoolSize,
      enableEmptyGating: nextOpts?.enableEmptyGating,
      minSignificanceOverrides: {
        bm25f: direct.dynamicThresholds.bm25f,
        concept: direct.dynamicThresholds.concept,
      },
    });

    fusionResult = runFusion();

    if (usePrf) {
      prfResult = reconstructBoundedEvidence({
        graph: filtered,
        intent: resolvedIntent,
        retrievalIndex,
        initialFusion: fusionResult,
        directChannels: direct,
        queryText: request.queryText,
        suppressFarRecall: fusionResult.suppressFarRecall,
        maxDepth: nextOpts?.prfMaxDepth,
      });
      if (prfResult.triggered && !prfResult.rolledBack && prfResult.scores.size > 0) {
        fusionResult = runFusion(prfResult.scores);
      }
    }

    for (const score of seedScores) {
      if (score.nodeType !== 'event') continue;
      const fused = fusionResult.candidateMap.get(score.nodeId);
      if (!fused) continue;
      score.fusionScore = fused.fusionScore;
      score.channelRanks = fused.channelRanks;
      score.fusionReasons = fused.fusionReasons;
    }

    seedScores.sort((a, b) =>
      (b.fusionScore ?? 0) - (a.fusionScore ?? 0)
      || b.pprScore - a.pprScore
      || b.fusedSeedScore - a.fusedSeedScore,
    );
  }
  const bridgeFloors = request.budget.bridgeMaxFloors <= 0 ? [] : request.truncationPlan.bridgeFloorIds.filter(id => allowed.has(id));
  const bridgeEvents = [...events.values()].filter(e => bridgeFloors.includes(e.floorId)).sort((a, b) => a.floorId - b.floorId);
  const bridgeIds = new Set(bridgeEvents.map(e => e.id));
  const activeEntities = new Set([...anchors.keys()].filter(id => entities.has(id)));
  const protectable = new Set([...activeEntities, ...explicit].filter(id => entities.has(id)
    && (explicit.has(id) || (!retrievalIndex.entityStats.get(id)?.isHub && (small || (anchors.get(id) ?? 0) >= 0.5)))));
  const protectedEvents = new Set((request.plannerLoopIds ?? []).filter(id => authoritativeOpenLoopIds.has(id) && !evidence?.conflicts.has(id)));
  const relevantFloors = new Set<number>();
  if (evidence) for (const id of evidence.scores.keys()) {
    if ((evidence.content.get(id) ?? 0) >= STRONG_CONTENT_EVIDENCE || protectedEvents.has(id)) relevantFloors.add(events.get(id)!.floorId);
  }
  const necessary = (id: string) => canProtect(id) && (!events.has(id) || small || !evidence || evidence.scores.has(id));
  const protectedEdges: GraphEdge[] = [];
  const loopCandidates = new Set<string>();
  for (const edge of filtered.edges.values()) {
    if (!isCurrentEdge(edge)) continue;
    const ends = [edge.fromId, edge.toId];
    if (!ends.some(id => protectable.has(id))) continue;
    // The edge itself can be the only evidence. Its target need not mention
    // the person kept unaware, or even be an event for a possession state.
    const targeted = targetsExplicit(edge);
    if (!targeted && !ends.every(necessary)) continue;
    for (const id of ends) if (authoritativeOpenLoopIds.has(id)) loopCandidates.add(id);
    if (!protectedKinds.has(edge.kind) || (!targeted && !small && !relevantFloors.has(edge.sourceFloor))) continue;
    protectedEdges.push(edge);
    for (const id of ends) if (events.has(id)) protectedEvents.add(id);
  }
  for (const id of authoritativeOpenLoopIds) {
    const event = events.get(id)!;
    if ([...event.actorIds, ...event.targetIds].some(pid => protectable.has(pid))) loopCandidates.add(id);
  }
  // Implicit participant matches are bounded. Explicit planner triggers never
  // consume the ordinary loop quota or compete with it on salience alone.
  const ordinary = [...loopCandidates].filter(id => !protectedEvents.has(id) && necessary(id)
    && (small || relevantFloors.has(events.get(id)!.floorId)
      || (prospectiveScores.get(id) ?? 0) * triggerWeight >= CHANNEL_MIN_SIGNIFICANCE.openLoop))
    .sort((a, b) => (fusionResult?.candidateMap.get(b)?.fusionScore ?? 0) - (fusionResult?.candidateMap.get(a)?.fusionScore ?? 0)
      || (prospectiveScores.get(b) ?? 0) - (prospectiveScores.get(a) ?? 0)
      || events.get(b)!.floorId - events.get(a)!.floorId || a.localeCompare(b));
  for (const id of ordinary.slice(0, 2)) protectedEvents.add(id);
  const historicalStates = new Map<string, GraphEdge[]>();
  for (const edge of filtered.edges.values()) if (edge.kind === 'STATE' && edge.invalidAtFloor !== undefined) {
    for (const id of new Set([edge.fromId, edge.toId])) if (entities.has(id)) {
      const history = historicalStates.get(id) ?? [];
      history.push(edge); historicalStates.set(id, history);
    }
  }
  const fullStateHistory = request.nextOptions?.useTemporal !== false
    && (resolvedIntent.kinds.includes('history') || resolvedIntent.timeConstraint?.historical === true);
  const recentStates = new Map([...historicalStates].map(([id, edges]) => {
    const ordered = edges.sort((a, b) => b.validFromFloor - a.validFromFloor || b.sourceFloor - a.sourceFloor);
    return [id, new Set((fullStateHistory ? ordered : ordered.slice(0, 3)).map(edge => edge.id))];
  }));
  if (fullStateHistory) for (const edge of filtered.edges.values()) {
    if (edge.kind === 'STATE' && [edge.fromId, edge.toId].some(id => protectable.has(id)
      && (small || explicit.has(id) || relevantFloors.has(edge.sourceFloor))) && [edge.fromId, edge.toId].every(necessary)) {
      if (!protectedEdges.some(existing => existing.id === edge.id)) protectedEdges.push(edge);
      for (const id of [edge.fromId, edge.toId]) if (events.has(id)) protectedEvents.add(id);
    }
  }
  const edgesByNode = new Map<string, GraphEdge[]>();
  for (const edge of filtered.edges.values()) {
    if (edge.kind === 'STATE' && edge.invalidAtFloor !== undefined && [edge.fromId, edge.toId].some(id => entities.has(id) && !recentStates.get(id)?.has(edge.id))) continue;
    for (const id of new Set([edge.fromId, edge.toId])) {
      const edges = edgesByNode.get(id) ?? [];
      edges.push(edge); edgesByNode.set(id, edges);
    }
  }
  const rankingScores = request.nextOptions?.pprMode === 'none' && !fusionResult
    ? new Map(seedScores.map(score => [score.nodeId, score.fusedSeedScore]))
    : ppr;
  const prepareMs = Math.max(0, Number((performance.now() - prepareStart).toFixed(2)));
  return { chapters, events, spans, entities, filtered, edgesByNode, documents, queryEmbeddings, seedScores, seeds, ppr, rankingScores, bridgeFloors, bridgeEvents, bridgeIds, activeEntities, protectedEvents, protectedEdges, intent: resolvedIntent, fusionResult, prfResult, spanDirectScores, chapterDirectScores, evidence, small,
    temporalGraph: graph, perspectiveGraph, effectivePerspective, authoritativeOpenLoopIds, excludedItems, asOfFloor, indexCacheHit, prepareMs, queries,
    usedEmbedding: nodeVectors.hasVector.size > 0 };
}

export type PreparedRecallCandidates = ReturnType<typeof prepareRecallCandidates>;

/** The Decision model can inspect a wider pool on sparse graphs. On mature
 * graphs, both remote stages share the same absolute admission boundary. */
export function rankFarEvents(pool: PreparedRecallCandidates, request: RecallRequest, forDecision = false) {
  const { events, bridgeIds, protectedEvents, rankingScores, fusionResult, evidence, small } = pool;
  const sparseDecision = forDecision && small;
  if (fusionResult?.suppressFarRecall && !sparseDecision) return [];
  const far = new Set(request.truncationPlan.farTruncatedFloorIds);
  const localScore = (id: string) => fusionResult
    ? fusionResult.candidateMap.get(id)?.fusionScore ?? 0 : rankingScores.get(id) ?? 0;
  const candidates = [...events.values()].filter(event => far.has(event.floorId) && !bridgeIds.has(event.id) && !evidence?.conflicts.has(event.id)
    && !request.truncationPlan.bridgeFloorIds.includes(event.floorId)
    && (protectedEvents.has(event.id) || localScore(event.id) > 0 || sparseDecision || (forDecision && evidence?.scores.has(event.id))));
  const peak = Math.max(Number.EPSILON, ...candidates.map(event => localScore(event.id)));
  const score = (id: string) => forDecision && request.rerankScores
    ? 0.7 * (request.rerankScores.get(id) ?? 0) + 0.3 * localScore(id) / peak
    : localScore(id);
  return candidates.sort((a, b) =>
    Number(protectedEvents.has(b.id)) - Number(protectedEvents.has(a.id)) || score(b.id) - score(a.id)
    || (rankingScores.get(b.id) ?? 0) - (rankingScores.get(a.id) ?? 0) || b.salience - a.salience);
}

function hasSpanSupport(pool: PreparedRecallCandidates, id: string) {
  if (pool.evidence?.conflicts.has(id)) return false;
  if (pool.spanDirectScores?.has(id)) return true;
  if ((pool.rankingScores.get(id) ?? 0) <= 0) return false;
  return !pool.evidence || pool.small || pool.spans.get(id)!.eventIds.some(eventId =>
    pool.evidence!.scores.has(eventId) || pool.protectedEvents.has(eventId));
}

/** Select remote rerank inputs before applying the final Wire budget. */
export function selectRerankCandidates(graph: ProjectedGraph, request: ContextualRecallRequest, prepared?: PreparedRecallCandidates): Array<{ id: string; text: string }> {
  const pool = prepared ?? prepareRecallCandidates(graph, request);
  const { spans, rankingScores, fusionResult, spanDirectScores } = pool;
  if (fusionResult?.suppressFarRecall) return [];
  const far = new Set(request.truncationPlan.farTruncatedFloorIds);
  return [
    ...rankFarEvents(pool, request).slice(0, 32).map(event => ({
      id: event.id, text: [event.atom, event.causalNotes ?? '', ...event.verbatimQuotes].join(' '),
    })),
    ...[...spans.values()]
      .filter(span => far.has(span.floorId) && !request.truncationPlan.bridgeFloorIds.includes(span.floorId) && hasSpanSupport(pool, span.id))
      .sort((a, b) => (spanDirectScores?.get(b.id) ?? 0) - (spanDirectScores?.get(a.id) ?? 0)
        || (rankingScores.get(b.id) ?? 0) - (rankingScores.get(a.id) ?? 0))
      .map(span => ({ id: span.id, text: span.text })),
  ];
}

export function recall(graph: ProjectedGraph, request: ContextualRecallRequest, logger: DevLogger = devLogger, prepared?: PreparedRecallCandidates): RecallSnapshot {
  const recallStart = performance.now();
  const allowed = new Set(request.truncationPlan.truncatedFloorIds.filter(id => !request.truncationPlan.sentFloorIds.includes(id)));
  const decision = request.decisionResult;
  const metadata = {
    usedDecision: Boolean(decision),
    ...(decision ? { decisionRationale: decision.rationale, decisionLatencyMs: decision.latencyMs } : {}),
    effectiveQueryText: allowed.size ? '' : compactRecallQueries(request.queries ?? [], request.queries?.length ? undefined : retrievalText(request.queryText)).join('\n'), rewrittenQueries: request.rewrittenQueries ?? [],
    plannerEntityIds: request.plannerEntityIds ?? [], activeAnchorEntityIds: (request.activeEntityAnchors ?? []).map(anchor => anchor.entityId),
    usedQueryRewrite: request.usedQueryRewrite ?? false, usedRerank: request.rerankScores !== undefined,
    skipReason: (allowed.size === 0 ? 'no_truncated_floors' : request.truncationPlan.farTruncatedFloorIds.length === 0 ? 'bridge_only' : null) as RecallSnapshot['skipReason'],
  };
  if (!allowed.size) return {
    id: `recall_${Date.now()}_${hashJson([graph.chatId, request.queryText])}`, timestamp: Date.now(), chatId: graph.chatId,
    queryText: request.queryText, ...metadata,
    diagnostics: { prepareMs: 0, encodeMs: 0, totalMs: Math.max(0, Number((performance.now() - recallStart).toFixed(2))) },
    usedEmbedding: false, usedQueryRewrite: false, usedRerank: false,
    truncationPlan: request.truncationPlan, totalCandidateCount: 0, seedScores: [], activatedChapterIds: [], activatedEntityIds: [], activatedEventIds: [], activatedEdgeIds: [], activatedSpanIds: [], bridgeEventIds: [], highlightedPaths: [], wireText: '', humanReadableSummary: '',
    tokenUsage: { totalBudget: request.budget.totalTokens, totalUsed: 0, bridgeUsed: 0, graphUsed: 0, quoteUsed: 0, headerUsed: 0 },
  };
  const preparedSupplied = prepared !== undefined;
  const resolvedPrepared = prepared ?? prepareRecallCandidates(graph, request);
  metadata.effectiveQueryText = resolvedPrepared.queries.join('\n');
  const { chapters, events, spans, entities, filtered, edgesByNode, documents, seeds, rankingScores: ppr, bridgeFloors, bridgeEvents, bridgeIds, activeEntities, protectedEvents: baseProtectedEvents, protectedEdges, seedScores: baseSeedScores, intent, fusionResult, spanDirectScores, chapterDirectScores,
    temporalGraph, perspectiveGraph: authorityGraph, authoritativeOpenLoopIds, excludedItems: preparedExclusions, asOfFloor, indexCacheHit, prepareMs, evidence, small } = resolvedPrepared;
  graph = temporalGraph;
  const excludedItems = [...preparedExclusions];
  const seedScores = baseSeedScores.map(score => ({ ...score, ...(request.rerankScores?.has(score.nodeId) ? { rerankScore: request.rerankScores.get(score.nodeId) } : {}) }));
  const farFloors = new Set(request.truncationPlan.farTruncatedFloorIds);
  const protectedEvents = new Set(baseProtectedEvents);
  const isFarEvent = (id: string) => events.has(id) && farFloors.has(events.get(id)!.floorId) && !bridgeIds.has(id) && !request.truncationPlan.bridgeFloorIds.includes(events.get(id)!.floorId);
  const selectable = (id: string) => isFarEvent(id) && !evidence?.conflicts.has(id);
  const decisionLoopSet = new Set((decision?.triggeredLoopIds ?? []).filter(id => selectable(id) && authoritativeOpenLoopIds.has(id)));
  const decisionEventSet = new Set([...decisionLoopSet, ...(decision?.selectedEventIds ?? []).filter(selectable)]);
  const decisionChapterSet = new Set((decision?.selectedChapterIds ?? []).filter(id => !evidence?.conflicts.has(id) && chapters.some(c => c.id === id && farFloors.has(c.floorEnd))));
  const decisionSkipFar = Boolean(decision && request.decisionAllowSkipRecall && decision.skipFarRecall && !decisionEventSet.size && !decisionChapterSet.size && !decisionLoopSet.size);
  const hasSelection = decisionEventSet.size > 0 || decisionChapterSet.size > 0;
  const skipFar = decisionSkipFar || Boolean(fusionResult?.suppressFarRecall && !hasSelection);
  const decisionRanks = new Map([...decisionEventSet].map((id, index) => [id, index + 1]));
  for (const [index, id] of [...decisionChapterSet].entries()) decisionRanks.set(id, index + 1);
  for (const id of decisionLoopSet) protectedEvents.add(id);
  for (const score of seedScores) if (decisionRanks.has(score.nodeId)) score.decisionRank = decisionRanks.get(score.nodeId);
  Object.assign(metadata, {
    decisionSkippedFar: decisionSkipFar,
    ...(intent ? { intent } : {}),
    ...(fusionResult ? { activeChannels: fusionResult.activeChannels, skippedChannels: fusionResult.skippedChannels } : {}),
  });
  const threshold = request.rerankThreshold ?? 0.15;
  const passesRerank = (id: string, floorId: number) => !request.rerankScores || !farFloors.has(floorId) || protectedEvents.has(id) || (request.rerankScores.get(id) ?? 0) >= threshold;
  const maxPpr = Math.max(Number.EPSILON, ...ppr.values());
  const maxFusion = fusionResult
    ? Math.max(Number.EPSILON, ...fusionResult.candidates.map(c => c.fusionScore))
    : Number.EPSILON;
  const rank = (id: string, floorId: number) => {
    const event = events.get(id);
    if (fusionResult && event) {
      const fused = fusionResult.candidateMap.get(id)?.fusionScore ?? 0;
      const score = request.rerankScores && farFloors.has(floorId)
        ? 0.7 * (request.rerankScores.get(id) ?? 0) + 0.3 * (fused / maxFusion)
        : fused;
      return score * (farFloors.has(floorId) && event.salience < 0.35 && event.openLoop?.status !== 'open' && !protectedEvents.has(id) ? 0.7 : 1);
    }
    const score = request.rerankScores && farFloors.has(floorId) ? 0.7 * (request.rerankScores.get(id) ?? 0) + 0.3 * (ppr.get(id) ?? 0) / maxPpr : (ppr.get(id) ?? 0);
    return score * (event && farFloors.has(floorId) && event.salience < 0.35 && event.openLoop?.status !== 'open' && !protectedEvents.has(id) ? 0.7 : 1);
  };
  const sortedEvents = [...events.values()].filter(e => !bridgeIds.has(e.id) && (skipFar ? false : hasSelection ? decisionEventSet.has(e.id) : ((fusionResult ? ((fusionResult.candidateMap.get(e.id)?.fusionScore ?? 0) > 0) : ((ppr.get(e.id) ?? 0) > 0)) || protectedEvents.has(e.id)) && passesRerank(e.id, e.floorId)))
    .sort((a, b) => (decisionRanks.get(a.id) ?? Infinity) - (decisionRanks.get(b.id) ?? Infinity) || Number(protectedEvents.has(b.id)) - Number(protectedEvents.has(a.id)) || rank(b.id, b.floorId) - rank(a.id, a.floorId) || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0) || b.salience - a.salience);
  const useMmr = (request.nextOptions?.useMmr ?? true) && !hasSelection;
  const rankedEvents = useMmr
    ? selectDiverseEventsMMR(sortedEvents.map(event => ({ event, score: rank(event.id, event.floorId) })), {
      graph: filtered,
      lambda: request.nextOptions?.mmrLambda,
      protectedEvents,
      embeddings: request.nodeEmbeddings,
      maxEvents: 32,
    })
    : sortedEvents.slice(0, hasSelection ? 48 : 32);
  const eventIds = new Set([...bridgeIds, ...rankedEvents.map(e => e.id)]);
  const chosenEntityIds = new Set([...(skipFar ? [] : activeEntities), ...[...bridgeEvents, ...rankedEvents].flatMap(e => [...e.actorIds, ...e.targetIds])]);
  const chosenEdges: GraphEdge[] = [];
  const chosenEdgeIds = new Set<string>();
  const isUnselectedFarEvent = (id: string) => isFarEvent(id) && !decisionEventSet.has(id);
  const structuralKinds = new Set(['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS']);
  const addEdge = (edge: GraphEdge) => {
    if (evidence?.conflicts.has(edge.fromId) || evidence?.conflicts.has(edge.toId)) return;
    if (skipFar && (farFloors.has(edge.sourceFloor) || [edge.fromId, edge.toId].some(id => events.has(id) && !bridgeIds.has(id)))) return;
    if (hasSelection && [edge.fromId, edge.toId].some(isUnselectedFarEvent)) return;
    if (evidence && !small && !hasSelection) {
      for (const id of [edge.fromId, edge.toId]) {
        if (!isFarEvent(id) || eventIds.has(id) || protectedEvents.has(id)) continue;
        // A structural edge can cross scenes, but only from substantive evidence
        // or an explicit causal request. Shared participants do not start chains.
        const source = edge.fromId === id ? edge.toId : edge.fromId;
        if (!structuralKinds.has(edge.kind) || !eventIds.has(source)) return;
        if (initialEvents.has(source) && !intent.kinds.includes('causal')
          && (evidence.content.get(source) ?? 0) < STRONG_CONTENT_EVIDENCE && !protectedEvents.has(source)) return;
      }
    }
    if (!chosenEdgeIds.has(edge.id)) { chosenEdges.push(edge); chosenEdgeIds.add(edge.id); }
  };
  const gapTargetIds = collectEpistemicGapTargetIds(authorityGraph.edges.values());
  const isRoutineKnows = (edge: GraphEdge) => isRoutineKnowsSignal(classifyKnowsEdge(edge, events, gapTargetIds));
  const isHighSignalEpistemic = (edge: GraphEdge) => EPISTEMIC_GAP_KINDS.has(edge.kind)
    || (edge.kind === 'KNOWS' && !isRoutineKnows(edge));
  const maxEdges = request.nextOptions?.maxClosureEdges ?? Math.min(64, Math.max(8, Math.floor(request.budget.totalTokens / 32)));
  if (!Number.isInteger(maxEdges) || maxEdges < 0) throw new RangeError('maxClosureEdges must be a non-negative integer');
  const initialEvents = new Set(eventIds);
  const mmrExcluded = new Set(useMmr ? sortedEvents.filter(event => !eventIds.has(event.id)).map(event => event.id) : []);
  const protectedIds = new Set(protectedEdges.map(edge => edge.id));
  const semanticKinds = new Set([...structuralKinds, ...EPISTEMIC_GAP_KINDS, 'KNOWS', 'STATE']);
  const selectedEventFloorsByEntity = new Map<string, Set<number>>();
  const recordEventFloors = (event: { floorId: number; actorIds: string[]; targetIds: string[] }) => {
    for (const eid of [...event.actorIds, ...event.targetIds]) {
      let floors = selectedEventFloorsByEntity.get(eid);
      if (!floors) { floors = new Set(); selectedEventFloorsByEntity.set(eid, floors); }
      floors.add(event.floorId);
    }
  };
  for (const ev of [...bridgeEvents, ...rankedEvents]) recordEventFloors(ev);
  const priority = (edge: GraphEdge) => protectedIds.has(edge.id) ? 0
    : initialEvents.has(edge.fromId) && initialEvents.has(edge.toId) ? 1
      : structuralKinds.has(edge.kind) || isHighSignalEpistemic(edge) ? 2
        : edge.kind === 'STATE' && edge.invalidAtFloor === undefined ? 3 : 4;
  const edgeRank = (edge: GraphEdge) => Math.max(
    rank(edge.fromId, events.get(edge.fromId)?.floorId ?? edge.sourceFloor),
    rank(edge.toId, events.get(edge.toId)?.floorId ?? edge.sourceFloor),
  );
  let frontier = new Set([...eventIds, ...chosenEntityIds]);
  const visited = new Set<string>();
  // At most two expansion layers, with a hard cap shared by direct and context edges.
  for (let depth = 0; depth < 2 && chosenEdges.length < maxEdges; depth++) {
    const candidates = new Map<string, GraphEdge>();
    if (depth === 0 && !skipFar) for (const edge of protectedEdges) candidates.set(edge.id, edge);
    for (const id of frontier) {
      if (visited.has(id)) continue;
      visited.add(id);
      for (const edge of edgesByNode.get(id) ?? []) {
        if (chosenEdgeIds.has(edge.id)) continue;
        const isAlignedEntityEpistemic = !events.has(id)
          && isHighSignalEpistemic(edge)
          && (selectedEventFloorsByEntity.get(id)?.has(edge.sourceFloor) ?? false);
        if (events.has(id) ? depth === 0 || semanticKinds.has(edge.kind) : edge.kind === 'STATE' || isAlignedEntityEpistemic) {
          candidates.set(edge.id, edge);
        }
      }
    }
    const ordered = [...candidates.values()].sort((a, b) =>
      priority(a) - priority(b) || edgeRank(b) - edgeRank(a)
      || b.weight - a.weight || b.sourceFloor - a.sourceFloor || a.id.localeCompare(b.id),
    );
    const nextFrontier = new Set<string>();
    for (const edge of ordered) {
      if (chosenEdges.length >= maxEdges) break;
      if (!protectedIds.has(edge.id) && (edge.kind === 'STATE' || !semanticKinds.has(edge.kind))
        && (mmrExcluded.has(edge.fromId) || mmrExcluded.has(edge.toId))) continue;
      addEdge(edge);
      if (!chosenEdgeIds.has(edge.id)) continue;
      for (const id of [edge.fromId, edge.toId]) {
        if (entities.has(id)) chosenEntityIds.add(id);
        const event = events.get(id);
        if (event && !eventIds.has(id)) {
          rankedEvents.push(event); eventIds.add(id);
          recordEventFloors(event);
          for (const entityId of [...event.actorIds, ...event.targetIds]) {
            chosenEntityIds.add(entityId);
            if (!visited.has(entityId)) nextFrontier.add(entityId);
          }
        }
        if (!visited.has(id)) nextFrontier.add(id);
      }
    }
    frontier = nextFrontier;
  }
  const selectedEvents = [...decisionEventSet].map(id => events.get(id)!);
  const selectedFloors = new Set(selectedEvents.map(e => e.floorId));
  const selectedEntities = new Set(selectedEvents.flatMap(e => [...e.actorIds, ...e.targetIds]));
  const alignedSpan = (s: { floorId: number; entityIds: string[]; eventIds: string[] }) =>
    s.eventIds.length > 0
      ? s.eventIds.some(id => decisionEventSet.has(id))
      : (selectedFloors.has(s.floorId) || s.entityIds.some(id => selectedEntities.has(id)));
  const rankedSpans = [...spans.values()].filter(s => {
    if (evidence?.conflicts.has(s.id)) return false;
    if (!farFloors.has(s.floorId)) return (ppr.get(s.id) ?? 0) > 0 && passesRerank(s.id, s.floorId);
    if (skipFar) return false;
    if (hasSelection) return decisionEventSet.size > 0 && alignedSpan(s);
    return hasSpanSupport(resolvedPrepared, s.id) && passesRerank(s.id, s.floorId);
  }).sort((a, b) => {
    if (fusionResult && !request.rerankScores) {
      const directDiff = (spanDirectScores?.get(b.id) ?? 0) - (spanDirectScores?.get(a.id) ?? 0);
      if (Math.abs(directDiff) > 1e-6) return directDiff;
    }
    const rankDiff = rank(b.id, b.floorId) - rank(a.id, a.floorId);
    if (Math.abs(rankDiff) > 1e-12) return rankDiff;
    return (spanDirectScores?.get(b.id) ?? 0) - (spanDirectScores?.get(a.id) ?? 0);
  });
  const quotes = [...new Map([
    ...[...rankedEvents, ...bridgeEvents].flatMap(e => e.verbatimQuotes.map(text => ({ floorId: e.floorId, text }))),
    ...rankedSpans.map(s => ({ floorId: s.floorId, speaker: s.speaker, text: s.text, spanId: s.id })),
  ].map(q => [`${q.floorId}:${q.text}`, q])).values()];
  const rankedChapters = skipFar
    ? []
    : hasSelection
      ? [...decisionChapterSet].slice(0, 3).map(id => chapters.find(c => c.id === id)!)
      : fusionResult
        ? chapters
            .filter(chapter =>
              farFloors.has(chapter.floorEnd)
              && ((chapterDirectScores?.get(chapter.id) ?? 0) > 0
                || (intent?.primary === 'overview' && (ppr.get(chapter.id) ?? 0) > 0)),
            )
            .sort((a, b) =>
              (chapterDirectScores?.get(b.id) ?? 0) - (chapterDirectScores?.get(a.id) ?? 0)
              || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0),
            )
            .slice(0, 3)
        : chapters.filter(chapter => farFloors.has(chapter.floorEnd) && (ppr.get(chapter.id) ?? 0) > 0).sort((a, b) => (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0)).slice(0, 3);
  const injection = {
    chapters: rankedChapters, entities: [...entities.values()].filter(e => chosenEntityIds.has(e.id)), bridgeEvents,
    recalledEvents: rankedEvents, edges: chosenEdges, spans: rankedSpans, verbatimQuotes: quotes, protectedEvents, protectedEdges, asOfFloor, timeline: graph.timeline,
  };
  const perspective = resolvedPrepared.effectivePerspective;
  // Without an explicit perspective, no highlights are serialized.
  const view = perspective
    ? filterByPerspective(authorityGraph, perspective, injection) : injection;
  if ('excludedItems' in view) excludedItems.push(...view.excludedItems);
  const candidateScores = new Map<string, number>();
  let hierarchyPlan: ReturnType<typeof coordinateHierarchy> | undefined;
  const wireEvents = [...view.bridgeEvents!, ...view.recalledEvents!];
  const eventPeak = Math.max(Number.EPSILON, ...view.recalledEvents!.map(event => rank(event.id, event.floorId)));
  const chapterPeak = Math.max(Number.EPSILON, ...(view.chapters ?? []).map(chapter =>
    chapterDirectScores?.get(chapter.id) ?? ppr.get(chapter.id) ?? 0));
  const spanPeak = Math.max(Number.EPSILON, ...(view.spans ?? []).map(span => spanDirectScores?.get(span.id) ?? ppr.get(span.id) ?? 0));
  for (const score of seedScores) if (bridgeIds.has(score.nodeId)) candidateScores.set(score.nodeId, score.fusedSeedScore);
  for (const event of view.recalledEvents!) candidateScores.set(event.id, Math.max(
    decisionEventSet.has(event.id) ? 1 + 1 / decisionRanks.get(event.id)! : 0,
    rank(event.id, event.floorId) / eventPeak,
  ));
  for (const chapter of view.chapters ?? []) candidateScores.set(chapter.id, Math.max(
    decisionChapterSet.has(chapter.id) ? 1 + 1 / decisionRanks.get(chapter.id)! : 0,
    (chapterDirectScores?.get(chapter.id) ?? ppr.get(chapter.id) ?? 0) / chapterPeak,
  ));
  // Dependency support belongs to the bounded edges, not to independent event roots.
  let dependencyScores = new Map(candidateScores);
  for (let depth = 0; depth < 2; depth++) {
    const supported = new Map(dependencyScores);
    for (const edge of view.edges ?? []) {
      const relevance = Math.max(dependencyScores.get(edge.fromId) ?? 0, dependencyScores.get(edge.toId) ?? 0) * 0.5;
      for (const id of [edge.fromId, edge.toId]) if (events.has(id)) supported.set(id, Math.max(supported.get(id) ?? 0, relevance));
    }
    dependencyScores = supported;
  }
  for (const edge of view.edges ?? []) candidateScores.set(edge.id, Math.max(
    dependencyScores.get(edge.fromId) ?? 0, dependencyScores.get(edge.toId) ?? 0,
    protectedIds.has(edge.id) ? 1 : 0,
  ) * (!protectedIds.has(edge.id) && isRoutineKnows(edge) ? 0.25 : 0.7));
  for (const event of wireEvents) for (const text of event.verbatimQuotes) candidateScores.set(
    `quote:${event.floorId}:${text}`, (candidateScores.get(event.id) ?? 0) * 0.6,
  );
  for (const span of view.spans ?? []) {
    const id = `quote:${span.floorId}:${span.text}`;
    candidateScores.set(id, Math.max(candidateScores.get(id) ?? 0,
      span.eventIds.some(id => decisionEventSet.has(id)) ? 1 : 0,
      (spanDirectScores?.get(span.id) ?? ppr.get(span.id) ?? 0) / spanPeak));
  }
  const wireProtectedEvents = new Set([...protectedEvents, ...decisionEventSet]);
  // Respect already mandatory knowledge/state dependencies, but an ordinary
  // participant loop at the head of MMR must not take the core query slot.
  const coreEvent = view.recalledEvents?.find(event => {
    const relevance = candidateScores.get(event.id) ?? 0;
    if (!small && evidence && (evidence.content.get(event.id) ?? 0) < STRONG_CONTENT_EVIDENCE
      && ![...event.actorIds, ...event.targetIds].some(id => intent.explicitEntityIds.includes(id) || request.plannerEntityIds?.includes(id))) return false;
    return relevance >= 1 || (relevance > 0 && !authoritativeOpenLoopIds.has(event.id));
  });
  if (coreEvent && !skipFar && intent?.primary !== 'overview') wireProtectedEvents.add(coreEvent.id);
  const wireProtectedEdges = new Set([...protectedEdges.map(edge => edge.id),
    ...(view.edges ?? []).filter(edge => ['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS'].includes(edge.kind)
      && (wireProtectedEvents.has(edge.fromId) || wireProtectedEvents.has(edge.toId))).map(edge => edge.id)]);
  if (request.nextOptions?.useHierarchy !== false && intent) {
    const directEventIds = new Set(seedScores.filter(score => score.nodeType === 'event'
      && (score.lexicalScore >= 0.75 || score.vectorScore >= 0.85)).map(score => score.nodeId));
    const epistemicEventIds = new Set((view.edges ?? []).filter(isHighSignalEpistemic)
      .flatMap(edge => [edge.fromId, edge.toId]));
    hierarchyPlan = coordinateHierarchy({ intent, events: wireEvents, chapters: view.chapters ?? [],
      spans: view.spans, timeline: view.timeline, candidateScores,
      protectedEventIds: wireProtectedEvents, directEventIds, epistemicEventIds });
  }
  const wireSentFloors = asOfFloor === undefined
    ? request.truncationPlan.sentFloorIds
    : request.truncationPlan.sentFloorIds.filter(floorId => floorId <= asOfFloor);
  const encodeStart = performance.now();
  const wire = encodeWire({ timeline: view.timeline, chapters: view.chapters, sentFloorIds: wireSentFloors, truncatedFloorIds: [...allowed], entities: view.entities!, bridgeEvents: view.bridgeEvents!, recalledEvents: view.recalledEvents!, edges: view.edges!, verbatimQuotes: view.verbatimQuotes!, budget: request.budget,
    budgetMode: request.nextOptions?.budgetMode ?? 'marginal',
    epistemicGapTargetIds: gapTargetIds,
    candidateScores, protectedEventIds: wireProtectedEvents, protectedEdgeIds: wireProtectedEdges,
    intent, hierarchyPlan,
    ...(perspective ? { perspective, epistemicHighlights: 'epistemicHighlights' in view ? view.epistemicHighlights : undefined } : {}) });
  const encodeMs = Math.max(0, Number((performance.now() - encodeStart).toFixed(2)));
  logger.log('info', 'recall', '混合召回与 Wire 编码完成', { sent: request.truncationPlan.sentFloorIds, truncated: [...allowed], bridge: bridgeFloors, far: [...allowed].filter(id => !bridgeFloors.includes(id)), embeddingUsed: seedScores.some(s => s.vectorScore > 0), bm25Seeds: seedScores.filter(s => s.lexicalScore > 0).length, pprSeeds: seeds.size, activatedEvents: wire.includedBridgeEventIds.length + wire.includedRecalledEventIds.length, tokens: wire.tokenUsage });
  const activatedEdges = new Set(wire.includedEdgeIds);
  const recalledIds = new Set(wire.includedRecalledEventIds);
  const includedEventIds = new Set([...wire.includedBridgeEventIds, ...rankedEvents.filter(event => recalledIds.has(event.id)).map(event => event.id)]);
  const human = [...includedEventIds].map(id => { const event = events.get(id)!; const clock = view.timeline?.active ? view.timeline.floorClocks.get(event.floorId) : undefined; const time = clock?.spanLabel ?? clock?.label; return `第 ${event.floorId} 楼${time ? `（${time}）` : ''} · ${event.modality}：${event.atom}${event.causalNotes ? `（${event.causalNotes}）` : ''}`; });
  for (const edge of chosenEdges.filter(e => activatedEdges.has(e.id))) human.push(`${entities.get(edge.fromId)?.name ?? edge.fromId} → ${edge.kind} → ${entities.get(edge.toId)?.name ?? edge.toId}：${edge.label}${edge.invalidAtFloor === undefined ? '' : `（第 ${edge.invalidAtFloor} 楼起失效）`}`);
  const recallElapsedMs = performance.now() - recallStart;
  const diagnostics: RecallDiagnostics = {
    indexCacheHit,
    prepareMs,
    encodeMs,
    totalMs: Math.max(0, Number((preparedSupplied ? prepareMs + recallElapsedMs : recallElapsedMs).toFixed(2))),
  };
  return { id: `recall_${Date.now()}_${hashJson([graph.chatId, request.queryText])}`, timestamp: Date.now(), chatId: graph.chatId, queryText: request.queryText, ...metadata, diagnostics,
    ...(wire.budgetDiagnostics ? { budgetDiagnostics: wire.budgetDiagnostics } : {}),
    excludedItems: [...new Map(excludedItems.map(item => [`${item.nodeType}:${item.id}`, item])).values()].slice(0, 30),
    usedEmbedding: resolvedPrepared.usedEmbedding, truncationPlan: { ...request.truncationPlan, bridgeFloorIds: bridgeFloors, farTruncatedFloorIds: [...allowed].filter(id => !bridgeFloors.includes(id)).sort((a, b) => a - b) }, totalCandidateCount: documents.length, seedScores: seedScores.sort((a, b) => (a.decisionRank ?? Infinity) - (b.decisionRank ?? Infinity)).slice(0, 60), activatedChapterIds: wire.includedChapterIds ?? [], activatedEntityIds: wire.includedEntityIds, activatedEventIds: [...includedEventIds], activatedEdgeIds: wire.includedEdgeIds, activatedSpanIds: wire.includedSpanIds ?? [], bridgeEventIds: wire.includedBridgeEventIds, highlightedPaths: chosenEdges.filter(e => activatedEdges.has(e.id)).map(e => ({ edgeId: e.id, fromId: e.fromId, toId: e.toId, kind: e.kind, label: e.label, score: Math.max(ppr.get(e.fromId) ?? 0, ppr.get(e.toId) ?? 0) })), wireText: wire.wireText, humanReadableSummary: human.join('\n'), tokenUsage: wire.tokenUsage };
}

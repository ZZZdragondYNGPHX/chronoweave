import { HOT_BRIDGE_FLOORS } from './memoryProfile';
import { maxBy } from './maxBy';
import { actorMemoryFuzzinessIndex, computeRecencySalienceFactor } from './forgetting';
import { isPendingLoop, pendingLoopSnapshot } from '../types/graph';
import { chapterInFarRange } from './chapterCompactor';
import { compatibleEmbedding } from './llmClient';
import type { EvidenceSpan, GraphEdge, ProjectedGraph, VectorMetadata } from '../types/graph';
import type { RecallDiagnostics, RecallExcludedItem, RecallRequest, RecallSeedScore, RecallSnapshot, WireEncodeInput } from '../types/recall';
import { classifyRecallIntent, compactRecallQueries, retrievalText, shortReplyContext, type ClassifyRecallIntentInput, type LocalRecallIntent } from './queryPlanner';
import {
  allocateGatedSeeds,
  CHANNEL_MIN_SIGNIFICANCE,
  collectDirectChannelScores,
  computeDynamicLexicalThresholds,
  computeNodeVectorScores,
  fuseEventCandidates,
  hasSubstantiveText,
  isSubstantiveSpanMatch,
  scoreEventEvidence,
  selectEffectiveQueries,
  STRONG_CONTENT_EVIDENCE,
  type GatedSeedCandidate,
} from './rankFusion';
import { BM25FIndex } from './bm25f';
import { ENTITY_TOKEN_PREFIX, tokenizeText } from './tokenizer';
import { buildAuthorizedPassages, hydrateNeighborSpans, type RecallPassage } from './passageBuilder';
import { getOrBuildRetrievalIndexWithStatus, HUB_MIN_FLOORS, searchQueries } from './retrievalIndex';
import { DEFAULT_PPR_DAMPING, directedPersonalizedPageRank } from './ppr';
import { buildRelationGraph } from './relationGraph';
import { selectDiverseEventsMMR } from './mmr';
import { encodeWire, estimateTokens } from './wireEncoder';
import { hashJson } from './hash';
import { devLogger, type DevLogger } from './devLogger';
import { buildStateSlotIndex, getOriginalSpans, sliceProjectedGraphAsOfFloor } from './temporal';
import { canUseActorChapterVector, canUseActorEventVector, classifyKnowsEdge, collectEpistemicGapTargetIds, EPISTEMIC_GAP_KINDS, exclusionDigest, filterByPerspective, isRoutineKnowsSignal } from './epistemic';
import { buildProspectiveIndex, scoreProspectiveTriggers } from './prospective';
import { coordinateHierarchy } from './hierarchy';
import { getProjectionSource } from './ledger';

const PPR_SPAN_LIMIT = 256;

type ContextualRecallRequest = RecallRequest & Pick<ClassifyRecallIntentInput, 'latestAssistantText' | 'hasAwaitingCovenant'>;

function recallAudienceKey(options: RecallRequest['nextOptions']) {
  if (options?.perspective?.mode !== 'character') return 'omniscient';
  return JSON.stringify([options.perspectiveScope ?? 'intersection', [...new Set(options.perspective.entityIds)].sort(), exclusionDigest(options)]);
}

function perspectiveOptions({ perspectiveScope: combine, excludedClaims, excludedSpans }: NonNullable<RecallRequest['nextOptions']> = {}) {
  return { combine, excludedClaims, excludedSpans };
}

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
  const cacheKeyGraph = request.nextOptions?.cacheKeyGraph ?? authorityGraph;
  const effectivePerspective = request.nextOptions?.perspective;
  const perspectiveScope = request.nextOptions?.perspectiveScope ?? 'intersection';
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
  const lastAllowed = maxBy(allowed, id => id, -1);
  const currentFloor = asOfFloor ?? maxBy(sent, id => id, lastAllowed);
  const farFloors = new Set(request.truncationPlan.farTruncatedFloorIds.filter(id => allowed.has(id) && !request.truncationPlan.bridgeFloorIds.includes(id)));
  let events = new Map([...graph.events].filter(([, e]) => allowed.has(e.floorId)).map(([id, e]) => {
    if (e.openLoop?.resolvedAtFloor !== undefined && sent.has(e.openLoop.resolvedAtFloor)) {
      return [id, { ...e, openLoop: pendingLoopSnapshot(e.openLoop) }];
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
      return interval?.invalidAtFloor !== undefined && !sent.has(interval.invalidAtFloor) && interval.invalidAtFloor !== edge.invalidAtFloor
        ? { ...edge, invalidAtFloor: interval.invalidAtFloor } : edge;
    });
  }
  for (const edge of validEdges) for (const id of [edge.fromId, edge.toId]) if (graph.entities.has(id) && graph.entities.get(id)!.firstFloor <= edge.sourceFloor) entityIds.add(id);
  const hiddenFloors = new Set(request.truncationPlan.hiddenFloorIds);
  let chapters = (request.chapters ?? []).filter(chapter => {
    if (chapter.chatId !== graph.chatId || chapter.status !== 'ok') return false;
    if (asOfFloor !== undefined && chapter.floorEnd > asOfFloor) return false;
    if (fromFloor !== undefined && chapter.floorStart < fromFloor) return false;
    return chapterInFarRange(chapter, farFloors, hiddenFloors, request.truncationPlan.alwaysKeptFloor0);
  });
  if (effectivePerspective?.mode !== 'character') {
    for (const chapter of chapters) for (const id of chapter.keyEntityIds) entityIds.add(id);
  }
  let entities = new Map([...graph.entities].filter(([id, entity]) => entityIds.has(id) && entity.firstFloor <= lastAllowed));
  const exists = (id: string) => entities.has(id) || events.has(id);
  // Keep full epistemic evidence up to asOfFloor (including sent-floor edges) for access control,
  // while floor cropping (`allowed`) only determines which records may be recalled/emitted.
  const perspectiveGraph: ProjectedGraph = authorityGraph;
  let authorizedLoops: ReturnType<typeof filterByPerspective>['authorizedLoops'];
  let owners: Pick<ReturnType<typeof filterByPerspective>, 'eventKnownBy' | 'spanKnownBy' | 'entityKnownBy' | 'edgeKnownBy' | 'chapterKnownBy'> = {};
  // Omniscient preparation is an identity view; its highlights are only used at injection.
  if (effectivePerspective?.mode === 'character') {
    const view = filterByPerspective(perspectiveGraph, effectivePerspective, {
      events: [...events.values()], edges: validEdges, spans: [...spans.values()], chapters, entities: [...entities.values()], asOfFloor, timeline: graph.timeline,
    }, perspectiveOptions(request.nextOptions));
    excludedItems.push(...view.excludedItems);
    const { eventKnownBy, spanKnownBy, entityKnownBy, edgeKnownBy, chapterKnownBy } = view;
    owners = { eventKnownBy, spanKnownBy, entityKnownBy, edgeKnownBy, chapterKnownBy };
    authorizedLoops = view.authorizedLoops;
    events = new Map(view.events!.map(event => [event.id, event]));
    spans = new Map(view.spans!.map(span => [span.id, span]));
    entities = new Map(view.entities!.map(entity => [entity.id, entity]));
    chapters = view.chapters!;
    validEdges = view.edges!;
    graph = { ...graph, timeline: view.timeline };
  }
  const filtered: ProjectedGraph = { ...graph, entities, events, spans, edges: new Map(validEdges.filter(e => exists(e.fromId) && exists(e.toId)).map(e => [e.id, e])) };
  const restricted = effectivePerspective?.mode === 'character';
  // Keep lexical documents for every authorized node. Only vectors of the
  // authorized evidence itself are eligible for restricted scoring and MMR.
  function nodeVector(node: { id: string; embedding?: number[]; embeddingMetadata?: VectorMetadata }) {
    if (!compatibleEmbedding(node.embeddingMetadata, request.embeddingFingerprint)) return;
    return node.embedding ?? (graph.invalidatedEmbeddingIds?.has(node.id) ? undefined : request.nodeEmbeddings?.get(node.id));
  }
  const eventVectors = new Map<string, ArrayLike<number>>();
  for (const event of events.values()) {
    if (restricted && !canUseActorEventVector(graph.events.get(event.id) ?? event)) continue;
    const vector = nodeVector(event);
    if (vector) eventVectors.set(event.id, vector);
  }
  const documents = [
    ...chapters.map(chapter => ({ id: chapter.id, type: 'chapter' as const, embedding: !restricted
      || canUseActorChapterVector(chapter)
      ? nodeVector(chapter) : undefined })),
    ...[...entities.values()].map(e => ({ id: e.id, type: 'entity' as const, embedding: restricted ? undefined : nodeVector(e) })),
    ...[...events.keys()].map(id => ({ id, type: 'event' as const, embedding: eventVectors.get(id) })),
    ...[...spans.values()].map(s => {
      const scope = s.embeddingMetadata?.disclosureScope;
      return { id: s.id, type: 'span' as const, embedding: restricted && scope && scope !== 'span' && scope !== 'public'
        ? undefined : nodeVector(s) };
    }),
  ];
  const queryEmbeddings = request.queryEmbeddings?.length ? request.queryEmbeddings : request.queryEmbedding ? [request.queryEmbedding] : [];
  const authoritativeOpenLoopIds = new Set<string>();
  // Wire replays historical state. Search and trigger scoring use current status
  // without importing unfiltered atoms, names or cues from the authority graph.
  const searchEvents = new Map(events);
  for (const [id, event] of events) {
    if (!event.openLoop) continue;
    if (restricted) {
      // Wire 可回放送达楼之前的状态，排序只依据受众此刻获准的结案。
      const loop = authorizedLoops?.get(id);
      if (isPendingLoop(loop)) authoritativeOpenLoopIds.add(id);
      searchEvents.set(id, { ...event, openLoop: loop });
      continue;
    }
    const authEvent = authorityGraph.events.get(id) ?? graph.events.get(id) ?? event;
    const commitment = authorityGraph.world?.commitments.get(id);
    if (isPendingLoop(authEvent.openLoop, commitment)) authoritativeOpenLoopIds.add(id);
    else if (isPendingLoop(event.openLoop)) {
      searchEvents.set(id, { ...event, openLoop: authEvent.openLoop && { ...event.openLoop,
        status: authEvent.openLoop.status, commitmentStatus: commitment?.status ?? authEvent.openLoop.commitmentStatus } });
    }
  }
  const anchors = new Map<string, number>();
  for (const { entityId, weight } of request.activeEntityAnchors ?? []) if (entities.has(entityId) && Number.isFinite(weight) && weight > 0) anchors.set(entityId, Math.max(anchors.get(entityId) ?? 0, weight));
  for (const id of request.plannerEntityIds ?? []) if (entities.has(id)) anchors.set(id, Math.max(anchors.get(id) ?? 0, 1));
  for (const id of request.plannerLoopIds ?? []) {
    const loopOpen = authoritativeOpenLoopIds.has(id);
    if (loopOpen) anchors.set(id, 1);
  }

  let evidence: ReturnType<typeof scoreEventEvidence> | undefined;

  const nextOpts = request.nextOptions;
  const useEntityChannel = nextOpts?.useEntityChannel ?? true;
  const fusionMode = nextOpts?.fusionMode ?? 'intent_rrf';
  const audienceKey = recallAudienceKey(nextOpts);
  const indexLookup = getOrBuildRetrievalIndexWithStatus(graph, {
    cacheKeyGraph,
    snapshotRevision: nextOpts?.snapshotRevision,
    audienceKey,
    policyRevision: nextOpts?.policyRevision,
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
  const indexCacheHit = indexLookup.cacheHit;
  // The initial pass can predate the assistant context or the covenant projection.
  const supplied = nextOpts?.intent;
  const local = supplied && supplied.primary !== 'low_info' ? supplied : classifyRecallIntent({
    ...context,
    graph: restricted ? filtered : authorityGraph,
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
  const { queries, loopQueries, decaySecondary } = selection;
  const nodeVectors = computeNodeVectorScores(documents, queryEmbeddings, selection);
  const sceneIds = new Set((request.activeEntityAnchors ?? [])
    .filter(a => a.weight >= 0.5 && authorityGraph.entities.has(a.entityId)).map(a => a.entityId));
  if (!request.activeEntityAnchors?.length) {
    for (const id of resolvedIntent.activeEntityIds) if (!resolvedIntent.explicitEntityIds.includes(id)) sceneIds.add(id);
  }
  // A newly arrived participant may have no document in the cropped index.
  // Only supplement a scene that lacks any distinctive in-scope anchors.
  if (effectivePerspective?.mode !== 'character' && sent.size && [...sceneIds].every(id => retrievalIndex.entityStats.get(id)?.isHub)) {
    const latest = maxBy(sent, id => id);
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
    ? scoreProspectiveTriggers(buildProspectiveIndex({ ...filtered, events: searchEvents, world: restricted ? undefined : filtered.world }), {
      queryText: loopQueries[0] ?? '', recentTexts: loopQueries.slice(1), decaySecondary, retrievalIndex,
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
    // Only bound the diffusion graph. Passage search and hot bridge use all authorized spans.
    let includeSpans: true | Set<string> = true;
    if (spans.size > PPR_SPAN_LIMIT) {
      const active = [...spans.values()].filter(s => !farFloors.has(s.floorId)
        || spanDirectScores.has(s.id) || strongIndependentSpans.has(s.id) || restart.has(s.id));
      if (active.length > PPR_SPAN_LIMIT) {
        const score = (id: string) => Math.max(spanDirectScores.get(id) ?? 0, restart.get(id) ?? 0);
        active.sort((a, b) => Number(restart.has(b.id)) - Number(restart.has(a.id))
          || score(b.id) - score(a.id) || b.floorId - a.floorId || a.id.localeCompare(b.id));
      }
      includeSpans = new Set(active.slice(0, PPR_SPAN_LIMIT).map(s => s.id));
    }
    return directedPersonalizedPageRank(buildRelationGraph(filtered, resolvedIntent, chapters, {
      queryText: request.queryText, includeSpans,
    }), restart, { damping });
  };

  const epic = request.memoryProfile === 'epic' && resolvedIntent.primary !== 'continue' && resolvedIntent.primary !== 'low_info';
  const multiTimepoint = epic && explicit.size > 0
    && resolvedIntent.kinds.some(kind => kind === 'history' || kind === 'state' || kind === 'epistemic');
  const direct = collectDirectChannelScores({
    multiTimepoint,
    turningPointFloors: multiTimepoint ? new Set([...filtered.edges.values()]
      .filter(edge => ['STATE', 'CONTRADICTS', 'FULFILLS', 'CAUSES'].includes(edge.kind))
      .map(edge => edge.sourceFloor)) : undefined,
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
  const spanDirectScores = direct.spanDirectScores;
  const chapterDirectScores = direct.chapterDirectScores;
  const drillDown = epic && !small && !resolvedIntent.kinds.includes('overview') && chapterDirectScores.size > 0;
  if (nextOpts?.enableEmptyGating !== false || drillDown || multiTimepoint) {
    evidence = scoreEventEvidence({
      multiTimepoint, chapters, drillDown,
      index: retrievalIndex, selection, queryText: request.queryText, intent: resolvedIntent, direct, events, spans, entities: restricted ? entities : authorityGraph.entities,
      sceneIds, farFloors, plannerEntityIds: request.plannerEntityIds, plannerLoopIds: request.plannerLoopIds,
      prospective: prospectiveScores,
    });
    for (const id of evidence.conflicts) {
      spanDirectScores.delete(id);
      chapterDirectScores.delete(id);
    }
  }

  // 先断开冲突与回执造成的缺口，再用同一组授权段落做检索、重排和邻域展开。
  const delivered = new Set(request.deliveredSpanIds);
  const farSpans: EvidenceSpan[] = [];
  // 仅用原句索引确认贡献，段落语境头与邻句的词频不能替代原句命中。
  const queryTokens = new Set(queries.flatMap(query =>
    tokenizeText(query, retrievalIndex.entityTrie, { emitIdentifierParts: false }).tokens)
    .filter(token => token.startsWith(ENTITY_TOKEN_PREFIX) || hasSubstantiveText(token)));
  const substantiveQuery = queryTokens.size > 0 || queries.some(hasSubstantiveText);
  const lexicalHits = new Set<string>();
  for (const token of queryTokens) for (const { docId } of retrievalIndex.bm25f.getPostings(token)) {
    if (spans.has(docId)) lexicalHits.add(docId);
  }
  const directAnchorSpans = new Set<string>();
  const strongIndependentSpans = new Set<string>();
  for (const span of spans.values()) {
    const { id, eventIds } = span;
    if (!farFloors.has(span.floorId)) continue;
    if (delivered.has(id) || spanConflicts(span, evidence?.conflicts)) {
      spanDirectScores.delete(id);
      continue;
    }
    farSpans.push(span);
    const content = evidence?.content.get(id) ?? 0;
    const lexical = direct.bm25RawByDoc.get(id) ?? 0;
    const vector = nodeVectors.scores.get(id) ?? 0;
    // 单字人名在连续正文中可能被分词器降权，需同时核对原句的实体关联与字面署名。
    if (span.entityIds.some(entityId => {
      const name = entities.get(entityId)?.name;
      return name && queryTokens.has(ENTITY_TOKEN_PREFIX + entityId) && span.text.includes(name);
    })) lexicalHits.add(id);
    if (!substantiveQuery || !isSubstantiveSpanMatch(span, retrievalIndex.entityTrie)
      || !(lexicalHits.has(id) || content >= 0.5 || vector >= CHANNEL_MIN_SIGNIFICANCE.vector)) {
      spanDirectScores.delete(id);
      continue;
    }
    directAnchorSpans.add(id);
    if (content >= 0.5 || vector >= 0.85
      || (!evidence && lexical >= direct.dynamicThresholds.bm25f * 1.15)) {
      strongIndependentSpans.add(id);
      if (!spanDirectScores.has(id)) spanDirectScores.set(id, lexical || content);
    } else if (evidence && (eventIds.length ? !eventIds.some(eventId => evidence!.scores.has(eventId)) : !small)) {
      spanDirectScores.delete(id);
    }
  }
  const originalSpans = getOriginalSpans(perspectiveGraph) ?? getOriginalSpans(authorityGraph);
  const passages = buildAuthorizedPassages({ spans: farSpans, events, entities, world: perspectiveGraph.world, originalSpans, ...owners });
  const passageBySpan = new Map<string, RecallPassage>();
  const contextualAnchors = new Set<string>();
  const passageDocs = passages.filter(p => p.spanIds.length > 1 || p.contextHeader)
    .map(p => ({ id: p.id, fields: { verbatim: p.text, cues: p.contextHeader } }));
  const passageIndex = new BM25FIndex(passageDocs, nextOpts?.bm25f, retrievalIndex.entityTrie,
    nextOpts?.useUniformWeights, retrievalIndex.entityTrieFingerprint);
  const passageScores = searchQueries(queries, decaySecondary, query => passageIndex.search(query));
  // 独立段落语料的 IDF 量级可能远低于全图（例如全图只有一个可展开段落）。
  const passageThreshold = computeDynamicLexicalThresholds(passageDocs.length, queries[0] ?? '').bm25f * 1.15;
  for (const passage of passages) {
    const score = passageScores.get(passage.id) ?? 0;
    for (const id of passage.spanIds) {
      passageBySpan.set(id, passage);
      const span = spans.get(id)!;
      const content = evidence?.content.get(id) ?? 0;
      if (!queryTokens.size || score < passageThreshold || !directAnchorSpans.has(id)
        || (span.eventIds.length > 0 ? content < 0.5 : !lexicalHits.has(id) && content < 0.5)) continue;
      if (!strongIndependentSpans.has(id)) contextualAnchors.add(id);
      strongIndependentSpans.add(id);
      spanDirectScores.set(id, Math.max(spanDirectScores.get(id) ?? 0, score));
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
  const seedScores: RecallSeedScore[] = documents.map(document => {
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

    const hasVector = nodeVectors.hasVector.has(document.id);
    const vectorScore = hasVector ? (nodeVectors.scores.get(document.id) ?? 0) : 0;
    const fusedSeedScore = hasVector ? 0.35 * lexicalScore + 0.65 * vectorScore : lexicalScore;

    const neighbor = document.type === 'span' && passageBySpan.has(document.id) && !directAnchorSpans.has(document.id);
    if (!neighbor && (!evidence || (document.type === 'event' ? evidence.scores.has(document.id) : !evidence.conflicts.has(document.id)))) gatedCandidates.push({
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
  const hasDirectLoop = [...direct.directOpenLoopIds].some(id =>
    farFloors.has(events.get(id)!.floorId) && (!evidence || evidence.scores.has(id)));
  const suppressAnchorsForLowInfo = (nextOpts?.enableEmptyGating ?? true)
    && resolvedIntent.primary === 'low_info'
    && resolvedIntent.confidence >= 0.8
    && resolvedIntent.explicitEntityIds.length === 0
    && !hasPlannerAnchor && !hasDirectLoop;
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
  const seeds = seedAlloc.seeds;
  const ppr = runPpr(seeds);

  const eventPprScores = new Map<string, number>();
  for (const score of seedScores) {
    score.pprScore = ppr.get(score.nodeId) ?? 0;
    if (score.nodeType === 'event' && score.pprScore > 0) {
      eventPprScores.set(score.nodeId, score.pprScore);
    }
  }

  const hasStructuralEvidence = explicit.size > 0 && evidence?.scores.size === 0
    && validEdges.some(edge => filtered.edges.has(edge.id) && isCurrentEdge(edge) && targetsExplicit(edge));
  const fusionResult = fuseEventCandidates({
    intent: resolvedIntent,
    evidence: evidence?.scores,
    chapterDrillEvents: evidence?.chapterDrillScores,
    events,
    channels: {
      bm25f: direct.bm25fEvents,
      entity: direct.entityEvents,
      concept: direct.conceptEvents,
      openLoop: direct.openLoopEvents,
      vector: direct.vectorEvents,
      ppr: eventPprScores,
    },
    channelAvailability: {
      entityEnabled: direct.entityChannelEnabled,
      hasVectorQuery: direct.hasVectorQuery,
      hasMatchingEventEmbeddings: direct.hasMatchingEventEmbeddings,
    },
    hasPlannerAnchor: hasPlannerAnchor || (resolvedIntent.primary === 'low_info'
      && resolvedIntent.confidence < 0.8 && anchors.size > 0),
    hasSignificantChapter: direct.chapterDirectScores.size > 0,
    hasDirectOpenLoop: hasDirectLoop,
    hasStructuralEvidence,
    hasSignificantSpan: strongIndependentSpans.size > 0 || [...direct.spanDirectScores.keys()].some(id => farFloors.has(spans.get(id)!.floorId)),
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
    .sort((a, b) => (fusionResult.candidateMap.get(b)?.fusionScore ?? 0) - (fusionResult.candidateMap.get(a)?.fusionScore ?? 0)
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
  const prepareMs = Math.max(0, Number((performance.now() - prepareStart).toFixed(2)));
  return { chapters, events, spans, entities, filtered, edgesByNode, documents, queryEmbeddings, eventVectors, seedScores, seeds, ppr, bridgeFloors, bridgeEvents, bridgeIds, activeEntities, protectedEvents, protectedEdges, intent: resolvedIntent, fusionResult, spanDirectScores, chapterDirectScores, evidence, small,
    passages, passageBySpan, strongIndependentSpans, directAnchorSpans, contextualAnchors,
    rerankMembers: undefined as ReadonlyMap<string, readonly string[]> | undefined,
    temporalGraph: graph, perspectiveGraph, effectivePerspective, perspectiveScope, audienceKey, memoryProfile: request.memoryProfile,
    temporalKey: JSON.stringify([request.nextOptions?.useTemporal !== false, request.nextOptions?.asOfFloor ?? null]), ...owners,
    hasDirectLoop, authoritativeOpenLoopIds, excludedItems, asOfFloor, indexCacheHit, prepareMs, queries,
    usedEmbedding: nodeVectors.hasVector.size > 0 };
}

export type PreparedRecallCandidates = ReturnType<typeof prepareRecallCandidates>;

/** 重排、裁判与最终编码只复用同一受众和同一轮证据限制下的候选池。 */
export function resolveRecallCandidates(graph: ProjectedGraph, request: ContextualRecallRequest, prepared?: PreparedRecallCandidates) {
  const temporalKey = JSON.stringify([request.nextOptions?.useTemporal !== false, request.nextOptions?.asOfFloor ?? null]);
  return prepared && prepared.memoryProfile === request.memoryProfile
    && prepared.temporalKey === temporalKey
    && prepared.audienceKey === recallAudienceKey(request.nextOptions)
    ? prepared : prepareRecallCandidates(graph, request);
}

export function quietEconomyTurn(request: RecallRequest, pool: PreparedRecallCandidates) {
  const { intent } = pool;
  if (request.memoryProfile !== 'economy' || (intent.primary !== 'continue' && intent.primary !== 'low_info')
    || intent.explicitEntityIds.length || intent.needsVerbatim || pool.hasDirectLoop) return false;
  const activeScene = new Set([...(request.activeEntityAnchors ?? []).map(a => a.entityId), ...intent.activeEntityIds]);
  return !request.plannerEntityIds?.some(id => !activeScene.has(id))
    && !request.plannerLoopIds?.some(id => pool.authoritativeOpenLoopIds.has(id));
}

/** The Decision model can inspect a wider pool on sparse graphs. On mature
 * graphs, both remote stages share the same absolute admission boundary. */
export function rankFarEvents(pool: PreparedRecallCandidates, request: RecallRequest, forDecision = false) {
  const { events, bridgeIds, protectedEvents, ppr, fusionResult, evidence, small } = pool;
  const sparseDecision = forDecision && small;
  if (fusionResult.suppressFarRecall && !sparseDecision) return [];
  const far = new Set(request.truncationPlan.farTruncatedFloorIds);
  const localScore = (id: string) => fusionResult.candidateMap.get(id)?.fusionScore ?? 0;
  const candidates = [...events.values()].filter(event => far.has(event.floorId) && !bridgeIds.has(event.id) && !evidence?.conflicts.has(event.id)
    && !request.truncationPlan.bridgeFloorIds.includes(event.floorId)
    && (protectedEvents.has(event.id) || localScore(event.id) > 0 || sparseDecision || (forDecision && evidence?.scores.has(event.id))));
  const peak = maxBy(candidates, event => localScore(event.id), Number.EPSILON);
  const score = (id: string) => forDecision && request.rerankScores
    ? 0.7 * (request.rerankScores.get(id) ?? 0) + 0.3 * localScore(id) / peak
    : localScore(id);
  return candidates.sort((a, b) =>
    Number(protectedEvents.has(b.id)) - Number(protectedEvents.has(a.id)) || score(b.id) - score(a.id)
    || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0) || b.salience - a.salience);
}

function spanConflicts(span: EvidenceSpan, conflicts?: ReadonlySet<string>) {
  return conflicts && (conflicts.has(span.id) || span.eventIds.some(id => conflicts.has(id)));
}

function hasSpanSupport(pool: PreparedRecallCandidates, span: EvidenceSpan) {
  if (pool.spanDirectScores.has(span.id)) return true;
  if ((pool.ppr.get(span.id) ?? 0) <= 0) return false;
  if (!span.eventIds.length && !pool.directAnchorSpans.has(span.id) && !hasSubstantiveText(span.text)) return false;
  return !pool.evidence || pool.small || span.eventIds.some(eventId =>
    pool.evidence!.scores.has(eventId) || pool.protectedEvents.has(eventId));
}

/** Select remote rerank inputs before applying the final Wire budget. */
export function selectRerankCandidates(graph: ProjectedGraph, request: ContextualRecallRequest, prepared?: PreparedRecallCandidates): Array<{ id: string; text: string }> {
  const pool = resolveRecallCandidates(graph, request, prepared);
  const { spans, ppr, fusionResult, spanDirectScores } = pool;
  const rerankMembers = new Map<string, readonly string[]>();
  pool.rerankMembers = rerankMembers;
  if (quietEconomyTurn(request, pool) || fusionResult.suppressFarRecall) return [];
  const far = new Set(request.truncationPlan.farTruncatedFloorIds);
  const farEvents = rankFarEvents(pool, request).slice(0, 32);
  const candidates = farEvents.map(event => ({
    id: event.id, text: [event.atom, event.causalNotes ?? '', ...event.verbatimQuotes].join(' '),
  }));
  const canExpand = request.memoryProfile !== 'economy' || pool.intent.needsVerbatim;
  const highEventScores = new Map(farEvents.slice(0, pool.intent.needsVerbatim ? 6 : 3)
    .map(event => [event.id, fusionResult.candidateMap.get(event.id)?.fusionScore ?? 0]));
  const eventSupport = (span: EvidenceSpan) => canExpand
    ? maxBy(span.eventIds, id => highEventScores.get(id) ?? 0, 0) : 0;
  const delivered = new Set(request.deliveredSpanIds);
  const ranked = [...spans.values()]
    .filter(span => far.has(span.floorId) && !request.truncationPlan.bridgeFloorIds.includes(span.floorId)
      && pool.passageBySpan.has(span.id) && !delivered.has(span.id)
      && (hasSpanSupport(pool, span) || (canExpand && span.eventIds.some(id => highEventScores.has(id)))))
    .sort((a, b) => (spanDirectScores.get(b.id) ?? 0) - (spanDirectScores.get(a.id) ?? 0)
      || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0)
      || eventSupport(b) - eventSupport(a));
  const sent = new Set<string>();
  let remaining = 12_000;
  for (const span of ranked) {
    const passage = pool.passageBySpan.get(span.id);
    if (!passage || sent.has(passage.id)) continue;
    const merged = passage.spanIds.length > 1 && !passage.spanIds.some(id => delivered.has(id));
    const body = merged ? passage.text : span.text;
    const text = body.slice(0, Math.min(500, remaining));
    candidates.push({ id: span.id, text });
    if (merged) rerankMembers.set(span.id, passage.spanIds);
    sent.add(passage.id);
    remaining -= text.length;
    if (sent.size >= 24 || !remaining) break;
  }
  return candidates;
}

/** 只选真实片段。缺失序号时无法证明连续性，收尾仅取一段。 */
function selectHotBridge(pool: PreparedRecallCandidates, profile: RecallRequest['memoryProfile'], delivered: Set<string>) {
  const hot = new Set<string>(), tail: string[] = [];
  const hotFloors = new Map<number, string[]>();
  if (!pool.bridgeFloors.length) return { hot, tail, hotFloors };
  const byFloor = new Map(pool.bridgeFloors.map(id => [id, [] as EvidenceSpan[]]));
  for (const span of pool.spans.values()) {
    const rows = byFloor.get(span.floorId);
    if (!rows || delivered.has(span.id) || pool.evidence?.conflicts.has(span.id) || !span.text.trim()) continue;
    rows.push(span);
  }
  const floors = [...byFloor.values()].reverse().filter(rows => rows.length);
  const economy = profile === 'economy';
  const first = economy ? Math.max(0, floors.findIndex(rows => rows.some(s => s.role !== 'user'))) : 0;
  const count = HOT_BRIDGE_FLOORS[profile ?? 'balanced'];
  const world = pool.perspectiveGraph.world;
  const sequence = (s: EvidenceSpan) => world?.spans.get(s.id)?.sequence ?? s.sequence;
  const permission = (s: EvidenceSpan) => {
    const source = world?.spans.get(s.id);
    const p = source?.perception;
    return JSON.stringify([s.role, s.swipeId, source?.sourceId, source?.sceneId, source?.blockTag,
      p?.audience, p?.recipients, p?.excluded, pool.spanKnownBy?.get(s.id)]);
  };
  for (const [index, rows] of floors.slice(first, first + count).entries()) {
    const group = index === 0 ? tail : [];
    hotFloors.set(rows[0].floorId, group);
    rows.sort((a, b) => (sequence(b) ?? 0) - (sequence(a) ?? 0));
    let remaining = economy ? 420 : index === 0 ? 360 : 200;
    // 明确追问细节时以命中的原文为锚点，同楼也只能输出一个连续组。
    const direct = pool.intent.needsVerbatim ? rows.findIndex(s => pool.spanDirectScores.has(s.id)) : -1;
    let start = Math.max(0, direct);
    if (direct >= 0) {
      remaining = Math.max(remaining, rows[direct].text.length);
    } else if (index > 0) {
      const dialogue = (s: EvidenceSpan) => world?.spans.get(s.id)?.kind === 'dialogue' || /[「“"]/.test(s.text);
      // 较早楼可从最近一段能放下的对白起选，不能把对白重排到一起。
      start = rows.findIndex(s => s.text.length <= remaining && dialogue(s));
      if (start < 0) start = rows.findIndex(s => s.text.length <= remaining);
      if (start < 0) continue;
    }
    const audience = permission(rows[start]);
    for (let i = start; i < rows.length; i++) {
      const span = rows[i], order = sequence(span);
      if (i > start && (order === undefined || order + 1 !== sequence(rows[i - 1]) || permission(span) !== audience)) break;
      if (span.text.length > remaining) break;
      remaining -= span.text.length;
      hot.add(span.id);
      group.push(span.id);
      if (!remaining || economy && tail.length === 4) break;
    }
  }
  return { hot, tail, hotFloors };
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
  const resolvedPrepared = resolveRecallCandidates(graph, request, prepared);
  const preparedSupplied = resolvedPrepared === prepared;
  metadata.effectiveQueryText = resolvedPrepared.queries.join('\n');
  const { chapters, events, spans, entities, filtered, edgesByNode, documents, seeds, ppr, bridgeFloors, bridgeEvents, bridgeIds, activeEntities, protectedEvents: baseProtectedEvents, protectedEdges, seedScores: baseSeedScores, intent, fusionResult, spanDirectScores, chapterDirectScores,
    temporalGraph, perspectiveGraph: authorityGraph, authoritativeOpenLoopIds, excludedItems: preparedExclusions, asOfFloor, indexCacheHit, prepareMs, evidence, small } = resolvedPrepared;
  graph = temporalGraph;
  const excludedItems = [...preparedExclusions];
  // 每次编码从原始分数重建，不能把成员自己的高分反向传播给代表句。
  let effectiveRerankScores: Map<string, number> | undefined;
  if (request.rerankScores) {
    effectiveRerankScores = new Map(request.rerankScores);
    if (!resolvedPrepared.rerankMembers) selectRerankCandidates(graph, request, resolvedPrepared);
    for (const [representative, members] of resolvedPrepared.rerankMembers ?? []) {
      const score = request.rerankScores.get(representative);
      if (score === undefined) continue;
      for (const id of members) effectiveRerankScores.set(id, Math.max(score, effectiveRerankScores.get(id) ?? -Infinity));
    }
  }
  const seedScores = baseSeedScores.map(score => ({ ...score, ...(effectiveRerankScores?.has(score.nodeId) ? { rerankScore: effectiveRerankScores.get(score.nodeId) } : {}) }));
  const farFloors = new Set(request.truncationPlan.farTruncatedFloorIds);
  const protectedEvents = new Set(baseProtectedEvents);
  const isFarEvent = (id: string) => events.has(id) && farFloors.has(events.get(id)!.floorId) && !bridgeIds.has(id) && !request.truncationPlan.bridgeFloorIds.includes(events.get(id)!.floorId);
  const selectable = (id: string) => isFarEvent(id) && !evidence?.conflicts.has(id);
  const decisionLoopSet = new Set((decision?.triggeredLoopIds ?? []).filter(id => selectable(id) && authoritativeOpenLoopIds.has(id)));
  const decisionEventSet = new Set([...decisionLoopSet, ...(decision?.selectedEventIds ?? []).filter(selectable)]);
  const decisionChapterSet = new Set((decision?.selectedChapterIds ?? []).filter(id => !evidence?.conflicts.has(id) && chapters.some(c => c.id === id && farFloors.has(c.floorEnd))));
  const decisionSkipFar = Boolean(decision && request.decisionAllowSkipRecall && decision.skipFarRecall && !decisionEventSet.size && !decisionChapterSet.size && !decisionLoopSet.size);
  const hasSelection = decisionEventSet.size > 0 || decisionChapterSet.size > 0;
  const quiet = quietEconomyTurn(request, resolvedPrepared);
  const skipFar = quiet || decisionSkipFar || Boolean(fusionResult.suppressFarRecall && !hasSelection);
  const decisionRanks = new Map([...decisionEventSet].map((id, index) => [id, index + 1]));
  for (const [index, id] of [...decisionChapterSet].entries()) decisionRanks.set(id, index + 1);
  for (const id of decisionLoopSet) protectedEvents.add(id);
  for (const score of seedScores) if (decisionRanks.has(score.nodeId)) score.decisionRank = decisionRanks.get(score.nodeId);
  Object.assign(metadata, {
    decisionSkippedFar: decisionSkipFar,
    ...(intent ? { intent } : {}),
    activeChannels: fusionResult.activeChannels, skippedChannels: fusionResult.skippedChannels,
  });
  const threshold = request.rerankThreshold ?? 0.15;
  const passesRerank = (id: string, floorId: number) => !effectiveRerankScores || !farFloors.has(floorId) || protectedEvents.has(id)
    || (effectiveRerankScores.has(id) && effectiveRerankScores.get(id)! >= threshold);
  const maxPpr = maxBy(ppr.values(), score => score, Number.EPSILON);
  const maxFusion = maxBy(fusionResult.candidates, c => c.fusionScore, Number.EPSILON);
  const audience = resolvedPrepared.effectivePerspective;
  const fuzzy = audience?.mode === 'character' && authorityGraph.world
    ? (audience.entityIds ?? []).map(actor => actorMemoryFuzzinessIndex(authorityGraph.world!, actor,
      asOfFloor ?? authorityGraph.activeFloorSwipes.at(-1)?.floorId ?? 0, authoritativeOpenLoopIds)) : [];
  const strongHits = new Set(seedScores.filter(s => s.nodeType === 'event' && (s.lexicalScore >= 0.75 || s.vectorScore >= 0.85)).map(s => s.nodeId));
  const rank = (id: string, floorId: number) => {
    const event = events.get(id);
    if (event) {
      const fused = fusionResult.candidateMap.get(id)?.fusionScore ?? 0;
      const score = effectiveRerankScores && farFloors.has(floorId)
        ? 0.7 * (effectiveRerankScores.get(id) ?? 0) + 0.3 * (fused / maxFusion)
        : fused;
      const far = farFloors.has(floorId), protectedEvent = authoritativeOpenLoopIds.has(id) || protectedEvents.has(id) || bridgeIds.has(id);
      const decay = computeRecencySalienceFactor(event, far, protectedEvent);
      const fuzziness = far && !protectedEvent && fuzzy.length && !strongHits.has(id) && !decisionEventSet.has(id)
        && (evidence?.content.get(id) ?? 0) < STRONG_CONTENT_EVIDENCE && !request.queryText.includes(event.atom)
        ? maxBy(fuzzy, measure => measure(id)) : 0;
      return score * decay * (fuzziness > 0.5 ? 1 - (fuzziness - 0.5) * 0.3 : 1);
    }
    const score = effectiveRerankScores && farFloors.has(floorId) ? 0.7 * (effectiveRerankScores.get(id) ?? 0) + 0.3 * (ppr.get(id) ?? 0) / maxPpr : (ppr.get(id) ?? 0);
    return score;
  };
  const sortedEvents = [...events.values()].filter(e => !bridgeIds.has(e.id) && (skipFar ? false : hasSelection ? decisionEventSet.has(e.id) : ((fusionResult.candidateMap.get(e.id)?.fusionScore ?? 0) > 0 || protectedEvents.has(e.id)) && passesRerank(e.id, e.floorId)))
    .sort((a, b) => (decisionRanks.get(a.id) ?? Infinity) - (decisionRanks.get(b.id) ?? Infinity) || Number(protectedEvents.has(b.id)) - Number(protectedEvents.has(a.id)) || rank(b.id, b.floorId) - rank(a.id, a.floorId) || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0) || b.salience - a.salience);
  const useMmr = (request.nextOptions?.useMmr ?? true) && !hasSelection;
  const rankedEvents = useMmr
    ? selectDiverseEventsMMR(sortedEvents.map(event => ({ event, score: rank(event.id, event.floorId) })), {
      graph: filtered,
      lambda: request.nextOptions?.mmrLambda,
      protectedEvents,
      embeddings: resolvedPrepared.eventVectors,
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
    if (quiet && edge.kind === 'STATE') {
      if (edge.invalidAtFloor !== undefined || authorityGraph.edges.get(edge.id)?.invalidAtFloor !== undefined
        || !entities.has(edge.fromId) || !entities.has(edge.toId)) return;
    } else if (skipFar && (farFloors.has(edge.sourceFloor) || [edge.fromId, edge.toId].some(id => events.has(id) && !bridgeIds.has(id)))) return;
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
  if (quiet) for (const id of activeEntities) frontier.add(id);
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
        if (quiet && (depth > 0 || edge.kind !== 'STATE' && !bridgeIds.has(id))) continue;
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
  // Receipt IDs affect delivery only. The same floor can still contain other useful evidence.
  const delivered = new Set(request.deliveredSpanIds);
  const deliveredQuotes = new Set<string>();
  const carriers = new Map<number, { delivered: string[]; remaining: string[] }>();
  for (const id of delivered) {
    const span = authorityGraph.spans.get(id) ?? graph.spans.get(id);
    if (!span) continue;
    deliveredQuotes.add(`${span.floorId}:${span.text}`);
    let floor = carriers.get(span.floorId);
    if (!floor) carriers.set(span.floorId, floor = { delivered: [], remaining: [] });
    floor.delivered.push(span.text);
  }
  if (carriers.size) for (const span of spans.values()) {
    if (!delivered.has(span.id)) carriers.get(span.floorId)?.remaining.push(span.text);
  }
  const { hot, tail, hotFloors } = selectHotBridge(resolvedPrepared, request.memoryProfile, delivered);
  const { strongIndependentSpans, directAnchorSpans, passageBySpan, contextualAnchors } = resolvedPrepared;
  const eligible = (s: EvidenceSpan) => !delivered.has(s.id) && !spanConflicts(s, evidence?.conflicts);
  const directAllowed = (id: string) => strongIndependentSpans.has(id)
    && (!decisionSkipFar || intent.needsVerbatim || (evidence?.content.get(id) ?? 0) >= STRONG_CONTENT_EVIDENCE);
  const highEvents = new Set(rankedEvents.slice(0, 3).map(event => event.id));
  const highSupport = (s: EvidenceSpan) => s.eventIds.some(id => highEvents.has(id));
  const canExpand = request.memoryProfile !== 'economy' || intent.needsVerbatim;
  const rerankedEventSpan = (s: EvidenceSpan) => Boolean(effectiveRerankScores?.has(s.id) && s.eventIds.some(id => eventIds.has(id)));
  const ranked = [...spans.values()].filter(s => {
    if (hotFloors.has(s.floorId)) return hot.has(s.id);
    if (!eligible(s)) return false;
    if (quiet) return false;
    if (!farFloors.has(s.floorId)) return ((ppr.get(s.id) ?? 0) > 0 || (spanDirectScores.get(s.id) ?? 0) > 0)
      && passesRerank(s.id, s.floorId);
    if (decisionSkipFar) return directAllowed(s.id);
    if (skipFar) return false;
    if (hasSelection) return directAllowed(s.id) || (alignedSpan(s) && (s.eventIds.length > 0 || directAnchorSpans.has(s.id)));
    return (hasSpanSupport(resolvedPrepared, s) || (canExpand && highSupport(s)) || rerankedEventSpan(s))
      && passesRerank(s.id, s.floorId);
  }).sort((a, b) => {
    if (!effectiveRerankScores) {
      const directDiff = (spanDirectScores.get(b.id) ?? 0) - (spanDirectScores.get(a.id) ?? 0);
      if (Math.abs(directDiff) > 1e-6) return directDiff;
    }
    const rankDiff = rank(b.id, b.floorId) - rank(a.id, a.floorId);
    if (Math.abs(rankDiff) > 1e-12) return rankDiff;
    return (spanDirectScores.get(b.id) ?? 0) - (spanDirectScores.get(a.id) ?? 0);
  });
  // 段落分可以选中锚点，但不能使每个短句都独立触发展开，尤其是 economy。
  const rankedIds = new Set(ranked.map(s => s.id));
  const rankedSpans: EvidenceSpan[] = [];
  const quoteDependencies = new Map<string, string[]>();
  const expanded = new Set<string>(), anchorByMember = new Map<string, EvidenceSpan>();
  let extraWindows = 0;
  for (const anchor of ranked) {
    if (anchorByMember.has(anchor.id)) continue;
    const passage = passageBySpan.get(anchor.id);
    let group = [anchor];
    if (passage && expanded.has(passage.id) && contextualAnchors.has(anchor.id)) continue;
    const extra = passage && !hasSelection && !hasSpanSupport(resolvedPrepared, anchor)
      && !effectiveRerankScores?.has(anchor.id);
    const expand = passage && !expanded.has(passage.id) && (directAllowed(anchor.id)
      || (canExpand && extraWindows < 3 && (intent.needsVerbatim || highSupport(anchor))));
    if (extra && !expand) continue;
    if (expand) {
      if (!strongIndependentSpans.has(anchor.id)) extraWindows++;
      expanded.add(passage.id);
      group = hydrateNeighborSpans(anchor, passage, spans, {
        memoryProfile: request.memoryProfile, needsVerbatim: intent.needsVerbatim,
        eligible: s => eligible(s) && (!s.eventIds.length || (!decisionSkipFar && !hasSelection)
          || alignedSpan(s) || directAllowed(s.id)),
      });
    }
    for (const member of group) {
      if (anchorByMember.has(member.id)) continue;
      anchorByMember.set(member.id, anchor);
      if (member.id !== anchor.id && !rankedIds.has(member.id)) quoteDependencies.set(member.id, [anchor.id]);
      const sequence = authorityGraph.world?.spans.get(member.id)?.sequence ?? member.sequence;
      rankedSpans.push(sequence === member.sequence ? member : { ...member, sequence });
    }
  }
  const spanTexts = new Set(rankedSpans.map(s => `${s.floorId}:${s.text}`));
  const eventQuotes = new Map<string, { floorId: number; text: string }>();
  if (!quiet) for (const event of [...rankedEvents, ...bridgeEvents]) for (const text of event.verbatimQuotes) {
    const key = `${event.floorId}:${text}`;
    if (deliveredQuotes.has(key) || spanTexts.has(key)) continue;
    const floor = carriers.get(event.floorId);
    if (floor?.delivered.some(body => body.includes(text)) && !floor.remaining.some(body => body.includes(text))) continue;
    eventQuotes.set(key, { floorId: event.floorId, text });
  }
  const quotes: WireEncodeInput['verbatimQuotes'] = [
    ...eventQuotes.values(),
    ...rankedSpans.map(s => ({ floorId: s.floorId, speaker: s.speaker, text: s.text, spanId: s.id, sequence: s.sequence })),
  ];
  const rankedChapters = skipFar
    ? []
    : hasSelection
      ? [...decisionChapterSet].slice(0, 3).map(id => chapters.find(c => c.id === id)!)
      : chapters
          .filter(chapter =>
            farFloors.has(chapter.floorEnd)
            && ((chapterDirectScores.get(chapter.id) ?? 0) > 0
              || (intent?.primary === 'overview' && (ppr.get(chapter.id) ?? 0) > 0)),
          )
          .sort((a, b) =>
            (chapterDirectScores.get(b.id) ?? 0) - (chapterDirectScores.get(a.id) ?? 0)
            || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0),
          )
          .slice(0, 3);
  const { perspectiveScope } = resolvedPrepared;
  const wireEntities = new Map([...entities].filter(([id]) => chosenEntityIds.has(id)));
  const audienceIds = new Set(audience?.entityIds?.map(id => authorityGraph.world?.mergedEntities.get(id) ?? id));
  const partitioned = perspectiveScope === 'union' && audience?.mode === 'character' && audienceIds.size >= 2;
  // 知情者未必在原楼出现。仅补入最终裁决，编码时随依赖行一起计费。
  if (partitioned) for (const id of audienceIds) {
    const owner = authorityGraph.entities.get(id);
    if (owner && !wireEntities.has(id)) wireEntities.set(id, owner);
  }
  const injection = {
    chapters: rankedChapters, entities: [...wireEntities.values()], bridgeEvents,
    recalledEvents: rankedEvents, edges: chosenEdges, spans: rankedSpans, verbatimQuotes: quotes, protectedEvents, protectedEdges, asOfFloor, timeline: graph.timeline,
  };
  const perspective = resolvedPrepared.effectivePerspective;
  // Without an explicit perspective, no highlights are serialized.
  const view = perspective
    ? filterByPerspective(authorityGraph, perspective, injection, perspectiveOptions(request.nextOptions)) : injection;
  if ('excludedItems' in view) excludedItems.push(...view.excludedItems);
  // 保护只作用于第二轮视角裁决仍允许输出的片段，不能反向授权。
  const authorizedQuotes = new Map((view.verbatimQuotes ?? []).flatMap(q => q.spanId ? [[q.spanId, q] as const] : []));
  const protectedQuotePriority = new Map<string, number>();
  let tailBudget = Math.floor(request.budget.totalTokens * 0.22);
  for (const id of tail) {
    const quote = authorizedQuotes.get(id);
    if (!quote) break;
    tailBudget -= estimateTokens(quote.text);
    if (tailBudget < 0) break;
    protectedQuotePriority.set(id, 1);
  }
  const spanRelevance = (span: EvidenceSpan) => effectiveRerankScores && farFloors.has(span.floorId)
    ? rank(span.id, span.floorId) : spanDirectScores.get(span.id) ?? ppr.get(span.id) ?? 0;
  if (intent.needsVerbatim) {
    const directHits = [...authorizedQuotes.keys()].filter(id => spanDirectScores.has(id)
      && (!farFloors.has(spans.get(id)!.floorId) || directAnchorSpans.has(id)))
      .sort((a, b) => spanRelevance(spans.get(b)!) - spanRelevance(spans.get(a)!));
    for (const id of directHits.slice(0, 2)) protectedQuotePriority.set(id, 2);
  }
  const candidateScores = new Map<string, number>();
  let hierarchyPlan: ReturnType<typeof coordinateHierarchy> | undefined;
  const wireEvents = [...view.bridgeEvents!, ...view.recalledEvents!];
  const eventAudienceMap = new Map<string, string[]>(), quoteAudienceMap = new Map<string, string[]>();
  const entityAudienceMap = new Map<string, string[]>(), edgeAudienceMap = new Map<string, string[]>(), chapterAudienceMap = new Map<string, string[]>();
  if (partitioned && 'eventKnownBy' in view) {
    const partial = (owners?: string[]): owners is string[] => !!owners?.length && owners.length < audienceIds.size;
    for (const event of wireEvents) {
      const owners = view.eventKnownBy?.get(event.id);
      if (!partial(owners)) continue;
      eventAudienceMap.set(event.id, owners);
      for (const text of event.verbatimQuotes) quoteAudienceMap.set(event.floorId + ':' + text, owners);
    }
    for (const span of view.spans ?? []) {
      const owners = view.spanKnownBy?.get(span.id);
      if (partial(owners)) quoteAudienceMap.set(span.id, owners);
    }
    for (const [knownBy, map] of [[view.entityKnownBy, entityAudienceMap], [view.edgeKnownBy, edgeAudienceMap],
      [view.chapterKnownBy, chapterAudienceMap]] as const) {
      for (const [id, owners] of knownBy ?? []) if (partial(owners)) map.set(id, owners);
    }
  }
  const eventPeak = maxBy(view.recalledEvents!, event => rank(event.id, event.floorId), Number.EPSILON);
  const chapterPeak = maxBy(view.chapters ?? [], chapter =>
    chapterDirectScores.get(chapter.id) ?? ppr.get(chapter.id) ?? 0, Number.EPSILON);
  const spanPeak = maxBy(view.spans ?? [], spanRelevance, Number.EPSILON);
  for (const score of seedScores) if (bridgeIds.has(score.nodeId)) candidateScores.set(score.nodeId, score.fusedSeedScore);
  for (const event of view.recalledEvents!) candidateScores.set(event.id, Math.max(
    decisionEventSet.has(event.id) ? 1 + 1 / decisionRanks.get(event.id)! : 0,
    rank(event.id, event.floorId) / eventPeak,
  ));
  for (const chapter of view.chapters ?? []) candidateScores.set(chapter.id, Math.max(
    decisionChapterSet.has(chapter.id) ? 1 + 1 / decisionRanks.get(chapter.id)! : 0,
    (chapterDirectScores.get(chapter.id) ?? ppr.get(chapter.id) ?? 0) / chapterPeak,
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
  const spanScore = (span: EvidenceSpan) => spanRelevance(span) / spanPeak;
  for (const span of view.spans ?? []) {
    const id = `quote:${span.floorId}:${span.text}`;
    // 零 PPR 的邻句也可凭二次授权后的锚点参与预算竞争，不新增保护名额。
    const anchor = anchorByMember.get(span.id);
    let support = 0;
    if (anchor && authorizedQuotes.has(anchor.id) && passageBySpan.has(anchor.id)) {
      support = anchor.eventIds.reduce((best, eventId) => Math.max(best, (candidateScores.get(eventId) ?? 0) * 0.6), 0);
      if (anchor.id !== span.id) support = Math.max(spanScore(anchor), support) * 0.7;
    }
    candidateScores.set(id, Math.max(candidateScores.get(id) ?? 0, support,
      hot.has(span.id) ? 0.5 : 0, span.eventIds.some(id => decisionEventSet.has(id)) ? 1 : 0,
      spanScore(span)));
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
  // Wire 只标记实际补回的楼层，保留原章节 ID 和固定发送的开场楼。
  const wireChapters = view.chapters?.map(chapter => request.truncationPlan.alwaysKeptFloor0 && chapter.floorStart === 0
    ? { ...chapter, floorStart: 1 } : chapter);
  const wire = encodeWire({ timeline: view.timeline, chapters: wireChapters, sentFloorIds: wireSentFloors, truncatedFloorIds: [...allowed], entities: view.entities!, bridgeEvents: view.bridgeEvents!, recalledEvents: view.recalledEvents!, edges: view.edges!, verbatimQuotes: view.verbatimQuotes!, budget: request.budget,
    epistemicGapTargetIds: gapTargetIds, perspectiveScope, eventAudienceMap, quoteAudienceMap, entityAudienceMap, edgeAudienceMap, chapterAudienceMap,
    bridgeQuoteGroups: [...hotFloors.values()], quoteDependencies, protectedQuoteKeys: new Set(protectedQuotePriority.keys()), protectedQuotePriority,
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

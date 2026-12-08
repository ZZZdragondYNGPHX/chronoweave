import type { GraphEdge, ProjectedGraph } from '../types/graph';
import type { RecallDiagnostics, RecallExcludedItem, RecallIntent, RecallRequest, RecallSeedScore, RecallSnapshot } from '../types/recall';
import { BM25Index, cosineSimilarity } from './bm25';
import { classifyRecallIntent } from './queryPlanner';
import {
  allocateGatedSeeds,
  collectDirectChannelScores,
  computeNodeVectorScores,
  fuseEventCandidates,
  type EventFusionResult,
  type GatedSeedCandidate,
} from './rankFusion';
import { getOrBuildAssociativeIndex } from './associativeIndex';
import { getOrBuildRetrievalIndexWithStatus } from './retrievalIndex';
import { buildAdjacency, DEFAULT_PPR_DAMPING, directedPersonalizedPageRank, personalizedPageRank } from './ppr';
import { reconstructBoundedEvidence, type ReconstructResult } from './reconstruct';
import { buildRelationGraph } from './relationGraph';
import { selectDiverseEventsMMR } from './mmr';
import { encodeWire } from './wireEncoder';
import { hashJson } from './hash';
import { devLogger, type DevLogger } from './devLogger';
import { buildStateSlotIndex, sliceProjectedGraphAsOfFloor } from './temporal';
import { filterByPerspective } from './epistemic';
import { buildProspectiveIndex, scoreProspectiveTriggers } from './prospective';
import { coordinateHierarchy } from './hierarchy';

/**
 * WP5 experimental defaults kept off after A7 ablation:
 * both PMI and PRF had 0 regression and small val-only lift, but +0.00pp net gain on blind-test
 * and Budget=1024, so they remain opt-in experimental switches (`nextOptions.usePmi` / `usePrf`).
 */
export const DEFAULT_USE_PMI = false;
export const DEFAULT_USE_PRF = false;

const bm25Cache = new WeakMap<ProjectedGraph, { key: string; index: BM25Index }>();

export function prepareRecallCandidates(graph: ProjectedGraph, request: RecallRequest) {
  const prepareStart = performance.now();
  const isNext = request.engine === 'next';
  const excludedItems: RecallExcludedItem[] = [];
  const temporalIntent = isNext ? request.nextOptions?.intent ?? classifyRecallIntent({ latestUserText: request.queryText, recentTexts: request.recentTexts }) : undefined;
  const asOfFloor = isNext && request.nextOptions?.useTemporal !== false
    ? request.nextOptions?.asOfFloor ?? temporalIntent?.timeConstraint?.asOfFloor : undefined;
  let authorityGraph: ProjectedGraph = (isNext ? request.nextOptions?.authorityGraph : undefined) ?? graph;
  if (asOfFloor !== undefined) {
    const original = graph;
    const originalAuthority = authorityGraph;
    authorityGraph = sliceProjectedGraphAsOfFloor(originalAuthority, asOfFloor);
    // Use the same sliced authoritative boundary for candidate selection so candidate and
    // authority projections never diverge on unscoped historical overrides.
    graph = authorityGraph;
    for (const [nodeType, before, after] of [
      ['event', original.events, graph.events], ['edge', original.edges, graph.edges], ['span', original.spans, graph.spans],
    ] as const) for (const id of before.keys()) if (!after.has(id)) excludedItems.push({ id, nodeType, reason: `after asOfFloor ${asOfFloor}` });
    for (const chapter of request.chapters ?? []) if (chapter.floorEnd > asOfFloor) excludedItems.push({ id: chapter.id, nodeType: 'chapter', reason: `after asOfFloor ${asOfFloor}` });
  }
  const allowed = new Set(request.truncationPlan.truncatedFloorIds.filter(id => !request.truncationPlan.sentFloorIds.includes(id)));
  const queries = [...new Set((request.queries?.length ? request.queries : [request.queryText, ...request.recentTexts]).map(text => text.trim()).filter(Boolean))];
  const sent = new Set(request.truncationPlan.sentFloorIds);
  let events = new Map([...graph.events].filter(([, e]) => allowed.has(e.floorId)).map(([id, e]) => {
    if (e.openLoop?.resolvedAtFloor !== undefined && sent.has(e.openLoop.resolvedAtFloor)) {
      const { resolvedAtFloor: _, ...loop } = e.openLoop;
      return [id, { ...e, openLoop: { ...loop, status: 'open' as const } }];
    }
    return [id, e];
  }));
  let spans = new Map([...graph.spans].filter(([, s]) => allowed.has(s.floorId)));
  const entityIds = new Set([...events.values()].flatMap(e => [...e.actorIds, ...e.targetIds]).concat([...spans.values()].flatMap(s => s.entityIds)));
  let validEdges: GraphEdge[] = [...graph.edges.values()].filter(e => allowed.has(e.sourceFloor)).map(e => {
    if (e.invalidAtFloor !== undefined && sent.has(e.invalidAtFloor)) { const { invalidAtFloor: _, ...historical } = e; return historical; }
    return e;
  });
  if (isNext && request.nextOptions?.useTemporal !== false) {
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
    for (let f = chapter.floorStart; f <= chapter.floorEnd; f++) if (!request.truncationPlan.farTruncatedFloorIds.includes(f)) return false;
    return true;
  });
  for (const chapter of chapters) for (const id of chapter.keyEntityIds) entityIds.add(id);
  let entities = new Map([...graph.entities].filter(([id, entity]) => entityIds.has(id) && entity.firstFloor <= Math.max(-1, ...allowed)));
  const exists = (id: string) => entities.has(id) || events.has(id);
  // Keep full epistemic evidence up to asOfFloor (including sent-floor edges) for access control,
  // while floor cropping (`allowed`) only determines which records may be recalled/emitted.
  const perspectiveGraph: ProjectedGraph = authorityGraph;
  const effectivePerspective = isNext && request.nextOptions?.perspective
    ? (request.nextOptions.perspective.mode === 'character' || request.nextOptions.useEpistemic !== false
      ? request.nextOptions.perspective
      : undefined)
    : undefined;
  // Omniscient preparation is an identity view; its highlights are only used at injection.
  if (effectivePerspective?.mode === 'character') {
    const view = filterByPerspective(perspectiveGraph, effectivePerspective, {
      events: [...events.values()], edges: validEdges, spans: [...spans.values()], chapters, entities: [...entities.values()], asOfFloor,
    });
    excludedItems.push(...view.excludedItems);
    events = new Map(view.events!.map(event => [event.id, event]));
    spans = new Map(view.spans!.map(span => [span.id, span]));
    entities = new Map(view.entities!.map(entity => [entity.id, entity]));
    chapters = view.chapters!;
    validEdges = view.edges!;
  }
  const filtered: ProjectedGraph = { ...graph, entities, events, spans, edges: new Map(validEdges.filter(e => exists(e.fromId) && exists(e.toId)).map(e => [e.id, e])) };
  const documents = [
    ...chapters.map(chapter => ({ id: chapter.id, text: isNext ? '' : `${chapter.title} ${chapter.summary} ${chapter.netStateChanges.join(' ')}`, names: [] as string[], type: 'chapter' as const, embedding: request.nodeEmbeddings?.get(chapter.id) ?? chapter.embedding })),
    ...[...entities.values()].map(e => ({ id: e.id, text: isNext ? '' : `${e.name} ${e.aliases.join(' ')} ${e.summary}`, names: isNext ? [] as string[] : [e.name, ...e.aliases], type: 'entity' as const, embedding: e.embedding ?? (graph.invalidatedEmbeddingIds?.has(e.id) ? undefined : request.nodeEmbeddings?.get(e.id)) })),
    ...[...events.values()].map(e => ({ id: e.id, text: isNext ? '' : `${e.atom} ${e.causalNotes ?? ''} ${e.sceneTag ?? ''} ${e.verbatimQuotes.join(' ')}`, names: [] as string[], type: 'event' as const, embedding: e.embedding ?? (graph.invalidatedEmbeddingIds?.has(e.id) ? undefined : request.nodeEmbeddings?.get(e.id)) })),
    ...[...spans.values()].map(s => ({ id: s.id, text: isNext ? '' : s.text, names: [] as string[], type: 'span' as const, embedding: s.embedding ?? request.nodeEmbeddings?.get(s.id) })),
  ];
  const queryEmbeddings = request.queryEmbeddings?.length ? request.queryEmbeddings : request.queryEmbedding ? [request.queryEmbedding] : [];
  const authoritativeOpenLoopIds = new Set<string>();
  for (const [id, event] of events) {
    const authEvent = authorityGraph.events.get(id) ?? graph.events.get(id) ?? event;
    if (authEvent.openLoop?.status === 'open') authoritativeOpenLoopIds.add(id);
  }
  const anchors = new Map<string, number>();
  for (const { entityId, weight } of request.activeEntityAnchors ?? []) if (entities.has(entityId) && Number.isFinite(weight) && weight > 0) anchors.set(entityId, Math.max(anchors.get(entityId) ?? 0, weight));
  for (const id of request.plannerEntityIds ?? []) if (entities.has(id)) anchors.set(id, Math.max(anchors.get(id) ?? 0, 1));
  for (const id of request.plannerLoopIds ?? []) {
    const loopOpen = isNext ? authoritativeOpenLoopIds.has(id) : events.get(id)?.openLoop?.status === 'open';
    if (loopOpen) anchors.set(id, 1);
  }

  const lexicalNormalized = new Map<string, number>();
  let intent: RecallIntent | undefined;
  let fusionResult: EventFusionResult | undefined;
  let prfResult: ReconstructResult | undefined;
  let spanDirectScores: Map<string, number> | undefined;
  let chapterDirectScores: Map<string, number> | undefined;
  let seedScores: RecallSeedScore[];
  let seeds: Map<string, number>;
  let ppr: Map<string, number>;
  let indexCacheHit = false;

  if (isNext) {
    const nextOpts = request.nextOptions;
    const useEntityChannel = nextOpts?.useEntityChannel ?? true;
    const fusionMode = nextOpts?.fusionMode ?? 'intent_rrf';
    const indexLookup = getOrBuildRetrievalIndexWithStatus(graph, {
      allowedFloors: allowed,
      entities,
      events,
      spans,
      chapters,
      bm25f: nextOpts?.bm25f,
      useUniformWeights: nextOpts?.useUniformWeights,
      cueMode: nextOpts?.cueMode,
    });
    const retrievalIndex = indexLookup.index;
    indexCacheHit = indexLookup.cacheHit;
    const resolvedIntent = nextOpts?.intent ?? classifyRecallIntent({
      latestUserText: request.queryText,
      recentTexts: request.recentTexts,
      graph: filtered,
      activeEntityIds: [...anchors.keys()].filter(id => entities.has(id)),
      retrievalIndex,
    });
    intent = resolvedIntent;
    // Prospective trigger scoring must use authoritative open-loop status from `authorityGraph` (not reopened sent-floor loops).
    const prospectiveEvents = new Map<string, typeof events extends Map<string, infer V> ? V : never>();
    for (const id of events.keys()) {
      const authoritative = authorityGraph.events.get(id) ?? graph.events.get(id);
      if (authoritative) prospectiveEvents.set(id, authoritative);
    }
    const prospectiveRecentTexts = resolvedIntent.primary === 'low_info' && resolvedIntent.explicitEntityIds.length === 0
      ? []
      : request.recentTexts;
    const prospectiveScores = nextOpts?.useProspective !== false
      ? scoreProspectiveTriggers(buildProspectiveIndex({ ...filtered, events: prospectiveEvents }), {
        queryText: request.queryText, recentTexts: prospectiveRecentTexts,
        activeEntityIds: resolvedIntent.activeEntityIds,
        eventIds: request.plannerLoopIds, loopIds: request.plannerLoopIds,
      }) : new Map<string, number>();
    const triggerWeight = resolvedIntent.kinds.includes('prospective') ? 1 : 0.5;
    const runNextPpr = (restart: Map<string, number>) => {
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
      const decaySecondary = !request.queries?.length;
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
        const vectors = queryEmbeddings.filter(vector => vector.length > 0 && vector.length === document.embedding?.length);
        const hasVector = vectors.length > 0;
        const vectorScore = hasVector ? Math.max(0, ...vectors.map(vector => cosineSimilarity(vector, document.embedding!))) : 0;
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
      ppr = runNextPpr(seeds);
      for (const score of seedScores) score.pprScore = ppr.get(score.nodeId) ?? 0;
      seedScores.sort((a, b) => b.pprScore - a.pprScore || b.fusedSeedScore - a.fusedSeedScore);
    } else {
      const nodeVectors = computeNodeVectorScores(documents, queryEmbeddings);
      const direct = collectDirectChannelScores({
        retrievalIndex,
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

        gatedCandidates.push({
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

      const hasPlannerAnchor = (request.plannerEntityIds?.length ?? 0) > 0 || (request.plannerLoopIds?.length ?? 0) > 0;
      const suppressAnchorsForLowInfo = (nextOpts?.enableEmptyGating ?? true)
        && resolvedIntent.primary === 'low_info'
        && resolvedIntent.confidence >= 0.8
        && resolvedIntent.explicitEntityIds.length === 0
        && !hasPlannerAnchor;
      const seedAlloc = allocateGatedSeeds(gatedCandidates, {
        anchors: suppressAnchorsForLowInfo ? undefined : anchors,
        minRawLexicalByType: {
          event: direct.dynamicThresholds.bm25f * 0.55,
          span: direct.dynamicThresholds.bm25f * 0.5,
          chapter: direct.dynamicThresholds.chapter,
        },
      });
      seeds = seedAlloc.seeds;
      ppr = runNextPpr(seeds);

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

      const runFusion = (prfScores?: ReadonlyMap<string, number>) => fuseEventCandidates({
        intent: resolvedIntent,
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
        hasPlannerAnchor,
        hasSignificantChapter: direct.chapterDirectScores.size > 0,
        hasSignificantSpan: direct.spanDirectScores.size > 0,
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
  } else {
    const lexical = new Map<string, number>();
    const key = hashJson([[...allowed].sort((a, b) => a - b), chapters.map(chapter => [chapter.id, chapter.title, chapter.summary, chapter.netStateChanges])]);
    let cached = bm25Cache.get(graph);
    indexCacheHit = Boolean(cached && cached.key === key);
    if (!cached || cached.key !== key) {
      cached = { key, index: new BM25Index(documents.map(({ id, text, names }) => ({ id, text, names }))) };
      bm25Cache.set(graph, cached);
    }
    const index = cached.index;
    for (const query of queries) for (const [id, score] of index.search(query)) lexical.set(id, Math.max(lexical.get(id) ?? 0, score));
    const lexicalMax = Math.max(1, ...lexical.values());
    for (const [id, score] of lexical) if (score > 0) lexicalNormalized.set(id, score / lexicalMax);

    seedScores = documents.map(document => {
      const lexicalScore = lexicalNormalized.get(document.id) ?? 0;
      const vectors = queryEmbeddings.filter(vector => vector.length > 0 && vector.length === document.embedding?.length);
      const hasVector = vectors.length > 0;
      const vectorScore = hasVector ? Math.max(0, ...vectors.map(vector => cosineSimilarity(vector, document.embedding!))) : 0;
      return { nodeId: document.id, nodeType: document.type, lexicalScore, vectorScore, fusedSeedScore: hasVector ? 0.35 * lexicalScore + 0.65 * vectorScore : lexicalScore, pprScore: 0,
        ...(anchors.has(document.id) ? { anchorScore: anchors.get(document.id) } : {}),
      };
    });
    seeds = new Map<string, number>();
    for (const type of ['entity', 'event', 'span', 'chapter'] as const) {
      const group = seedScores.filter(score => score.nodeType === type && score.fusedSeedScore > 0).sort((a, b) => b.fusedSeedScore - a.fusedSeedScore).slice(0, 8);
      const total = group.reduce((sum, score) => sum + score.fusedSeedScore, 0) || 1;
      for (const score of group) seeds.set(score.nodeId, score.fusedSeedScore / total);
    }
    // Anchor mass is normalized independently from each lexical/vector document group.
    const anchorTotal = [...anchors.values()].reduce((sum, score) => sum + score, 0) || 1;
    for (const [id, weight] of anchors) seeds.set(id, (seeds.get(id) ?? 0) + weight / anchorTotal);
    ppr = personalizedPageRank(buildAdjacency(filtered, chapters), seeds);
    for (const score of seedScores) score.pprScore = ppr.get(score.nodeId) ?? 0;
    seedScores.sort((a, b) => b.pprScore - a.pprScore || b.fusedSeedScore - a.fusedSeedScore);
  }
  const bridgeFloors = request.budget.bridgeMaxFloors <= 0 ? [] : request.truncationPlan.bridgeFloorIds.filter(id => allowed.has(id));
  const bridgeEvents = [...events.values()].filter(e => bridgeFloors.includes(e.floorId)).sort((a, b) => a.floorId - b.floorId);
  const bridgeIds = new Set(bridgeEvents.map(e => e.id));
  const activeEntities = new Set([...anchors.keys()].filter(id => entities.has(id)));
  const gapKinds = new Set(['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
  const isAuthoritativelyOpenLoop = (id: string) => isNext
    ? authoritativeOpenLoopIds.has(id)
    : events.get(id)?.openLoop?.status === 'open';
  const protectedEvents = new Set((request.plannerLoopIds ?? []).filter(isAuthoritativelyOpenLoop));
  for (const event of events.values()) if (isAuthoritativelyOpenLoop(event.id) && [...event.actorIds, ...event.targetIds].some(id => activeEntities.has(id))) protectedEvents.add(event.id);
  const protectedEdges = [...filtered.edges.values()].filter(edge => edge.invalidAtFloor === undefined && (edge.kind === 'STATE' || gapKinds.has(edge.kind)) && (activeEntities.has(edge.fromId) || activeEntities.has(edge.toId)));
  for (const edge of filtered.edges.values()) {
    if (edge.invalidAtFloor !== undefined) continue;
    if (activeEntities.has(edge.fromId) && (gapKinds.has(edge.kind) || isAuthoritativelyOpenLoop(edge.toId))) protectedEvents.add(edge.toId);
    if (activeEntities.has(edge.toId) && (gapKinds.has(edge.kind) || isAuthoritativelyOpenLoop(edge.fromId))) protectedEvents.add(edge.fromId);
  }
  for (const edge of protectedEdges) for (const id of [edge.fromId, edge.toId]) if (events.has(id)) protectedEvents.add(id);
  const historicalStates = new Map<string, GraphEdge[]>();
  for (const edge of filtered.edges.values()) if (edge.kind === 'STATE' && edge.invalidAtFloor !== undefined) {
    for (const id of new Set([edge.fromId, edge.toId])) if (entities.has(id)) {
      const history = historicalStates.get(id) ?? [];
      history.push(edge); historicalStates.set(id, history);
    }
  }
  const fullStateHistory = isNext && request.nextOptions?.useTemporal !== false
    && (intent?.kinds.includes('history') || intent?.timeConstraint?.historical === true);
  const recentStates = new Map([...historicalStates].map(([id, edges]) => {
    const ordered = edges.sort((a, b) => b.validFromFloor - a.validFromFloor || b.sourceFloor - a.sourceFloor);
    return [id, new Set((fullStateHistory ? ordered : ordered.slice(0, 3)).map(edge => edge.id))];
  }));
  if (fullStateHistory) for (const edge of filtered.edges.values()) {
    if (edge.kind === 'STATE' && (activeEntities.has(edge.fromId) || activeEntities.has(edge.toId)
      || intent?.explicitEntityIds.includes(edge.fromId) || intent?.explicitEntityIds.includes(edge.toId))) {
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
  const rankingScores = isNext && request.nextOptions?.pprMode === 'none' && !fusionResult
    ? new Map(seedScores.map(score => [score.nodeId, score.fusedSeedScore]))
    : ppr;
  const prepareMs = Math.max(0, Number((performance.now() - prepareStart).toFixed(2)));
  return { chapters, events, spans, entities, filtered, edgesByNode, documents, queryEmbeddings, seedScores, seeds, ppr, rankingScores, bridgeFloors, bridgeEvents, bridgeIds, activeEntities, protectedEvents, protectedEdges, intent, fusionResult, prfResult, spanDirectScores, chapterDirectScores,
    temporalGraph: graph, perspectiveGraph, authoritativeOpenLoopIds, excludedItems, asOfFloor, indexCacheHit, prepareMs };
}

export type PreparedRecallCandidates = ReturnType<typeof prepareRecallCandidates>;

/** Select remote rerank inputs before applying the final Wire budget. */
export function selectRerankCandidates(graph: ProjectedGraph, request: RecallRequest, prepared?: PreparedRecallCandidates): Array<{ id: string; text: string }> {
  const { events, spans, rankingScores: ppr, bridgeIds, protectedEvents, fusionResult, spanDirectScores } = prepared ?? prepareRecallCandidates(graph, request);
  if (fusionResult?.suppressFarRecall) return [];
  const far = new Set(request.truncationPlan.farTruncatedFloorIds);
  if (fusionResult) {
    const candidates = [...events.values()]
      .filter(event => far.has(event.floorId) && !bridgeIds.has(event.id) && ((fusionResult.candidateMap.get(event.id)?.fusionScore ?? 0) > 0 || protectedEvents.has(event.id)))
      .sort((a, b) =>
        Number(protectedEvents.has(b.id)) - Number(protectedEvents.has(a.id))
        || (fusionResult.candidateMap.get(b.id)?.fusionScore ?? 0) - (fusionResult.candidateMap.get(a.id)?.fusionScore ?? 0)
        || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0)
        || b.salience - a.salience,
      )
      .slice(0, 32);
    return [
      ...candidates.map(event => ({ id: event.id, text: `${event.atom} ${event.causalNotes ?? ''} ${event.verbatimQuotes.join(' ')}` })),
      ...[...spans.values()]
        .filter(span => far.has(span.floorId) && !request.truncationPlan.bridgeFloorIds.includes(span.floorId) && ((spanDirectScores?.get(span.id) ?? 0) > 0 || (ppr.get(span.id) ?? 0) > 0))
        .sort((a, b) => ((spanDirectScores?.get(b.id) ?? 0) - (spanDirectScores?.get(a.id) ?? 0)) || ((ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0)))
        .map(span => ({ id: span.id, text: span.text })),
    ];
  }
  const candidates = [...events.values()]
    .filter(event => far.has(event.floorId) && !bridgeIds.has(event.id) && ((ppr.get(event.id) ?? 0) > 0 || protectedEvents.has(event.id)))
    .sort((a, b) => Number(protectedEvents.has(b.id)) - Number(protectedEvents.has(a.id)) || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0) || b.salience - a.salience)
    .slice(0, 32);
  return [
    ...candidates.map(event => ({ id: event.id, text: `${event.atom} ${event.causalNotes ?? ''} ${event.verbatimQuotes.join(' ')}` })),
    ...[...spans.values()].filter(span => far.has(span.floorId) && !request.truncationPlan.bridgeFloorIds.includes(span.floorId) && (ppr.get(span.id) ?? 0) > 0)
      .sort((a, b) => (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0)).map(span => ({ id: span.id, text: span.text })),
  ];
}

export function recall(graph: ProjectedGraph, request: RecallRequest, logger: DevLogger = devLogger, prepared?: PreparedRecallCandidates): RecallSnapshot {
  const recallStart = performance.now();
  const engine: 'next' | 'legacy' = request.engine === 'next' ? 'next' : 'legacy';
  const allowed = new Set(request.truncationPlan.truncatedFloorIds.filter(id => !request.truncationPlan.sentFloorIds.includes(id)));
  const queries = [...new Set((request.queries?.length ? request.queries : [request.queryText, ...request.recentTexts]).map(text => text.trim()).filter(Boolean))];
  const decision = request.decisionResult;
  const metadata = {
    usedDecision: Boolean(decision),
    ...(decision ? { decisionRationale: decision.rationale, decisionLatencyMs: decision.latencyMs } : {}),
    effectiveQueryText: queries.join('\n'), rewrittenQueries: request.rewrittenQueries ?? [],
    plannerEntityIds: request.plannerEntityIds ?? [], activeAnchorEntityIds: (request.activeEntityAnchors ?? []).map(anchor => anchor.entityId),
    usedQueryRewrite: request.usedQueryRewrite ?? false, usedRerank: request.rerankScores !== undefined,
    skipReason: (allowed.size === 0 ? 'no_truncated_floors' : request.truncationPlan.farTruncatedFloorIds.length === 0 ? 'bridge_only' : null) as RecallSnapshot['skipReason'],
  };
  if (!allowed.size) return {
    id: `recall_${Date.now()}_${hashJson([graph.chatId, request.queryText])}`, timestamp: Date.now(), chatId: graph.chatId,
    queryText: request.queryText, ...metadata,
    diagnostics: { engine, prepareMs: 0, encodeMs: 0, totalMs: Math.max(0, Number((performance.now() - recallStart).toFixed(2))) },
    usedEmbedding: false, usedQueryRewrite: false, usedRerank: false,
    truncationPlan: request.truncationPlan, totalCandidateCount: 0, seedScores: [], activatedChapterIds: [], activatedEntityIds: [], activatedEventIds: [], activatedEdgeIds: [], activatedSpanIds: [], bridgeEventIds: [], highlightedPaths: [], wireText: '', humanReadableSummary: '',
    tokenUsage: { totalBudget: request.budget.totalTokens, totalUsed: 0, bridgeUsed: 0, graphUsed: 0, quoteUsed: 0, headerUsed: 0 },
  };
  const preparedSupplied = prepared !== undefined;
  const resolvedPrepared = prepared ?? prepareRecallCandidates(graph, request);
  const { chapters, events, spans, entities, filtered, edgesByNode, documents, queryEmbeddings, seeds, rankingScores: ppr, bridgeFloors, bridgeEvents, bridgeIds, activeEntities, protectedEvents: baseProtectedEvents, protectedEdges, seedScores: baseSeedScores, intent, fusionResult, spanDirectScores, chapterDirectScores,
    temporalGraph, perspectiveGraph, authoritativeOpenLoopIds, excludedItems: preparedExclusions, asOfFloor, indexCacheHit, prepareMs } = resolvedPrepared;
  if (request.engine === 'next') graph = temporalGraph;
  const excludedItems = [...preparedExclusions];
  const seedScores = baseSeedScores.map(score => ({ ...score, ...(request.rerankScores?.has(score.nodeId) ? { rerankScore: request.rerankScores.get(score.nodeId) } : {}) }));
  const farFloors = new Set(request.truncationPlan.farTruncatedFloorIds);
  const protectedEvents = new Set(baseProtectedEvents);
  const isFarEvent = (id: string) => events.has(id) && farFloors.has(events.get(id)!.floorId) && !bridgeIds.has(id) && !request.truncationPlan.bridgeFloorIds.includes(events.get(id)!.floorId);
  const decisionLoopSet = new Set((decision?.triggeredLoopIds ?? []).filter(id => isFarEvent(id) && (request.engine === 'next' ? authoritativeOpenLoopIds.has(id) : events.get(id)?.openLoop?.status === 'open')));
  const decisionEventSet = new Set([...decisionLoopSet, ...(decision?.selectedEventIds ?? []).filter(isFarEvent)]);
  const decisionChapterSet = new Set((decision?.selectedChapterIds ?? []).filter(id => chapters.some(c => c.id === id && farFloors.has(c.floorEnd))));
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
  const useMmr = request.engine === 'next' && (request.nextOptions?.useMmr ?? true) && !hasSelection;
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
  const addEdge = (edge: GraphEdge) => {
    if (skipFar && (farFloors.has(edge.sourceFloor) || [edge.fromId, edge.toId].some(id => events.has(id) && !bridgeIds.has(id)))) return;
    if (hasSelection && [edge.fromId, edge.toId].some(isUnselectedFarEvent)) return;
    if (!chosenEdgeIds.has(edge.id)) { chosenEdges.push(edge); chosenEdgeIds.add(edge.id); }
  };
  const requiredKinds = new Set(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS', 'STATE']);
  if (request.engine === 'next') {
    const maxEdges = request.nextOptions?.maxClosureEdges ?? Math.min(64, Math.max(8, Math.floor(request.budget.totalTokens / 32)));
    if (!Number.isInteger(maxEdges) || maxEdges < 0) throw new RangeError('maxClosureEdges must be a non-negative integer');
    const initialEvents = new Set(eventIds);
    const mmrExcluded = new Set(useMmr ? sortedEvents.filter(event => !eventIds.has(event.id)).map(event => event.id) : []);
    const protectedIds = new Set(protectedEdges.map(edge => edge.id));
    const semanticKinds = new Set(['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS', ...requiredKinds]);
    const epistemicKinds = new Set(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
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
        : semanticKinds.has(edge.kind) && edge.kind !== 'STATE' ? 2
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
            && epistemicKinds.has(edge.kind)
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
  } else {
  for (const id of eventIds) for (const edge of edgesByNode.get(id) ?? []) addEdge(edge);
  const expanded = new Set<string>();
  const expand = (id: string) => {
    if (expanded.has(id)) return;
    expanded.add(id);
    for (const edge of edgesByNode.get(id) ?? []) if (events.has(id) ? requiredKinds.has(edge.kind) : edge.kind === 'STATE') addEdge(edge);
  };
  for (const id of chosenEntityIds) expand(id);
  for (const id of eventIds) expand(id);
  if (!skipFar) for (const edge of protectedEdges) addEdge(edge);
  // Visit each endpoint once, including mandatory context of causal endpoints.
  for (let cursor = 0; cursor < chosenEdges.length; cursor++) {
    for (const id of [chosenEdges[cursor].fromId, chosenEdges[cursor].toId]) {
      if (entities.has(id)) { chosenEntityIds.add(id); expand(id); }
      const event = events.get(id);
      if (!event || eventIds.has(id)) continue;
      rankedEvents.push(event); eventIds.add(id); expand(id);
      for (const entityId of [...event.actorIds, ...event.targetIds]) { chosenEntityIds.add(entityId); expand(entityId); }
    }
  }
  }
  const selectedEvents = [...decisionEventSet].map(id => events.get(id)!);
  const selectedFloors = new Set(selectedEvents.map(e => e.floorId));
  const selectedEntities = new Set(selectedEvents.flatMap(e => [...e.actorIds, ...e.targetIds]));
  const alignedSpan = (s: { floorId: number; entityIds: string[]; eventIds: string[] }) =>
    s.eventIds.length > 0
      ? s.eventIds.some(id => decisionEventSet.has(id))
      : (selectedFloors.has(s.floorId) || s.entityIds.some(id => selectedEntities.has(id)));
  const rankedSpans = [...spans.values()].filter(s => {
    if (!farFloors.has(s.floorId)) return (ppr.get(s.id) ?? 0) > 0 && passesRerank(s.id, s.floorId);
    if (skipFar) return false;
    if (hasSelection) return decisionEventSet.size > 0 && alignedSpan(s);
    if (fusionResult) return (((spanDirectScores?.get(s.id) ?? 0) > 0) || (ppr.get(s.id) ?? 0) > 0) && passesRerank(s.id, s.floorId);
    return (ppr.get(s.id) ?? 0) > 0 && passesRerank(s.id, s.floorId);
  }).sort((a, b) => {
    if (fusionResult && !request.rerankScores) {
      const directDiff = (spanDirectScores?.get(b.id) ?? 0) - (spanDirectScores?.get(a.id) ?? 0);
      if (Math.abs(directDiff) > 1e-6) return directDiff;
    }
    const rankDiff = rank(b.id, b.floorId) - rank(a.id, a.floorId);
    if (Math.abs(rankDiff) > 1e-12) return rankDiff;
    return (spanDirectScores?.get(b.id) ?? 0) - (spanDirectScores?.get(a.id) ?? 0);
  });
  const quotes = [...new Map([...rankedEvents, ...bridgeEvents].flatMap(e => e.verbatimQuotes.map(text => ({ floorId: e.floorId, text }))).concat(rankedSpans.map(s => ({ floorId: s.floorId, speaker: s.speaker, text: s.text }))).map(q => [`${q.floorId}:${q.text}`, q])).values()];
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
    recalledEvents: rankedEvents, edges: chosenEdges, spans: rankedSpans, verbatimQuotes: quotes, protectedEvents, protectedEdges, asOfFloor,
  };
  const perspective = request.engine === 'next' && request.nextOptions?.perspective
    ? (request.nextOptions.perspective.mode === 'character' || request.nextOptions.useEpistemic !== false
      ? request.nextOptions.perspective
      : undefined)
    : undefined;
  // Without an explicit perspective, no highlights are serialized.
  const view = perspective
    ? filterByPerspective(perspectiveGraph, perspective, injection) : injection;
  if ('excludedItems' in view) excludedItems.push(...view.excludedItems);
  const candidateScores = new Map<string, number>();
  let hierarchyPlan: ReturnType<typeof coordinateHierarchy> | undefined;
  let wireProtectedEvents: Set<string> | undefined;
  let wireProtectedEdges: Set<string> | undefined;
  if (request.engine === 'next') {
    const wireEvents = [...view.bridgeEvents!, ...view.recalledEvents!];
    const eventPeak = Math.max(Number.EPSILON, ...wireEvents.map(event => rank(event.id, event.floorId)));
    const chapterPeak = Math.max(Number.EPSILON, ...(view.chapters ?? []).map(chapter =>
      chapterDirectScores?.get(chapter.id) ?? ppr.get(chapter.id) ?? 0));
    const spanPeak = Math.max(Number.EPSILON, ...(view.spans ?? []).map(span => spanDirectScores?.get(span.id) ?? ppr.get(span.id) ?? 0));
    for (const event of wireEvents) candidateScores.set(event.id, Math.max(
      decisionEventSet.has(event.id) ? 1 : 0,
      rank(event.id, event.floorId) / eventPeak,
    ));
    for (const chapter of view.chapters ?? []) candidateScores.set(chapter.id, Math.max(
      decisionChapterSet.has(chapter.id) ? 1 : 0,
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
      protectedEdges.some(protectedEdge => protectedEdge.id === edge.id) ? 1 : 0,
    ) * 0.7);
    for (const event of wireEvents) for (const text of event.verbatimQuotes) candidateScores.set(
      `quote:${event.floorId}:${text}`, (candidateScores.get(event.id) ?? 0) * 0.6,
    );
    for (const span of view.spans ?? []) {
      const id = `quote:${span.floorId}:${span.text}`;
      candidateScores.set(id, Math.max(candidateScores.get(id) ?? 0,
        span.eventIds.some(id => decisionEventSet.has(id)) ? 1 : 0,
        (spanDirectScores?.get(span.id) ?? ppr.get(span.id) ?? 0) / spanPeak));
    }
    wireProtectedEvents = new Set([...protectedEvents, ...decisionEventSet]);
    const coreEvent = view.recalledEvents?.find(event => (candidateScores.get(event.id) ?? 0) > 0);
    if (coreEvent && !skipFar && intent?.primary !== 'overview') wireProtectedEvents.add(coreEvent.id);
    wireProtectedEdges = new Set(protectedEdges.map(edge => edge.id));
    if (request.nextOptions?.useHierarchy !== false && intent) {
      const directEventIds = new Set(seedScores.filter(score => score.nodeType === 'event'
        && (score.lexicalScore >= 0.75 || score.vectorScore >= 0.85)).map(score => score.nodeId));
      const epistemicEventIds = new Set((view.edges ?? []).filter(edge =>
        ['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'].includes(edge.kind))
        .flatMap(edge => [edge.fromId, edge.toId]));
      hierarchyPlan = coordinateHierarchy({ intent, events: wireEvents, chapters: view.chapters ?? [],
        spans: view.spans, timeline: graph.timeline, candidateScores,
        protectedEventIds: wireProtectedEvents, directEventIds, epistemicEventIds });
    }
  }
  const wireSentFloors = asOfFloor === undefined
    ? request.truncationPlan.sentFloorIds
    : request.truncationPlan.sentFloorIds.filter(floorId => floorId <= asOfFloor);
  const encodeStart = performance.now();
  const wire = encodeWire({ timeline: graph.timeline, chapters: view.chapters, sentFloorIds: wireSentFloors, truncatedFloorIds: [...allowed], entities: view.entities!, bridgeEvents: view.bridgeEvents!, recalledEvents: view.recalledEvents!, edges: view.edges!, verbatimQuotes: view.verbatimQuotes!, budget: request.budget,
    ...(request.engine === 'next' ? { budgetMode: request.nextOptions?.budgetMode ?? 'marginal',
      candidateScores, protectedEventIds: wireProtectedEvents, protectedEdgeIds: wireProtectedEdges,
      intent, hierarchyPlan } : {}),
    ...(perspective ? { perspective, epistemicHighlights: 'epistemicHighlights' in view ? view.epistemicHighlights : undefined } : {}) });
  const encodeMs = Math.max(0, Number((performance.now() - encodeStart).toFixed(2)));
  logger.log('info', 'recall', '混合召回与 Wire 编码完成', { sent: request.truncationPlan.sentFloorIds, truncated: [...allowed], bridge: bridgeFloors, far: [...allowed].filter(id => !bridgeFloors.includes(id)), embeddingUsed: seedScores.some(s => s.vectorScore > 0), bm25Seeds: seedScores.filter(s => s.lexicalScore > 0).length, pprSeeds: seeds.size, activatedEvents: wire.includedBridgeEventIds.length + wire.includedRecalledEventIds.length, tokens: wire.tokenUsage });
  const activatedEdges = new Set(wire.includedEdgeIds);
  const includedEventIds = new Set([...wire.includedBridgeEventIds, ...wire.includedRecalledEventIds]);
  const human = [...includedEventIds].map(id => { const event = events.get(id)!; const clock = graph.timeline?.active ? graph.timeline.floorClocks.get(event.floorId) : undefined; const time = clock?.spanLabel ?? clock?.label; return `第 ${event.floorId} 楼${time ? `（${time}）` : ''} · ${event.modality}：${event.atom}${event.causalNotes ? `（${event.causalNotes}）` : ''}`; });
  for (const edge of chosenEdges.filter(e => activatedEdges.has(e.id))) human.push(`${entities.get(edge.fromId)?.name ?? edge.fromId} → ${edge.kind} → ${entities.get(edge.toId)?.name ?? edge.toId}：${edge.label}${edge.invalidAtFloor === undefined ? '' : `（第 ${edge.invalidAtFloor} 楼起失效）`}`);
  const recallElapsedMs = performance.now() - recallStart;
  const diagnostics: RecallDiagnostics = {
    engine,
    indexCacheHit,
    prepareMs,
    encodeMs,
    totalMs: Math.max(0, Number((preparedSupplied ? prepareMs + recallElapsedMs : recallElapsedMs).toFixed(2))),
  };
  return { id: `recall_${Date.now()}_${hashJson([graph.chatId, request.queryText])}`, timestamp: Date.now(), chatId: graph.chatId, queryText: request.queryText, ...metadata, diagnostics,
    ...(wire.budgetDiagnostics ? { budgetDiagnostics: wire.budgetDiagnostics } : {}),
    ...(request.engine === 'next' ? { excludedItems: [...new Map(excludedItems.map(item => [`${item.nodeType}:${item.id}`, item])).values()].slice(0, 30) } : {}),
    usedEmbedding: documents.some(document => queryEmbeddings.some(vector => vector.length > 0 && document.embedding?.length === vector.length)), truncationPlan: { ...request.truncationPlan, bridgeFloorIds: bridgeFloors, farTruncatedFloorIds: [...allowed].filter(id => !bridgeFloors.includes(id)).sort((a, b) => a - b) }, totalCandidateCount: documents.length, seedScores: seedScores.sort((a, b) => (a.decisionRank ?? Infinity) - (b.decisionRank ?? Infinity)).slice(0, 60), activatedChapterIds: wire.includedChapterIds ?? [], activatedEntityIds: wire.includedEntityIds, activatedEventIds: [...includedEventIds], activatedEdgeIds: wire.includedEdgeIds, activatedSpanIds: (view.spans ?? []).filter(s => wire.wireText.includes(JSON.stringify(s.text))).map(s => s.id), bridgeEventIds: wire.includedBridgeEventIds, highlightedPaths: chosenEdges.filter(e => activatedEdges.has(e.id)).map(e => ({ edgeId: e.id, fromId: e.fromId, toId: e.toId, kind: e.kind, label: e.label, score: Math.max(ppr.get(e.fromId) ?? 0, ppr.get(e.toId) ?? 0) })), wireText: wire.wireText, humanReadableSummary: human.join('\n'), tokenUsage: wire.tokenUsage };
}

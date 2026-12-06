import type { ProjectedGraph } from '../types/graph';
import type { RecallRequest, RecallSeedScore, RecallSnapshot } from '../types/recall';
import { BM25Index, cosineSimilarity } from './bm25';
import { buildAdjacency, personalizedPageRank } from './ppr';
import { encodeWire } from './wireEncoder';
import { hashJson } from './hash';
import { devLogger, type DevLogger } from './devLogger';

function scoreRecallCandidates(graph: ProjectedGraph, request: RecallRequest) {
  const allowed = new Set(request.truncationPlan.truncatedFloorIds.filter(id => !request.truncationPlan.sentFloorIds.includes(id)));
  const queries = [...new Set((request.queries?.length ? request.queries : [request.queryText, ...request.recentTexts]).map(text => text.trim()).filter(Boolean))];
  const sent = new Set(request.truncationPlan.sentFloorIds);
  const events = new Map([...graph.events].filter(([, e]) => allowed.has(e.floorId)).map(([id, e]) => {
    if (e.openLoop?.resolvedAtFloor !== undefined && sent.has(e.openLoop.resolvedAtFloor)) {
      const { resolvedAtFloor: _, ...loop } = e.openLoop;
      return [id, { ...e, openLoop: { ...loop, status: 'open' as const } }];
    }
    return [id, e];
  }));
  const spans = new Map([...graph.spans].filter(([, s]) => allowed.has(s.floorId)));
  const entityIds = new Set([...events.values()].flatMap(e => [...e.actorIds, ...e.targetIds]).concat([...spans.values()].flatMap(s => s.entityIds)));
  const validEdges = [...graph.edges.values()].filter(e => allowed.has(e.sourceFloor)).map(e => {
    if (e.invalidAtFloor !== undefined && sent.has(e.invalidAtFloor)) { const { invalidAtFloor: _, ...historical } = e; return historical; }
    return e;
  });
  for (const edge of validEdges) for (const id of [edge.fromId, edge.toId]) if (graph.entities.has(id) && graph.entities.get(id)!.firstFloor <= edge.sourceFloor) entityIds.add(id);
  const entities = new Map([...graph.entities].filter(([id, entity]) => entityIds.has(id) && entity.firstFloor <= Math.max(-1, ...allowed)));
  const exists = (id: string) => entities.has(id) || events.has(id);
  const filtered: ProjectedGraph = { ...graph, entities, events, spans, edges: new Map(validEdges.filter(e => exists(e.fromId) && exists(e.toId)).map(e => [e.id, e])) };
  const documents = [
    ...[...entities.values()].map(e => ({ id: e.id, text: `${e.name} ${e.aliases.join(' ')} ${e.summary}`, names: [e.name, ...e.aliases], type: 'entity' as const, embedding: e.embedding })),
    ...[...events.values()].map(e => ({ id: e.id, text: `${e.atom} ${e.causalNotes ?? ''} ${e.sceneTag ?? ''} ${e.storyTime ?? ''} ${e.verbatimQuotes.join(' ')}`, names: [] as string[], type: 'event' as const, embedding: e.embedding })),
    ...[...spans.values()].map(s => ({ id: s.id, text: s.text, names: [] as string[], type: 'span' as const, embedding: s.embedding })),
  ];
  const lexical = new Map<string, number>();
  const index = new BM25Index(documents);
  for (const query of queries) for (const [id, score] of index.search(query)) lexical.set(id, Math.max(lexical.get(id) ?? 0, score));
  const lexicalMax = Math.max(1, ...lexical.values());
  const queryEmbeddings = request.queryEmbeddings?.length ? request.queryEmbeddings : request.queryEmbedding ? [request.queryEmbedding] : [];
  const anchors = new Map<string, number>();
  for (const { entityId, weight } of request.activeEntityAnchors ?? []) if (entities.has(entityId) && Number.isFinite(weight) && weight > 0) anchors.set(entityId, Math.max(anchors.get(entityId) ?? 0, weight));
  for (const id of request.plannerEntityIds ?? []) if (entities.has(id)) anchors.set(id, Math.max(anchors.get(id) ?? 0, 1));
  for (const id of request.plannerLoopIds ?? []) if (events.get(id)?.openLoop?.status === 'open') anchors.set(id, 1);
  const seedScores: RecallSeedScore[] = documents.map(document => {
    const lexicalScore = (lexical.get(document.id) ?? 0) / lexicalMax;
    const vectors = queryEmbeddings.filter(vector => vector.length > 0 && vector.length === document.embedding?.length);
    const hasVector = vectors.length > 0;
    const vectorScore = hasVector ? Math.max(0, ...vectors.map(vector => cosineSimilarity(vector, document.embedding!))) : 0;
    return { nodeId: document.id, nodeType: document.type, lexicalScore, vectorScore, fusedSeedScore: hasVector ? 0.35 * lexicalScore + 0.65 * vectorScore : lexicalScore, pprScore: 0,
      ...(anchors.has(document.id) ? { anchorScore: anchors.get(document.id) } : {}),
      ...(request.rerankScores?.has(document.id) ? { rerankScore: request.rerankScores.get(document.id) } : {}),
    };
  });
  const seeds = new Map<string, number>();
  for (const type of ['entity', 'event', 'span'] as const) {
    const group = seedScores.filter(score => score.nodeType === type && score.fusedSeedScore > 0).sort((a, b) => b.fusedSeedScore - a.fusedSeedScore).slice(0, 8);
    const total = group.reduce((sum, score) => sum + score.fusedSeedScore, 0) || 1;
    for (const score of group) seeds.set(score.nodeId, score.fusedSeedScore / total);
  }
  // Anchor mass is normalized independently from each lexical/vector document group.
  const anchorTotal = [...anchors.values()].reduce((sum, score) => sum + score, 0) || 1;
  for (const [id, weight] of anchors) seeds.set(id, (seeds.get(id) ?? 0) + weight / anchorTotal);
  const ppr = personalizedPageRank(buildAdjacency(filtered), seeds);
  for (const score of seedScores) score.pprScore = ppr.get(score.nodeId) ?? 0;
  seedScores.sort((a, b) => b.pprScore - a.pprScore || b.fusedSeedScore - a.fusedSeedScore);
  const bridgeFloors = request.budget.bridgeMaxFloors <= 0 ? [] : request.truncationPlan.bridgeFloorIds.filter(id => allowed.has(id));
  const bridgeEvents = [...events.values()].filter(e => bridgeFloors.includes(e.floorId)).sort((a, b) => a.floorId - b.floorId);
  const bridgeIds = new Set(bridgeEvents.map(e => e.id));
  const activeEntities = new Set([...anchors.keys()].filter(id => entities.has(id)));
  const gapKinds = new Set(['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
  const protectedEvents = new Set((request.plannerLoopIds ?? []).filter(id => events.get(id)?.openLoop?.status === 'open'));
  for (const event of events.values()) if (event.openLoop?.status === 'open' && [...event.actorIds, ...event.targetIds].some(id => activeEntities.has(id))) protectedEvents.add(event.id);
  const protectedEdges = [...filtered.edges.values()].filter(edge => edge.invalidAtFloor === undefined && (edge.kind === 'STATE' || gapKinds.has(edge.kind)) && (activeEntities.has(edge.fromId) || activeEntities.has(edge.toId)));
  for (const edge of filtered.edges.values()) {
    if (edge.invalidAtFloor !== undefined) continue;
    if (activeEntities.has(edge.fromId) && (gapKinds.has(edge.kind) || events.get(edge.toId)?.openLoop?.status === 'open')) protectedEvents.add(edge.toId);
    if (activeEntities.has(edge.toId) && (gapKinds.has(edge.kind) || events.get(edge.fromId)?.openLoop?.status === 'open')) protectedEvents.add(edge.fromId);
  }
  for (const edge of protectedEdges) for (const id of [edge.fromId, edge.toId]) if (events.has(id)) protectedEvents.add(id);
  return { events, spans, entities, filtered, documents, queryEmbeddings, seedScores, seeds, ppr, bridgeFloors, bridgeEvents, bridgeIds, activeEntities, protectedEvents, protectedEdges };
}

/** Select remote rerank inputs before applying the final Wire budget. */
export function selectRerankCandidates(graph: ProjectedGraph, request: RecallRequest): Array<{ id: string; text: string }> {
  const { events, spans, ppr, bridgeIds, protectedEvents } = scoreRecallCandidates(graph, request);
  const far = new Set(request.truncationPlan.farTruncatedFloorIds);
  const candidates = [...events.values()]
    .filter(event => far.has(event.floorId) && !bridgeIds.has(event.id) && ((ppr.get(event.id) ?? 0) > 0 || protectedEvents.has(event.id)))
    .sort((a, b) => Number(protectedEvents.has(b.id)) - Number(protectedEvents.has(a.id)) || (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0) || b.salience - a.salience)
    .slice(0, 32);
  return [
    ...candidates.map(event => ({ id: event.id, text: `${event.atom} ${event.causalNotes ?? ''} ${event.storyTime ?? ''} ${event.verbatimQuotes.join(' ')}` })),
    ...[...spans.values()].filter(span => far.has(span.floorId) && !request.truncationPlan.bridgeFloorIds.includes(span.floorId) && (ppr.get(span.id) ?? 0) > 0)
      .sort((a, b) => (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0)).map(span => ({ id: span.id, text: span.text })),
  ];
}

export function recall(graph: ProjectedGraph, request: RecallRequest, logger: DevLogger = devLogger): RecallSnapshot {
  const allowed = new Set(request.truncationPlan.truncatedFloorIds.filter(id => !request.truncationPlan.sentFloorIds.includes(id)));
  const queries = [...new Set((request.queries?.length ? request.queries : [request.queryText, ...request.recentTexts]).map(text => text.trim()).filter(Boolean))];
  const metadata = {
    effectiveQueryText: queries.join('\n'), rewrittenQueries: request.rewrittenQueries ?? [],
    plannerEntityIds: request.plannerEntityIds ?? [], activeAnchorEntityIds: (request.activeEntityAnchors ?? []).map(anchor => anchor.entityId),
    usedQueryRewrite: request.usedQueryRewrite ?? false, usedRerank: request.rerankScores !== undefined,
    skipReason: (allowed.size === 0 ? 'no_truncated_floors' : request.truncationPlan.farTruncatedFloorIds.length === 0 ? 'bridge_only' : null) as RecallSnapshot['skipReason'],
  };
  if (!allowed.size) return {
    id: `recall_${Date.now()}_${hashJson([graph.chatId, request.queryText])}`, timestamp: Date.now(), chatId: graph.chatId,
    queryText: request.queryText, ...metadata, usedEmbedding: false, usedQueryRewrite: false, usedRerank: false,
    truncationPlan: request.truncationPlan, totalCandidateCount: 0, seedScores: [], activatedEntityIds: [], activatedEventIds: [], activatedEdgeIds: [], activatedSpanIds: [], bridgeEventIds: [], highlightedPaths: [], wireText: '', humanReadableSummary: '',
    tokenUsage: { totalBudget: request.budget.totalTokens, totalUsed: 0, bridgeUsed: 0, graphUsed: 0, quoteUsed: 0, headerUsed: 0 },
  };
  const { events, spans, entities, filtered, documents, queryEmbeddings, seedScores, seeds, ppr, bridgeFloors, bridgeEvents, bridgeIds, activeEntities, protectedEvents, protectedEdges } = scoreRecallCandidates(graph, request);
  const farFloors = new Set(request.truncationPlan.farTruncatedFloorIds);
  const threshold = request.rerankThreshold ?? 0.15;
  const passesRerank = (id: string, floorId: number) => !request.rerankScores || !farFloors.has(floorId) || protectedEvents.has(id) || (request.rerankScores.get(id) ?? 0) >= threshold;
  const maxPpr = Math.max(Number.EPSILON, ...ppr.values());
  const rank = (id: string, floorId: number) => request.rerankScores && farFloors.has(floorId) ? 0.7 * (request.rerankScores.get(id) ?? 0) + 0.3 * (ppr.get(id) ?? 0) / maxPpr : (ppr.get(id) ?? 0);
  const rankedEvents = [...events.values()].filter(e => !bridgeIds.has(e.id) && ((ppr.get(e.id) ?? 0) > 0 || protectedEvents.has(e.id)) && passesRerank(e.id, e.floorId)).sort((a, b) => Number(protectedEvents.has(b.id)) - Number(protectedEvents.has(a.id)) || rank(b.id, b.floorId) - rank(a.id, a.floorId) || b.salience - a.salience).slice(0, 32);
  const eventIds = new Set([...bridgeIds, ...rankedEvents.map(e => e.id)]);
  const chosenEntityIds = new Set([...activeEntities, ...[...bridgeEvents, ...rankedEvents].flatMap(e => [...e.actorIds, ...e.targetIds])]);
  const chosenEdges = [...filtered.edges.values()].filter(e => eventIds.has(e.fromId) || eventIds.has(e.toId) || (e.kind === 'STATE' && (chosenEntityIds.has(e.fromId) || chosenEntityIds.has(e.toId))) || protectedEdges.includes(e));
  const chosenEdgeIds = new Set(chosenEdges.map(edge => edge.id));
  const requiredKinds = new Set(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS', 'STATE']);
  // Newly introduced causal endpoints need the same mandatory context as ranked events.
  for (let cursor = 0; cursor < chosenEdges.length; cursor++) {
    for (const id of [chosenEdges[cursor].fromId, chosenEdges[cursor].toId]) {
      if (entities.has(id)) chosenEntityIds.add(id);
      const event = events.get(id);
      if (!event || eventIds.has(id)) continue;
      rankedEvents.push(event); eventIds.add(id);
      for (const entityId of [...event.actorIds, ...event.targetIds]) chosenEntityIds.add(entityId);
    }
    for (const edge of filtered.edges.values()) {
      if (chosenEdgeIds.has(edge.id) || !requiredKinds.has(edge.kind)) continue;
      if (eventIds.has(edge.fromId) || eventIds.has(edge.toId) || (edge.kind === 'STATE' && (chosenEntityIds.has(edge.fromId) || chosenEntityIds.has(edge.toId)))) {
        chosenEdges.push(edge); chosenEdgeIds.add(edge.id);
      }
    }
  }
  const rankedSpans = [...spans.values()].filter(s => (ppr.get(s.id) ?? 0) > 0 && passesRerank(s.id, s.floorId)).sort((a, b) => rank(b.id, b.floorId) - rank(a.id, a.floorId));
  const quotes = [...new Map([...rankedEvents, ...bridgeEvents].flatMap(e => e.verbatimQuotes.map(text => ({ floorId: e.floorId, text }))).concat(rankedSpans.map(s => ({ floorId: s.floorId, speaker: s.speaker, text: s.text }))).map(q => [`${q.floorId}:${q.text}`, q])).values()];
  const wire = encodeWire({ sentFloorIds: request.truncationPlan.sentFloorIds, truncatedFloorIds: [...allowed], entities: [...entities.values()].filter(e => chosenEntityIds.has(e.id)), bridgeEvents, recalledEvents: rankedEvents, edges: chosenEdges, verbatimQuotes: quotes, budget: request.budget });
  logger.log('info', 'recall', '混合召回与 Wire 编码完成', { sent: request.truncationPlan.sentFloorIds, truncated: [...allowed], bridge: bridgeFloors, far: [...allowed].filter(id => !bridgeFloors.includes(id)), embeddingUsed: seedScores.some(s => s.vectorScore > 0), bm25Seeds: seedScores.filter(s => s.lexicalScore > 0).length, pprSeeds: seeds.size, activatedEvents: wire.includedBridgeEventIds.length + wire.includedRecalledEventIds.length, tokens: wire.tokenUsage });
  const activatedEdges = new Set(wire.includedEdgeIds);
  const includedEventIds = new Set([...wire.includedBridgeEventIds, ...wire.includedRecalledEventIds]);
  const human = [...includedEventIds].map(id => { const event = events.get(id)!; return `第 ${event.floorId} 楼${event.storyTime ? `（${event.storyTime}）` : ''} · ${event.modality}：${event.atom}${event.causalNotes ? `（${event.causalNotes}）` : ''}`; });
  for (const edge of chosenEdges.filter(e => activatedEdges.has(e.id))) human.push(`${entities.get(edge.fromId)?.name ?? edge.fromId} → ${edge.kind} → ${entities.get(edge.toId)?.name ?? edge.toId}：${edge.label}${edge.invalidAtFloor === undefined ? '' : `（第 ${edge.invalidAtFloor} 楼起失效）`}`);
  return { id: `recall_${Date.now()}_${hashJson([graph.chatId, request.queryText])}`, timestamp: Date.now(), chatId: graph.chatId, queryText: request.queryText, ...metadata, usedEmbedding: documents.some(document => queryEmbeddings.some(vector => vector.length > 0 && document.embedding?.length === vector.length)), truncationPlan: { ...request.truncationPlan, bridgeFloorIds: bridgeFloors, farTruncatedFloorIds: [...allowed].filter(id => !bridgeFloors.includes(id)).sort((a, b) => a - b) }, totalCandidateCount: documents.length, seedScores: seedScores.length > 60 ? seedScores.slice(0, 60) : seedScores, activatedEntityIds: wire.includedEntityIds, activatedEventIds: [...includedEventIds], activatedEdgeIds: wire.includedEdgeIds, activatedSpanIds: rankedSpans.filter(s => wire.wireText.includes(JSON.stringify(s.text))).map(s => s.id), bridgeEventIds: wire.includedBridgeEventIds, highlightedPaths: chosenEdges.filter(e => activatedEdges.has(e.id)).map(e => ({ edgeId: e.id, fromId: e.fromId, toId: e.toId, kind: e.kind, label: e.label, score: Math.max(ppr.get(e.fromId) ?? 0, ppr.get(e.toId) ?? 0) })), wireText: wire.wireText, humanReadableSummary: human.join('\n'), tokenUsage: wire.tokenUsage };
}

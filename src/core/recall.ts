import type { ProjectedGraph } from '../types/graph';
import type { RecallRequest, RecallSeedScore, RecallSnapshot } from '../types/recall';
import { BM25Index, cosineSimilarity } from './bm25';
import { buildAdjacency, personalizedPageRank } from './ppr';
import { encodeWire } from './wireEncoder';
import { hashJson } from './hash';
import { devLogger, type DevLogger } from './devLogger';

export function recall(graph: ProjectedGraph, request: RecallRequest, logger: DevLogger = devLogger): RecallSnapshot {
  const allowed = new Set(request.truncationPlan.truncatedFloorIds.filter(id => !request.truncationPlan.sentFloorIds.includes(id)));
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
    ...[...events.values()].map(e => ({ id: e.id, text: `${e.atom} ${e.causalNotes ?? ''} ${e.sceneTag ?? ''} ${e.verbatimQuotes.join(' ')}`, names: [] as string[], type: 'event' as const, embedding: e.embedding })),
    ...[...spans.values()].map(s => ({ id: s.id, text: s.text, names: [] as string[], type: 'span' as const, embedding: s.embedding })),
  ];
  const query = [request.queryText, ...request.recentTexts.slice(-2)].join('\n');
  const lexical = new BM25Index(documents).search(query);
  const lexicalMax = Math.max(1, ...lexical.values());
  const seedScores: RecallSeedScore[] = documents.map(document => {
    const lexicalScore = (lexical.get(document.id) ?? 0) / lexicalMax;
    const hasVector = !!request.queryEmbedding && !!document.embedding && request.queryEmbedding.length === document.embedding.length;
    const vectorScore = hasVector ? Math.max(0, cosineSimilarity(request.queryEmbedding!, document.embedding!)) : 0;
    return { nodeId: document.id, nodeType: document.type, lexicalScore, vectorScore, fusedSeedScore: hasVector ? 0.35 * lexicalScore + 0.65 * vectorScore : lexicalScore, pprScore: 0 };
  });
  const seeds = new Map<string, number>();
  for (const type of ['entity', 'event', 'span'] as const) {
    const group = seedScores.filter(score => score.nodeType === type && score.fusedSeedScore > 0).sort((a, b) => b.fusedSeedScore - a.fusedSeedScore).slice(0, 8);
    const total = group.reduce((sum, score) => sum + score.fusedSeedScore, 0) || 1;
    for (const score of group) seeds.set(score.nodeId, score.fusedSeedScore / total);
  }
  const ppr = personalizedPageRank(buildAdjacency(filtered), seeds);
  for (const score of seedScores) score.pprScore = ppr.get(score.nodeId) ?? 0;
  seedScores.sort((a, b) => b.pprScore - a.pprScore || b.fusedSeedScore - a.fusedSeedScore);
  const bridgeFloors = request.budget.bridgeMaxFloors <= 0 ? [] : request.truncationPlan.bridgeFloorIds.filter(id => allowed.has(id));
  const bridgeEvents = [...events.values()].filter(e => bridgeFloors.includes(e.floorId)).sort((a, b) => a.floorId - b.floorId);
  const bridgeIds = new Set(bridgeEvents.map(e => e.id));
  const rankedEvents = [...events.values()].filter(e => !bridgeIds.has(e.id) && (ppr.get(e.id) ?? 0) > 0).sort((a, b) => (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0) || b.salience - a.salience).slice(0, 32);
  const eventIds = new Set([...bridgeIds, ...rankedEvents.map(e => e.id)]);
  const chosenEntityIds = new Set([...bridgeEvents, ...rankedEvents].flatMap(e => [...e.actorIds, ...e.targetIds]));
  const chosenEdges = [...filtered.edges.values()].filter(e => eventIds.has(e.fromId) || eventIds.has(e.toId) || (e.kind === 'STATE' && (chosenEntityIds.has(e.fromId) || chosenEntityIds.has(e.toId))));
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
  const rankedSpans = [...spans.values()].filter(s => (ppr.get(s.id) ?? 0) > 0).sort((a, b) => (ppr.get(b.id) ?? 0) - (ppr.get(a.id) ?? 0));
  const quotes = [...new Map([...rankedEvents, ...bridgeEvents].flatMap(e => e.verbatimQuotes.map(text => ({ floorId: e.floorId, text }))).concat(rankedSpans.map(s => ({ floorId: s.floorId, speaker: s.speaker, text: s.text }))).map(q => [`${q.floorId}:${q.text}`, q])).values()];
  const wire = encodeWire({ sentFloorIds: request.truncationPlan.sentFloorIds, truncatedFloorIds: [...allowed], entities: [...entities.values()].filter(e => chosenEntityIds.has(e.id)), bridgeEvents, recalledEvents: rankedEvents, edges: chosenEdges, verbatimQuotes: quotes, budget: request.budget });
  logger.log('info', 'recall', '混合召回与 Wire 编码完成', { sent: request.truncationPlan.sentFloorIds, truncated: [...allowed], bridge: bridgeFloors, far: [...allowed].filter(id => !bridgeFloors.includes(id)), embeddingUsed: seedScores.some(s => s.vectorScore > 0), bm25Seeds: seedScores.filter(s => s.lexicalScore > 0).length, pprSeeds: seeds.size, activatedEvents: wire.includedBridgeEventIds.length + wire.includedRecalledEventIds.length, tokens: wire.tokenUsage });
  const activatedEdges = new Set(wire.includedEdgeIds);
  const includedEventIds = new Set([...wire.includedBridgeEventIds, ...wire.includedRecalledEventIds]);
  const human = [...includedEventIds].map(id => { const event = events.get(id)!; return `第 ${event.floorId} 楼 · ${event.modality}：${event.atom}${event.causalNotes ? `（${event.causalNotes}）` : ''}`; });
  for (const edge of chosenEdges.filter(e => activatedEdges.has(e.id))) human.push(`${entities.get(edge.fromId)?.name ?? edge.fromId} → ${edge.kind} → ${entities.get(edge.toId)?.name ?? edge.toId}：${edge.label}${edge.invalidAtFloor === undefined ? '' : `（第 ${edge.invalidAtFloor} 楼起失效）`}`);
  return { id: `recall_${Date.now()}_${hashJson([graph.chatId, request.queryText])}`, timestamp: Date.now(), chatId: graph.chatId, queryText: request.queryText, usedEmbedding: seedScores.some(s => !!request.queryEmbedding && documents.find(d => d.id === s.nodeId)?.embedding?.length === request.queryEmbedding.length), truncationPlan: { ...request.truncationPlan, bridgeFloorIds: bridgeFloors, farTruncatedFloorIds: [...allowed].filter(id => !bridgeFloors.includes(id)).sort((a, b) => a - b) }, seedScores, activatedEntityIds: wire.includedEntityIds, activatedEventIds: [...includedEventIds], activatedEdgeIds: wire.includedEdgeIds, activatedSpanIds: rankedSpans.filter(s => wire.wireText.includes(JSON.stringify(s.text))).map(s => s.id), bridgeEventIds: wire.includedBridgeEventIds, highlightedPaths: chosenEdges.filter(e => activatedEdges.has(e.id)).map(e => ({ edgeId: e.id, fromId: e.fromId, toId: e.toId, kind: e.kind, label: e.label, score: Math.max(ppr.get(e.fromId) ?? 0, ppr.get(e.toId) ?? 0) })), wireText: wire.wireText, humanReadableSummary: human.join('\n'), tokenUsage: wire.tokenUsage };
}

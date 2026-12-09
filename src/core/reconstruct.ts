/**
 * Bounded deterministic secondary reconstruction & local PRF for MemoGraph Next (WP5 experimental).
 *
 * Safeguards:
 * - Strictly forbidden on `low_info` intent or when `suppressFarRecall` is true.
 * - Triggers ONLY when strong initial seeds exist AND an evidence gap is detected.
 * - Executes AT MOST 1 round of local re-retrieval + bounded fact-edge path expansion (depth 2–3).
 * - Avoids invalidated non-historical edges and suppresses high-frequency hub entities.
 * - Records full provenance (`parentSeedId`, `edgeKind`, `depth`, `reason`) per expanded event.
 * - No-gain rollback guardrail: automatically rolls back to an empty expansion (leaving first-round
 *   results completely untouched) when expansion fails to add significant novel coverage.
 * - Zero LLM / network calls; strictly read-only on `ProjectedGraph`.
 */

import type { EventNode, GraphEdge, ProjectedGraph } from '../types/graph';
import type { RecallIntent } from '../types/recall';
import type { DirectChannelBundle, EventFusionResult } from './rankFusion';
import type { RetrievalIndex } from './retrievalIndex';
import { normalizeForIndex, tokenizeText } from './tokenizer';

export const DEFAULT_PRF_MAX_DEPTH = 2;
export const MAX_PRF_ROUNDS = 1;

const DEFAULT_TOP_K_WINDOW = 8;
const DEFAULT_MAX_SEEDS = 5;
const DEFAULT_MAX_EXPANDED = 8;
const DEFAULT_HUB_DEGREE_THRESHOLD = 12;
const DEFAULT_HUB_DF_RATIO = 0.45;
const DEFAULT_MIN_ITEM_SCORE = 0.25;
const DEFAULT_MIN_GAIN_SCORE = 0.35;

export type ReconstructEdgeKind = GraphEdge['kind'] | 'PARTICIPANT_BRIDGE' | 'PRF_LEXICAL';

export interface ReconstructedEvidenceItem {
  readonly eventId: string;
  readonly score: number;
  readonly parentSeedId: string;
  readonly edgeKind: ReconstructEdgeKind;
  readonly edgeId?: string;
  readonly depth: number;
  readonly reason: string;
}

export interface ReconstructInput {
  graph: ProjectedGraph;
  intent: RecallIntent;
  retrievalIndex: RetrievalIndex;
  initialFusion: EventFusionResult;
  directChannels: DirectChannelBundle;
  queryText: string;
  suppressFarRecall?: boolean;
  /** Maximum path expansion depth (validated integer in [1, 3], default 2). */
  maxDepth?: number;
  /** Initial top-K window used to judge novelty and coverage gaps (default 8). */
  topKWindow?: number;
  /** Maximum number of strong seeds expanded (default 5). */
  maxSeeds?: number;
  /** Maximum number of reconstructed events returned (default 8). */
  maxExpanded?: number;
  /** Entity degree above which an entity is treated as a high-frequency hub (default 12). */
  hubDegreeThreshold?: number;
  /** Entity event-DF ratio above which an entity is suppressed as a hub (default 0.45). */
  hubDfRatio?: number;
  /** Minimum score for an individual expanded event to be retained (default 0.25). */
  minItemScore?: number;
  /** Minimum peak novel score required to avoid no-gain rollback (default 0.35). */
  minGainScore?: number;
}

export type ReconstructSkipReason =
  | 'suppressed_or_low_info'
  | 'no_strong_seed'
  | 'no_evidence_gap';

export type ReconstructRollbackReason =
  | 'no_candidates'
  | 'below_significance_threshold'
  | 'all_in_initial_top'
  | 'insufficient_coverage_gain';

export interface ReconstructResult {
  readonly triggered: boolean;
  readonly roundsExecuted: 0 | 1;
  readonly skipReason: ReconstructSkipReason | null;
  readonly rolledBack: boolean;
  readonly rollbackReason: ReconstructRollbackReason | null;
  readonly seedEventIds: readonly string[];
  readonly items: readonly ReconstructedEvidenceItem[];
  readonly scores: Map<string, number>;
}

const FACT_EDGE_BASE_WEIGHT: Record<GraphEdge['kind'], number> = {
  CAUSES: 1.0,
  ENABLES: 0.92,
  FULFILLS: 0.95,
  CONTRADICTS: 0.9,
  KNOWS: 0.82,
  UNAWARE_OF: 0.82,
  MISBELIEVES: 0.85,
  CONCEALS: 0.85,
  STATE: 0.72,
  SYNONYM: 0.55,
};

const CAUSAL_KINDS = new Set<GraphEdge['kind']>(['CAUSES', 'ENABLES', 'FULFILLS']);
const EPISTEMIC_KINDS = new Set<GraphEdge['kind']>(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
const RELATIONAL_INTENTS = new Set<RecallIntent['primary']>([
  'causal',
  'history',
  'epistemic',
  'state',
  'prospective',
]);

function isEdgeAllowed(edge: GraphEdge, isHistorical: boolean): boolean {
  if (edge.invalidAtFloor === undefined) return true;
  return isHistorical && edge.kind === 'STATE';
}

function emptySkipped(reason: ReconstructSkipReason): ReconstructResult {
  return {
    triggered: false,
    roundsExecuted: 0,
    skipReason: reason,
    rolledBack: false,
    rollbackReason: null,
    seedEventIds: [],
    items: [],
    scores: new Map(),
  };
}

function emptyRolledBack(
  seedEventIds: readonly string[],
  reason: ReconstructRollbackReason,
): ReconstructResult {
  return {
    triggered: true,
    roundsExecuted: 1,
    skipReason: null,
    rolledBack: true,
    rollbackReason: reason,
    seedEventIds,
    items: [],
    scores: new Map(),
  };
}

function selectStrongSeeds(
  initialFusion: EventFusionResult,
  direct: DirectChannelBundle,
  maxSeeds: number,
): Array<{ eventId: string; strength: number }> {
  const seeds: Array<{ eventId: string; strength: number }> = [];
  const topPeak = initialFusion.candidates[0]?.fusionScore ?? 0;
  if (topPeak <= 0) return seeds;

  for (const cand of initialFusion.candidates) {
    if (seeds.length >= maxSeeds) break;
    const bm25Raw = direct.bm25fEvents.get(cand.eventId) ?? 0;
    const loopRaw = direct.openLoopEvents.get(cand.eventId) ?? 0;
    const vecRaw = direct.vectorEvents.get(cand.eventId) ?? 0;
    const entRaw = direct.entityEvents.get(cand.eventId) ?? 0;
    const conceptRaw = direct.conceptEvents.get(cand.eventId) ?? 0;

    const strongByDirect = cand.isStrongDirectHit
      || bm25Raw >= direct.dynamicThresholds.bm25f * 1.1
      || loopRaw >= 1.5
      || vecRaw >= 0.42
      || (entRaw >= 0.5 && (bm25Raw >= direct.dynamicThresholds.bm25f * 0.7 || conceptRaw >= direct.dynamicThresholds.concept));

    if (!strongByDirect) continue;
    const normStrength = Math.max(0.5, Math.min(1, cand.fusionScore / topPeak));
    seeds.push({ eventId: cand.eventId, strength: normStrength });
  }
  return seeds;
}

function computeEntityHubStats(
  graph: ProjectedGraph,
  hubDegreeThreshold: number,
  hubDfRatio: number,
): { hubEntities: Set<string>; entityEventCounts: Map<string, number> } {
  const totalEvents = graph.events.size;
  const entityNeighbors = new Map<string, Set<string>>();
  const entityEventCounts = new Map<string, number>();

  const addNeighbor = (entityId: string, otherId: string) => {
    let set = entityNeighbors.get(entityId);
    if (!set) {
      set = new Set();
      entityNeighbors.set(entityId, set);
    }
    set.add(otherId);
  };

  for (const ev of graph.events.values()) {
    const seen = new Set<string>();
    for (const id of [...ev.actorIds, ...ev.targetIds]) {
      if (!graph.entities.has(id) || seen.has(id)) continue;
      seen.add(id);
      entityEventCounts.set(id, (entityEventCounts.get(id) ?? 0) + 1);
      addNeighbor(id, ev.id);
    }
  }
  for (const edge of graph.edges.values()) {
    if (graph.entities.has(edge.fromId)) addNeighbor(edge.fromId, edge.toId);
    if (graph.entities.has(edge.toId)) addNeighbor(edge.toId, edge.fromId);
  }

  const hubEntities = new Set<string>();
  for (const entityId of graph.entities.keys()) {
    const deg = entityNeighbors.get(entityId)?.size ?? 0;
    const evCount = entityEventCounts.get(entityId) ?? 0;
    const dfRatio = totalEvents >= 10 ? evCount / totalEvents : 0;
    if (deg > hubDegreeThreshold || dfRatio > hubDfRatio) {
      hubEntities.add(entityId);
    }
  }
  return { hubEntities, entityEventCounts };
}

function buildFeedbackQuery(
  seedEvents: readonly EventNode[],
  graph: ProjectedGraph,
  hubEntities: ReadonlySet<string>,
  originalQueryText: string,
): string {
  const normOrig = normalizeForIndex(originalQueryText);
  const terms: string[] = [];
  const seen = new Set<string>();

  const pushTerm = (raw: string | undefined) => {
    if (!raw || terms.length >= 6) return;
    const compact = raw.trim().replace(/\s+/g, ' ');
    if (!compact) return;
    const norm = normalizeForIndex(compact);
    if (!norm || Array.from(norm).length < 2 || seen.has(norm) || normOrig.includes(norm)) return;
    seen.add(norm);
    terms.push(compact);
  };

  for (let i = 0; i < Math.min(3, seedEvents.length); i++) {
    const ev = seedEvents[i];
    for (const eid of [...ev.actorIds, ...ev.targetIds]) {
      if (hubEntities.has(eid)) continue;
      const ent = graph.entities.get(eid);
      if (ent) pushTerm(ent.name);
    }
    if (ev.openLoop?.status === 'open') {
      pushTerm(ev.openLoop.triggerCondition);
      pushTerm(ev.openLoop.description);
    }
    if (ev.causalNotes) pushTerm(ev.causalNotes);
    if (ev.sceneTag) pushTerm(ev.sceneTag);
    for (const c of ev.retrievalCues?.concepts ?? []) pushTerm(c);
  }

  return terms.join(' ');
}

function extractEventAnchorTokens(event: EventNode, hubEntities: ReadonlySet<string>): {
  entities: Set<string>;
  tokens: Set<string>;
} {
  const entities = new Set<string>();
  for (const id of [...event.actorIds, ...event.targetIds]) {
    if (!hubEntities.has(id)) entities.add(id);
  }
  const text = [
    event.causalNotes ?? '',
    event.sceneTag ?? '',
    event.openLoop?.description ?? '',
    ...(event.retrievalCues?.concepts ?? []),
  ].join(' ');
  const tokens = new Set(tokenizeText(text).tokens.filter(t => Array.from(t).length >= 2));
  return { entities, tokens };
}

/**
 * Deterministic bounded 1-round evidence reconstruction combining fact-edge path expansion
 * (depth 2–3) and local PRF re-retrieval, guarded by a strict no-gain rollback check.
 */
export function reconstructBoundedEvidence(input: ReconstructInput): ReconstructResult {
  const {
    graph,
    intent,
    retrievalIndex,
    initialFusion,
    directChannels,
    queryText,
    suppressFarRecall = initialFusion.suppressFarRecall,
  } = input;

  const maxDepth = input.maxDepth ?? DEFAULT_PRF_MAX_DEPTH;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 3) {
    throw new RangeError('prfMaxDepth must be an integer in [1, 3]');
  }

  // Hard guardrail 1: strictly forbidden on `low_info` or suppressed far recall
  if (suppressFarRecall || intent.primary === 'low_info') {
    return emptySkipped('suppressed_or_low_info');
  }

  const maxSeeds = Math.max(1, input.maxSeeds ?? DEFAULT_MAX_SEEDS);
  const topKWindow = Math.max(1, input.topKWindow ?? DEFAULT_TOP_K_WINDOW);
  const maxExpanded = Math.max(1, input.maxExpanded ?? DEFAULT_MAX_EXPANDED);
  const hubDegreeThreshold = Math.max(1, input.hubDegreeThreshold ?? DEFAULT_HUB_DEGREE_THRESHOLD);
  const hubDfRatio = input.hubDfRatio ?? DEFAULT_HUB_DF_RATIO;
  const minItemScore = input.minItemScore ?? DEFAULT_MIN_ITEM_SCORE;
  const minGainScore = input.minGainScore ?? DEFAULT_MIN_GAIN_SCORE;

  // Hard guardrail 2: require strong initial seed(s)
  const strongSeeds = selectStrongSeeds(initialFusion, directChannels, maxSeeds);
  if (strongSeeds.length === 0) {
    return emptySkipped('no_strong_seed');
  }
  const seedEventIds = strongSeeds.map(s => s.eventId);
  const seedSet = new Set(seedEventIds);
  const initialTopK = new Set(initialFusion.candidates.slice(0, topKWindow).map(c => c.eventId));

  const isHistorical = intent.kinds.includes('history') || intent.timeConstraint?.historical === true;
  const asksReason = /为什么|为何|缘由|原因|怎么会|何以|\bwhy\b|\breason\b/iu.test(queryText);
  const asksConsequence = !asksReason && /(?:造成|引发|引起|导致|带来).{0,6}(?:什么|哪些|怎样|如何|后果|结果|影响|变化|后续)|后果|结果|影响|会怎样|接下来|\bconsequence|\boutcome|\bresult|\beffect|\bimpact/iu.test(queryText);
  const { hubEntities, entityEventCounts } = computeEntityHubStats(graph, hubDegreeThreshold, hubDfRatio);

  // Build allowed edge adjacency (strictly avoiding invalidated non-historical edges)
  const edgesByNode = new Map<string, GraphEdge[]>();
  const sortedEdges = [...graph.edges.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (let i = 0; i < sortedEdges.length; i++) {
    const edge = sortedEdges[i];
    if (!isEdgeAllowed(edge, isHistorical)) continue;
    let fromList = edgesByNode.get(edge.fromId);
    if (!fromList) {
      fromList = [];
      edgesByNode.set(edge.fromId, fromList);
    }
    fromList.push(edge);
    if (edge.toId !== edge.fromId) {
      let toList = edgesByNode.get(edge.toId);
      if (!toList) {
        toList = [];
        edgesByNode.set(edge.toId, toList);
      }
      toList.push(edge);
    }
  }

  // Check evidence gap before running the 1 allowed round
  const sparseDirectCoverage = strongSeeds.length < 3 || initialFusion.candidates.length < 6;
  const hasIntentGap = RELATIONAL_INTENTS.has(intent.primary)
    || intent.kinds.some(k => RELATIONAL_INTENTS.has(k));
  let hasRelationalGap = false;
  for (const seedId of seedEventIds) {
    for (const edge of edgesByNode.get(seedId) ?? []) {
      const other = edge.fromId === seedId ? edge.toId : edge.fromId;
      if (graph.events.has(other) && !initialTopK.has(other)) {
        hasRelationalGap = true;
        break;
      }
      if (graph.entities.has(other) && !hubEntities.has(other)) {
        for (const second of edgesByNode.get(other) ?? []) {
          const hop = second.fromId === other ? second.toId : second.fromId;
          if (graph.events.has(hop) && !initialTopK.has(hop)) {
            hasRelationalGap = true;
            break;
          }
        }
      }
      if (hasRelationalGap) break;
    }
    if (hasRelationalGap) break;
  }

  if (!sparseDirectCoverage && !hasRelationalGap && !hasIntentGap) {
    return emptySkipped('no_evidence_gap');
  }

  // Build non-hub rare entity -> events map for bounded 2-hop participant bridging
  const rareEntityEvents = new Map<string, EventNode[]>();
  for (const ev of graph.events.values()) {
    const seen = new Set<string>();
    for (const eid of [...ev.actorIds, ...ev.targetIds]) {
      if (seen.has(eid) || hubEntities.has(eid) || !graph.entities.has(eid)) continue;
      seen.add(eid);
      if ((entityEventCounts.get(eid) ?? 0) > 4) continue;
      let list = rareEntityEvents.get(eid);
      if (!list) {
        list = [];
        rareEntityEvents.set(eid, list);
      }
      list.push(ev);
    }
  }

  // Track best provenance per expanded event (strictly 1 round)
  const bestByEvent = new Map<string, ReconstructedEvidenceItem>();
  const recordCandidate = (item: ReconstructedEvidenceItem) => {
    if (seedSet.has(item.eventId) || !graph.events.has(item.eventId)) return;
    if (!Number.isFinite(item.score) || item.score <= 0) return;
    const prev = bestByEvent.get(item.eventId);
    if (
      !prev
      || item.score > prev.score + 1e-12
      || (Math.abs(item.score - prev.score) <= 1e-12
        && (item.depth < prev.depth || (item.depth === prev.depth && item.parentSeedId.localeCompare(prev.parentSeedId) < 0)))
    ) {
      bestByEvent.set(item.eventId, item);
    }
  };

  const edgeDirectionScale = (edge: GraphEdge, forward: boolean): number => {
    if (CAUSAL_KINDS.has(edge.kind)) {
      if (asksReason) return forward ? 0.5 : 1.2;
      if (asksConsequence) return forward ? 1.2 : 0.55;
      if (intent.kinds.includes('causal')) return 1.1;
      return forward ? 1.0 : 0.75;
    }
    if (EPISTEMIC_KINDS.has(edge.kind)) {
      return intent.kinds.includes('epistemic') ? 1.15 : 0.85;
    }
    if (edge.kind === 'STATE') {
      return intent.kinds.includes('state') || isHistorical ? 1.0 : 0.75;
    }
    return 0.85;
  };

  // Part A: Bounded fact-edge path expansion up to `maxDepth` (depth 2–3)
  interface FrontierState {
    nodeId: string;
    isEvent: boolean;
    depth: number;
    score: number;
    parentSeedId: string;
    viaEdgeKind?: ReconstructEdgeKind;
    viaEdgeId?: string;
  }

  for (const seed of strongSeeds) {
    const visitedBest = new Map<string, number>([[seed.eventId, seed.strength]]);
    const queue: FrontierState[] = [{
      nodeId: seed.eventId,
      isEvent: true,
      depth: 0,
      score: seed.strength,
      parentSeedId: seed.eventId,
    }];

    for (let qi = 0; qi < queue.length; qi++) {
      const curr = queue[qi];
      if (curr.depth >= maxDepth) continue;

      const nextDepth = curr.depth + 1;
      const hopDecay = nextDepth === 1 ? 0.85 : nextDepth === 2 ? 0.65 : 0.5;

      // 1. Traverse authoritative GraphEdges
      for (const edge of edgesByNode.get(curr.nodeId) ?? []) {
        const forward = edge.fromId === curr.nodeId;
        const nextId = forward ? edge.toId : edge.fromId;
        if (nextId === curr.nodeId) continue;

        const baseW = FACT_EDGE_BASE_WEIGHT[edge.kind] * Math.min(1.2, Math.max(0.3, edge.weight));
        const dirW = edgeDirectionScale(edge, forward);
        const nextScore = curr.score * baseW * dirW * hopDecay;

        if (graph.events.has(nextId)) {
          recordCandidate({
            eventId: nextId,
            score: nextScore,
            parentSeedId: curr.parentSeedId,
            edgeKind: edge.kind,
            edgeId: edge.id,
            depth: nextDepth,
            reason: `fact_path:${edge.kind}:depth=${nextDepth}`,
          });
          if (nextDepth < maxDepth && nextScore > (visitedBest.get(nextId) ?? 0) + 1e-6) {
            visitedBest.set(nextId, nextScore);
            queue.push({
              nodeId: nextId,
              isEvent: true,
              depth: nextDepth,
              score: nextScore,
              parentSeedId: curr.parentSeedId,
              viaEdgeKind: edge.kind,
              viaEdgeId: edge.id,
            });
          }
        } else if (graph.entities.has(nextId) && !hubEntities.has(nextId) && nextDepth < maxDepth) {
          // Step through a non-hub entity node (only when at least 1 hop remains to reach an event)
          const entScore = nextScore * 0.88;
          if (entScore > (visitedBest.get(nextId) ?? 0) + 1e-6) {
            visitedBest.set(nextId, entScore);
            queue.push({
              nodeId: nextId,
              isEvent: false,
              depth: nextDepth,
              score: entScore,
              parentSeedId: curr.parentSeedId,
              viaEdgeKind: edge.kind,
              viaEdgeId: edge.id,
            });
          }
        }
      }

      // 2. Bounded non-hub rare-entity participation bridge (Event -> rare Entity -> Event = 2 hops)
      if (curr.isEvent && curr.depth === 0 && maxDepth >= 2) {
        const ev = graph.events.get(curr.nodeId);
        if (ev) {
          const seenEntities = new Set<string>();
          for (const eid of [...ev.actorIds, ...ev.targetIds]) {
            if (seenEntities.has(eid) || hubEntities.has(eid)) continue;
            seenEntities.add(eid);
            const peerEvents = rareEntityEvents.get(eid);
            if (!peerEvents || peerEvents.length <= 1) continue;
            const bridgeScore = curr.score * 0.55;
            for (const peer of peerEvents) {
              if (peer.id === curr.nodeId || seedSet.has(peer.id)) continue;
              const recencyFactor = peer.salience >= 0.5 ? 1.0 : 0.78;
              recordCandidate({
                eventId: peer.id,
                score: bridgeScore * recencyFactor,
                parentSeedId: curr.parentSeedId,
                edgeKind: 'PARTICIPANT_BRIDGE',
                depth: 2,
                reason: `rare_entity_bridge:${eid}:depth=2`,
              });
            }
          }
        }
      } else if (!curr.isEvent && curr.depth < maxDepth) {
        // From a non-hub entity reached via a fact edge, connect to its rare participating events
        const peerEvents = rareEntityEvents.get(curr.nodeId);
        if (peerEvents) {
          for (const peer of peerEvents) {
            if (seedSet.has(peer.id)) continue;
            recordCandidate({
              eventId: peer.id,
              score: curr.score * 0.75 * (0.75 + 0.25 * peer.salience),
              parentSeedId: curr.parentSeedId,
              edgeKind: curr.viaEdgeKind ?? 'PARTICIPANT_BRIDGE',
              edgeId: curr.viaEdgeId,
              depth: nextDepth,
              reason: `entity_fact_bridge:${curr.nodeId}:depth=${nextDepth}`,
            });
          }
        }
      }
    }
  }

  // Part B: At most 1 local PRF lexical re-retrieval round (zero LLM)
  const seedEvents = seedEventIds
    .map(id => graph.events.get(id))
    .filter((ev): ev is EventNode => ev !== undefined);
  const feedbackQuery = buildFeedbackQuery(seedEvents, graph, hubEntities, queryText);
  if (feedbackQuery) {
    const seedAnchors = seedEvents.slice(0, 3).map(ev => ({
      eventId: ev.id,
      anchors: extractEventAnchorTokens(ev, hubEntities),
    }));
    const rawPrf = retrievalIndex.searchBm25f(feedbackQuery);
    const minLex = directChannels.dynamicThresholds.bm25f * 0.9;
    let peakLex = 0;
    const lexHits: Array<{ eventId: string; raw: number }> = [];
    for (const [docId, raw] of rawPrf) {
      if (!graph.events.has(docId) || seedSet.has(docId) || raw < minLex) continue;
      if (raw > peakLex) peakLex = raw;
      lexHits.push({ eventId: docId, raw });
    }
    lexHits.sort((a, b) => b.raw - a.raw || a.eventId.localeCompare(b.eventId));

    for (const hit of lexHits.slice(0, 6)) {
      const ev = graph.events.get(hit.eventId)!;
      const candAnchors = extractEventAnchorTokens(ev, hubEntities);
      // Require corroborated non-hub entity or cue overlap with a parent seed to avoid topical drift
      let matchedParent: string | undefined;
      for (const seed of seedAnchors) {
        const sharesEntity = [...candAnchors.entities].some(eid => seed.anchors.entities.has(eid));
        const sharesCue = [...candAnchors.tokens].some(tok => seed.anchors.tokens.has(tok));
        if (sharesEntity || sharesCue) {
          matchedParent = seed.eventId;
          break;
        }
      }
      if (!matchedParent) continue;
      const normLex = peakLex > 0 ? hit.raw / peakLex : 0;
      const prfScore = Math.min(0.55, 0.35 + 0.2 * normLex) * (0.8 + 0.2 * ev.salience);
      recordCandidate({
        eventId: hit.eventId,
        score: prfScore,
        parentSeedId: matchedParent,
        edgeKind: 'PRF_LEXICAL',
        depth: 1,
        reason: 'prf_local_reretrieval:depth=1',
      });
    }
  }

  // No-gain rollback guardrail
  const allCandidates = [...bestByEvent.values()];
  if (allCandidates.length === 0) {
    return emptyRolledBack(seedEventIds, 'no_candidates');
  }

  const significant = allCandidates.filter(item => item.score >= minItemScore);
  if (significant.length === 0) {
    return emptyRolledBack(seedEventIds, 'below_significance_threshold');
  }

  const novel = significant.filter(item => !initialTopK.has(item.eventId));
  if (novel.length === 0) {
    return emptyRolledBack(seedEventIds, 'all_in_initial_top');
  }

  novel.sort((a, b) =>
    (Math.abs(b.score - a.score) > 1e-12 ? b.score - a.score : 0)
    || a.depth - b.depth
    || a.eventId.localeCompare(b.eventId),
  );

  const peakNovelScore = novel[0].score;
  // Verify effective coverage gain: peak novel score meets threshold and adds new floor/entity/fact signal
  const initialTopFloors = new Set<number>();
  const initialTopEntities = new Set<string>();
  for (const id of initialTopK) {
    const ev = graph.events.get(id);
    if (!ev) continue;
    initialTopFloors.add(ev.floorId);
    for (const eid of [...ev.actorIds, ...ev.targetIds]) {
      if (!hubEntities.has(eid)) initialTopEntities.add(eid);
    }
  }

  const addsCoverageSignal = novel.some(item => {
    const ev = graph.events.get(item.eventId);
    if (!ev) return false;
    if (item.edgeId !== undefined) return true; // Explicit authoritative fact-edge neighbor outside initial top-K
    if (!initialTopFloors.has(ev.floorId)) return true;
    return [...ev.actorIds, ...ev.targetIds].some(eid => !hubEntities.has(eid) && !initialTopEntities.has(eid));
  });

  if (peakNovelScore < minGainScore || !addsCoverageSignal) {
    return emptyRolledBack(seedEventIds, 'insufficient_coverage_gain');
  }

  const kept = novel.slice(0, maxExpanded);
  const scores = new Map<string, number>();
  for (let i = 0; i < kept.length; i++) {
    scores.set(kept[i].eventId, kept[i].score);
  }

  return {
    triggered: true,
    roundsExecuted: 1,
    skipReason: null,
    rolledBack: false,
    rollbackReason: null,
    seedEventIds,
    items: kept,
    scores,
  };
}

/**
 * Multi-channel candidate union, weak-channel gating, event-ID alignment,
 * and intent-weighted Reciprocal Rank Fusion (RRF) for ChronoWeave Next (WP3).
 *
 * Addresses empirical bottlenecks V3 (cross-type lexicalMax suppression & weak-group
 * seed mass hijacking) and V5① (strong direct hits drowned out by PPR-only truncation).
 */

import { isPendingLoop } from '../types/graph';
import type { ChapterSummaryNode, EntityNode, EventNode, EvidenceSpan } from '../types/graph';
import type {
  RecallChannelId,
  RecallFusionMode,
  RecallIntent,
  RecallIntentKind,
  RecallRequest,
} from '../types/recall';
import { cosineSimilarity } from './bm25';
import { compactRecallQueries, contextualQueries, isLocalQueryList, retrievalText, type LocalRecallIntent } from './queryPlanner';
import { HUB_MIN_FLOORS, measureEntityFloors, querySourceWeight, searchQueries, type EntityFloorStats, type RetrievalIndex } from './retrievalIndex';
import { ENTITY_TOKEN_PREFIX, IDENTIFIER_RE, normalizeForIndex, SERIAL_TOKEN_RE, tokenizeText, type EntityTrie } from './tokenizer';

export function hasSubstantiveText(text: string): boolean {
  return /[\p{L}\p{N}].*[\p{L}\p{N}]/su.test(text.replace(/[嗯哦啊呀呐啦吧呢呵哈唉哼喂]/g, ''));
}

export function isSubstantiveSpanMatch(span: EvidenceSpan, trie: EntityTrie): boolean {
  return hasSubstantiveText(span.text) || trie.match(span.text).some(match => match.confidence >= 0.5);
}

export const RECALL_CHANNEL_IDS: readonly RecallChannelId[] = [
  'bm25f',
  'entity',
  'concept',
  'openLoop',
  'vector',
  'ppr',
];

export const DIRECT_CHANNEL_IDS: readonly RecallChannelId[] = [
  'bm25f',
  'entity',
  'concept',
  'openLoop',
  'vector',
];

export const DEFAULT_RRF_K = 10;
export const DEFAULT_CHANNEL_TOP_K = 35;
export const DEFAULT_EVENT_POOL_SIZE = 80;
export const DEFAULT_ENTITY_EXPAND_LIMIT = 12;
export const CHAPTER_MIN_SIGNIFICANCE = 1.2;
export const STRONG_CONTENT_EVIDENCE = 0.8;
const VECTOR_BASELINE_SIZE = 6;

export const CHANNEL_MIN_SIGNIFICANCE: Record<RecallChannelId, number> = {
  bm25f: 0.8,
  entity: 0.25,
  concept: 0.65,
  openLoop: 1.15,
  vector: 0.38,
  ppr: 1e-6,
};

/**
 * Compute corpus-size-aware significance thresholds for BM25F-based channels (`bm25f`, `concept`,
 * `chapter`). Raw BM25F scores scale with `IDF_max = ln((N + 1.5) / 1.5)`, so scaling thresholds
 * with corpus IDF prevents single-character accidental unigram noise in large graphs while
 * preserving exact-match sensitivity on small graphs.
 */
export function computeDynamicLexicalThresholds(
  docCount: number,
  primaryQuery: string,
): { bm25f: number; concept: number; chapter: number } {
  const n = Math.max(1, docCount);
  const idfScale = Math.log((n + 1.5) / 1.5);
  const hanMatches = primaryQuery.match(/\p{Script=Han}/gu);
  const hanCount = hanMatches ? hanMatches.length : 0;

  // On tiny corpora (n < 8), every document can legitimately share the query term so
  // BM25F IDF drops to ln(1 + 0.5 / (n + 0.5)); scale the floor proportionally to avoid
  // rejecting genuine exact matches in newly started chats.
  if (n < 8) {
    const minIdf = Math.log(1 + 0.5 / (n + 0.5));
    const tinyFloor = Math.max(0.18, minIdf * 1.5);
    // For multi-char Chinese queries on tiny corpora, require more than a single accidental char match.
    const bm25fTiny = hanCount >= 4 ? Math.max(tinyFloor, idfScale * 1.6) : tinyFloor;
    return {
      bm25f: Math.min(CHANNEL_MIN_SIGNIFICANCE.bm25f, bm25fTiny),
      concept: Math.min(CHANNEL_MIN_SIGNIFICANCE.concept, tinyFloor),
      chapter: Math.min(CHAPTER_MIN_SIGNIFICANCE, tinyFloor),
    };
  }

  // In multi-char Chinese queries, a single accidental rare Han unigram scores ~1.2*idfScale,
  // while a genuine 2-char bigram match (2 unigrams + 1 bigram) scores ~2.5-3.8*idfScale.
  const bm25fFactor = hanCount >= 6 ? 2.2 : hanCount >= 2 ? 1.15 : 0.8;
  const bm25f = Math.max(CHANNEL_MIN_SIGNIFICANCE.bm25f, idfScale * bm25fFactor);
  const concept = Math.max(CHANNEL_MIN_SIGNIFICANCE.concept, idfScale * 1.55);
  const chapter = Math.max(CHAPTER_MIN_SIGNIFICANCE, idfScale * 1.4);

  return { bm25f, concept, chapter };
}

const STRONG_DIRECT_THRESHOLDS: Record<'bm25f' | 'openLoop' | 'vector', { maxRank: number; minRaw: number }> = {
  bm25f: { maxRank: 5, minRaw: 1.8 },
  openLoop: { maxRank: 3, minRaw: 1.5 },
  vector: { maxRank: 5, minRaw: 0.42 },
};

const INTENT_BASE_WEIGHTS: Record<RecallIntentKind, Record<RecallChannelId, number>> = {
  fact:        { bm25f: 0.36, entity: 0.22, concept: 0.08, openLoop: 0.06, vector: 0.22, ppr: 0.16 },
  state:       { bm25f: 0.28, entity: 0.28, concept: 0.06, openLoop: 0.08, vector: 0.18, ppr: 0.24 },
  history:     { bm25f: 0.30, entity: 0.24, concept: 0.06, openLoop: 0.06, vector: 0.18, ppr: 0.24 },
  causal:      { bm25f: 0.26, entity: 0.16, concept: 0.08, openLoop: 0.06, vector: 0.18, ppr: 0.34 },
  epistemic:   { bm25f: 0.26, entity: 0.22, concept: 0.06, openLoop: 0.06, vector: 0.18, ppr: 0.32 },
  prospective: { bm25f: 0.20, entity: 0.14, concept: 0.12, openLoop: 0.38, vector: 0.16, ppr: 0.16 },
  overview:    { bm25f: 0.24, entity: 0.22, concept: 0.12, openLoop: 0.10, vector: 0.16, ppr: 0.26 },
  continue:    { bm25f: 0.24, entity: 0.22, concept: 0.10, openLoop: 0.18, vector: 0.18, ppr: 0.26 },
  low_info:    { bm25f: 0.30, entity: 0.25, concept: 0.10, openLoop: 0.10, vector: 0.15, ppr: 0.10 },
  unknown:     { bm25f: 0.30, entity: 0.16, concept: 0.16, openLoop: 0.10, vector: 0.24, ppr: 0.16 },
};

const SECONDARY_BLEND_ELIGIBLE = new Set<RecallIntentKind>([
  'state',
  'history',
  'causal',
  'epistemic',
  'prospective',
  'overview',
]);

function zeroChannelRecord(): Record<RecallChannelId, number> {
  return { bm25f: 0, entity: 0, concept: 0, openLoop: 0, vector: 0, ppr: 0 };
}

/**
 * Compute intent-aware channel weights normalized strictly over `activeChannels`
 * (defaults to all six channels). Inactive channels always receive weight `0`.
 */
export function getIntentChannelWeights(
  intent: RecallIntent,
  activeChannels: readonly RecallChannelId[] = RECALL_CHANNEL_IDS,
): Record<RecallChannelId, number> {
  const result = zeroChannelRecord();
  if (activeChannels.length === 0) return result;

  const primary = INTENT_BASE_WEIGHTS[intent.primary] ?? INTENT_BASE_WEIGHTS.unknown;
  const secondaryKind = intent.kinds.find(k => k !== intent.primary && SECONDARY_BLEND_ELIGIBLE.has(k));
  const secondary = secondaryKind ? INTENT_BASE_WEIGHTS[secondaryKind] : undefined;

  let total = 0;
  for (const ch of activeChannels) {
    const raw = secondary ? 0.75 * primary[ch] + 0.25 * secondary[ch] : primary[ch];
    result[ch] = raw;
    total += raw;
  }
  if (total <= 0) {
    const uniform = 1 / activeChannels.length;
    for (const ch of activeChannels) result[ch] = uniform;
    return result;
  }
  for (const ch of activeChannels) {
    result[ch] = result[ch] / total;
  }
  return result;
}

export interface EffectiveQuerySelection {
  queries: string[];
  loopQueries: string[];
  decaySecondary: boolean;
  usedRecentContext: boolean;
}

type QueryInput = Pick<RecallRequest, 'queryText' | 'recentTexts' | 'queries' | 'usedQueryRewrite' | 'rewrittenQueries'>;

export function selectEffectiveQueries(
  request: QueryInput & { latestAssistantText?: string },
  intent: RecallIntent,
  retrievalIndex: RetrievalIndex,
): EffectiveQuerySelection {
  const primary = retrievalText(request.queryText);
  const supplied = request.queries?.length ? request.queries : request.rewrittenQueries;
  const local = !supplied?.length || (isLocalQueryList(supplied) && !request.usedQueryRewrite && !request.rewrittenQueries?.length);
  const queries = !supplied?.length
    ? contextualQueries(request.queryText, request.recentTexts, intent, retrievalIndex, request.latestAssistantText)
    : retrievalText(supplied[0]) === primary
      ? compactRecallQueries(supplied.slice(1), primary)
      : compactRecallQueries(supplied);
  // 重写可以替换检索词，但不能替换用户的触发口令，也不能改变向量对应的查询顺序。
  const loopQueries = (!local || request.usedQueryRewrite) && primary && primary !== queries[0]
    ? [primary, ...queries.filter(q => q !== primary)] : queries;
  return { queries, loopQueries, decaySecondary: local, usedRecentContext: local && (queries.length > 1 || queries[0] !== primary) };
}

export interface ExpandEntityChannelOptions {
  multiTimepoint?: boolean;
  turningPointFloors?: ReadonlySet<number>;
  milestoneEventIds?: ReadonlySet<string>;
  entityStats?: ReadonlyMap<string, EntityFloorStats>;
  explicitEntityIds?: ReadonlySet<string>;
  openLoopIds?: ReadonlySet<string>;
  /** Max events expanded per matched entity to prevent high-degree protagonist flooding (default 12). */
  perEntityLimit?: number;
  /** Minimum entity match confidence to trigger expansion (default 0.25). */
  minEntityConfidence?: number;
}

/** Keep endpoints and one representative per floor band, then fill in ordinary rank order. */
function evolutionEvents(ranked: EventNode[], limit: number, options: ExpandEntityChannelOptions) {
  const chronological = [...ranked].sort((a, b) => a.floorId - b.floorId || b.salience - a.salience || a.id.localeCompare(b.id));
  const first = chronological[0], maxFloor = chronological.at(-1)!.floorId;
  const last = ranked.find(e => e.floorId === maxFloor)!;
  const selected = new Set([first, last]);
  const width = (last.floorId - first.floorId + 1) / 4;
  const priority = (event: EventNode) => options.milestoneEventIds?.has(event.id) ? 2
    : options.turningPointFloors?.has(event.floorId) ? 1 : 0;
  for (let band = 0; band < 4; band++) {
    const start = first.floorId + band * width;
    const distance = (event: EventNode) => Math.abs(event.floorId - start - width / 2);
    const best = chronological.filter(e => !selected.has(e) && e.floorId >= start && e.floorId < start + width)
      .sort((a, b) => priority(b) - priority(a) || b.salience - a.salience || distance(a) - distance(b))[0];
    if (best) selected.add(best);
  }
  selected.add(chronological[1]);
  for (const event of ranked) {
    if (selected.size >= limit) break;
    selected.add(event);
  }
  return [...selected].slice(0, limit);
}

/**
 * Expand matched entities to participating events via bounded adjacency with hub dampening,
 * multi-entity co-occurrence boost, salience, and recency ordering.
 */
export function expandEntityChannel(
  entityScores: ReadonlyMap<string, number>,
  events: ReadonlyMap<string, EventNode>,
  options: ExpandEntityChannelOptions = {},
): Map<string, number> {
  const result = new Map<string, number>();
  if (entityScores.size === 0 || events.size === 0) return result;

  const perEntityLimit = Math.max(1, options.perEntityLimit ?? DEFAULT_ENTITY_EXPAND_LIMIT);
  const minConfidence = options.minEntityConfidence ?? CHANNEL_MIN_SIGNIFICANCE.entity;

  const qualifiedEntities = new Map<string, number>();
  for (const [id, conf] of entityScores) {
    if (Number.isFinite(conf) && conf >= minConfidence) {
      qualifiedEntities.set(id, Math.min(1, conf));
    }
  }
  if (qualifiedEntities.size === 0) return result;

  let maxFloor = 1;
  const entityToEvents = new Map<string, EventNode[]>();
  const stats = options.entityStats ?? measureEntityFloors(events.values(), qualifiedEntities.keys()).entityStats;
  const weight = (id: string) => options.explicitEntityIds?.has(id) ? 1 : stats.get(id)?.specificity ?? 1;
  const isOpen = (event: EventNode) => options.openLoopIds?.has(event.id) ?? isPendingLoop(event.openLoop);
  const overlap = new Map<string, number>();

  for (const event of events.values()) {
    maxFloor = Math.max(maxFloor, event.floorId);
    let total = 0;
    for (const id of new Set([...event.actorIds, ...event.targetIds])) {
      const confidence = qualifiedEntities.get(id);
      if (!confidence) continue;
      total += confidence * weight(id);
      let list = entityToEvents.get(id);
      if (!list) entityToEvents.set(id, list = []);
      list.push(event);
    }
    if (total) overlap.set(event.id, total);
  }

  const hitEntityCount = new Map<string, number>();
  const sortedEntities = [...qualifiedEntities.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );

  for (const [entityId, conf] of sortedEntities) {
    const participating = entityToEvents.get(entityId);
    if (!participating?.length) continue;
    const hubFactor = weight(entityId);

    const ordered = [...participating]
      .sort((a, b) => {
        const ovDiff = overlap.get(b.id)! - overlap.get(a.id)!;
        if (ovDiff !== 0) return ovDiff;
        const loopDiff = Number(isOpen(b)) - Number(isOpen(a));
        if (loopDiff !== 0) return loopDiff;
        const salDiff = b.salience - a.salience;
        if (Math.abs(salDiff) > 1e-6) return salDiff;
        if (b.floorId !== a.floorId) return b.floorId - a.floorId;
        return a.id.localeCompare(b.id);
      });
    const ranked = options.multiTimepoint && options.explicitEntityIds?.has(entityId) && ordered.length > perEntityLimit
      ? evolutionEvents(ordered, perEntityLimit, options) : ordered.slice(0, perEntityLimit);

    for (let i = 0; i < ranked.length; i++) {
      const event = ranked[i];
      const recency = maxFloor > 0 ? Math.max(0, event.floorId) / maxFloor : 0;
      const openBonus = isOpen(event) ? 0.08 : 0;
      const rankDecay = 1 / (1 + 0.06 * i);
      const contrib = conf * hubFactor * rankDecay * (0.55 + 0.25 * event.salience + 0.12 * recency + openBonus);
      result.set(event.id, (result.get(event.id) ?? 0) + contrib);
      if (!stats.get(entityId)?.isHub) hitEntityCount.set(event.id, (hitEntityCount.get(event.id) ?? 0) + 1);
    }
  }

  for (const [eventId, count] of hitEntityCount) {
    if (count > 1) {
      result.set(eventId, result.get(eventId)! * (1 + 0.25 * (count - 1)));
    }
  }

  return result;
}

export type SeedNodeType = 'entity' | 'event' | 'span' | 'chapter';

export interface GatedSeedCandidate {
  nodeId: string;
  nodeType: SeedNodeType;
  /** Raw unnormalized lexical / channel score (e.g. BM25F, entity confidence, openLoop/concept peak). */
  rawLexicalScore: number;
  /** Normalized lexical score in [0, 1]. */
  lexicalScore: number;
  /** Cosine vector score in [0, 1]. */
  vectorScore: number;
  /** Whether a valid vector comparison was available for this candidate. */
  hasVector: boolean;
}

export interface GatedSeedAllocationOptions {
  entityStats?: ReadonlyMap<string, EntityFloorStats>;
  explicitEntityIds?: ReadonlySet<string>;
  topPerType?: number;
  minRawLexicalByType?: Partial<Record<SeedNodeType, number>>;
  refRawLexicalByType?: Partial<Record<SeedNodeType, number>>;
  minVectorSignificance?: number;
  refVectorSignificance?: number;
  typeMassWeights?: Partial<Record<SeedNodeType, number>>;
  anchors?: ReadonlyMap<string, number>;
  anchorMassWeight?: number;
}

export interface GatedSeedAllocationResult {
  seeds: Map<string, number>;
  groupMasses: Record<SeedNodeType | 'anchor', number>;
  gatedTypes: Array<{ type: SeedNodeType; reason: string }>;
}

const DEFAULT_MIN_RAW_LEXICAL: Record<SeedNodeType, number> = {
  entity: 0.25,
  event: 0.75,
  span: 0.8,
  chapter: CHAPTER_MIN_SIGNIFICANCE,
};

const DEFAULT_REF_RAW_LEXICAL: Record<SeedNodeType, number> = {
  entity: 1.0,
  event: 3.5,
  span: 3.0,
  chapter: 3.5,
};

const DEFAULT_TYPE_MASS_WEIGHTS: Record<SeedNodeType, number> = {
  event: 1.0,
  entity: 0.95,
  span: 0.65,
  chapter: 0.45,
};

/**
 * Allocate PPR seeds with per-type significance gating and raw-strength mass scaling (fixes V3②).
 * Prevents a single weak hit (e.g., one chapter scoring 0.01) from hijacking a full 1.0 seed mass.
 */
export function allocateGatedSeeds(
  candidates: readonly GatedSeedCandidate[],
  options: GatedSeedAllocationOptions = {},
): GatedSeedAllocationResult {
  const topPerType = Math.max(1, options.topPerType ?? 8);
  const minVec = options.minVectorSignificance ?? CHANNEL_MIN_SIGNIFICANCE.vector;
  const refVec = Math.max(minVec + 1e-6, options.refVectorSignificance ?? 0.65);
  const anchorMassWeight = options.anchorMassWeight ?? 0.85;
  const seedWeight = (id: string) => {
    const stats = options.entityStats?.get(id);
    if (!stats || options.explicitEntityIds?.has(id)) return 1;
    // Even a tiny solitary hub restart would be normalized back to unit mass by PPR.
    return stats.isHub ? 0 : stats.specificity;
  };

  const seeds = new Map<string, number>();
  const groupMasses: Record<SeedNodeType | 'anchor', number> = {
    entity: 0,
    event: 0,
    span: 0,
    chapter: 0,
    anchor: 0,
  };
  const gatedTypes: Array<{ type: SeedNodeType; reason: string }> = [];

  for (const type of ['entity', 'event', 'span', 'chapter'] as const) {
    const minLex = options.minRawLexicalByType?.[type] ?? DEFAULT_MIN_RAW_LEXICAL[type];
    const refLex = Math.max(minLex + 1e-6, options.refRawLexicalByType?.[type] ?? DEFAULT_REF_RAW_LEXICAL[type]);
    const typeMass = options.typeMassWeights?.[type] ?? DEFAULT_TYPE_MASS_WEIGHTS[type];

    const typed = candidates.filter(c => c.nodeType === type);
    if (typed.length === 0) {
      gatedTypes.push({ type, reason: 'empty' });
      continue;
    }

    let anyPositive = false;
    let peakRawLex = 0;
    let peakVec = 0;
    const rawItems: Array<{ nodeId: string; rawLex: number; vec: number; hasVector: boolean }> = [];

    for (const c of typed) {
      const factor = type === 'entity' ? seedWeight(c.nodeId) : 1;
      const rawLex = Number.isFinite(c.rawLexicalScore) ? Math.max(0, c.rawLexicalScore) * factor : 0;
      const vec = c.hasVector && Number.isFinite(c.vectorScore) ? Math.max(0, c.vectorScore) * factor : 0;
      if (rawLex > 0 || vec > 0) anyPositive = true;
      if (rawLex >= minLex && rawLex > peakRawLex) peakRawLex = rawLex;
      if (c.hasVector && vec >= minVec && vec > peakVec) peakVec = vec;
      if ((rawLex >= minLex) || (c.hasVector && vec >= minVec)) {
        rawItems.push({ nodeId: c.nodeId, rawLex: rawLex >= minLex ? rawLex : 0, vec: c.hasVector && vec >= minVec ? vec : 0, hasVector: c.hasVector });
      }
    }

    if (rawItems.length === 0) {
      gatedTypes.push({ type, reason: anyPositive ? 'below_significance' : 'empty' });
      continue;
    }

    // Group-level significance factor in (0, 1] prevents weak groups (e.g. a 0.01 chapter)
    // from hijacking full 1.0 seed mass (V3②), while preserving full intra-group discrimination.
    const lexPeakStrength = peakRawLex > 0 ? Math.min(1, peakRawLex / refLex) : 0;
    const vecPeakStrength = peakVec > 0 ? Math.min(1, peakVec / refVec) : 0;
    const groupStrength = peakVec > 0
      ? Math.max(0.45 * lexPeakStrength + 0.55 * vecPeakStrength, 0.8 * Math.max(lexPeakStrength, vecPeakStrength))
      : lexPeakStrength;

    const qualified = rawItems.map(item => {
      const relLex = peakRawLex > 0 ? item.rawLex / peakRawLex : 0;
      const relVec = peakVec > 0 ? item.vec / peakVec : 0;
      const score = item.hasVector && peakVec > 0
        ? (0.35 * relLex + 0.65 * relVec)
        : relLex;
      return { nodeId: item.nodeId, score, rawLex: item.rawLex };
    }).filter(item => item.score > 0);

    if (qualified.length === 0 || groupStrength <= 0) {
      gatedTypes.push({ type, reason: 'below_significance' });
      continue;
    }

    qualified.sort((a, b) => b.score - a.score || b.rawLex - a.rawLex || a.nodeId.localeCompare(b.nodeId));
    const top = qualified.slice(0, topPerType);
    const allocatedMass = typeMass * groupStrength;
    const sumScore = top.reduce((sum, item) => sum + item.score, 0) || 1;

    groupMasses[type] = allocatedMass;
    for (const item of top) {
      seeds.set(item.nodeId, (seeds.get(item.nodeId) ?? 0) + allocatedMass * (item.score / sumScore));
    }
  }

  if (options.anchors && options.anchors.size > 0) {
    let anchorSum = 0;
    let maxAnchor = 0;
    for (const [id, raw] of options.anchors) {
      const weight = raw * seedWeight(id);
      if (Number.isFinite(weight) && weight > 0) {
        anchorSum += weight;
        if (weight > maxAnchor) maxAnchor = weight;
      }
    }
    if (anchorSum > 0) {
      const allocatedAnchorMass = anchorMassWeight * Math.min(1, maxAnchor);
      groupMasses.anchor = allocatedAnchorMass;
      for (const [id, raw] of options.anchors) {
        const weight = raw * seedWeight(id);
        if (!Number.isFinite(weight) || weight <= 0) continue;
        seeds.set(id, (seeds.get(id) ?? 0) + allocatedAnchorMass * (weight / anchorSum));
      }
    }
  }

  return { seeds, groupMasses, gatedTypes };
}

export interface DirectChannelBundle {
  bm25RawByDoc: Map<string, number>;
  entityConfById: Map<string, number>;
  bm25fEvents: Map<string, number>;
  entityEvents: Map<string, number>;
  conceptEvents: Map<string, number>;
  openLoopEvents: Map<string, number>;
  directOpenLoopIds: Set<string>;
  vectorEvents: Map<string, number>;
  spanDirectScores: Map<string, number>;
  chapterDirectScores: Map<string, number>;
  hasVectorQuery: boolean;
  hasMatchingEventEmbeddings: boolean;
  entityChannelEnabled: boolean;
  effectiveQueries: string[];
  dynamicThresholds: { bm25f: number; concept: number; chapter: number };
}

export interface CollectDirectChannelsInput {
  multiTimepoint?: boolean;
  turningPointFloors?: ReadonlySet<number>;
  retrievalIndex: RetrievalIndex;
  selection?: EffectiveQuerySelection;
  openLoopIds?: ReadonlySet<string>;
  request: QueryInput & Pick<RecallRequest, 'plannerEntityIds' | 'plannerLoopIds' | 'activeEntityAnchors' | 'nextOptions'>;
  intent: LocalRecallIntent;
  events: ReadonlyMap<string, EventNode>;
  spans: ReadonlyMap<string, EvidenceSpan>;
  chapters: readonly ChapterSummaryNode[];
  queryEmbeddings: readonly number[][];
  nodeVectorScores: ReadonlyMap<string, number>;
  nodeHasVector: ReadonlySet<string>;
}

/**
 * Collect event-ID aligned scores for all direct channels (`bm25f`, `entity`, `concept`,
 * `openLoop`, `vector`) plus span/chapter direct scores for gating and verbatim alignment.
 */
export function collectDirectChannelScores(input: CollectDirectChannelsInput): DirectChannelBundle {
  const {
    retrievalIndex,
    request,
    intent,
    events,
    spans,
    chapters,
    queryEmbeddings,
    nodeVectorScores,
    nodeHasVector,
  } = input;

  const entityChannelEnabled = request.nextOptions?.useEntityChannel ?? true;
  const { queries: effectiveQueries, loopQueries, decaySecondary } = input.selection ?? selectEffectiveQueries(request, intent, retrievalIndex);
  const dynamicThresholds = computeDynamicLexicalThresholds(
    retrievalIndex.docTypes.size,
    effectiveQueries[0] ?? request.queryText,
  );

  // 1. BM25F raw scores across all docs, then align event + span.eventIds into `bm25fEvents`
  const substantiveQuery = effectiveQueries.some(q =>
    hasSubstantiveText(q) || retrievalIndex.entityTrie.match(q).some(match => match.confidence >= 0.5));
  const bm25RawByDoc = retrievalIndex.searchBm25fMulti(effectiveQueries, decaySecondary);
  const bm25fEvents = new Map<string, number>();
  if (substantiveQuery) {
    for (const eventId of events.keys()) {
      const raw = bm25RawByDoc.get(eventId) ?? 0;
      if (raw > 0) bm25fEvents.set(eventId, raw);
    }
  }
  const spanDirectScores = new Map<string, number>();
  const runnersUp = new Map<string, number>();
  for (const span of spans.values()) {
    if (!isSubstantiveSpanMatch(span, retrievalIndex.entityTrie)) continue;
    const sRaw = substantiveQuery ? (bm25RawByDoc.get(span.id) ?? 0) : 0;
    const sVec = nodeHasVector.has(span.id) ? (nodeVectorScores.get(span.id) ?? 0) : 0;
    if (sRaw >= dynamicThresholds.bm25f * 0.5 || sVec >= CHANNEL_MIN_SIGNIFICANCE.vector) {
      spanDirectScores.set(span.id, Math.max(sRaw, sVec * 3));
    }
    if (sRaw > 0 && span.eventIds.length > 0) {
      const mapped = sRaw * 0.95;
      for (const evId of span.eventIds) {
        if (!events.has(evId)) continue;
        const prev = bm25fEvents.get(evId) ?? 0;
        runnersUp.set(evId, Math.max(runnersUp.get(evId) ?? 0, Math.min(prev, mapped)));
        bm25fEvents.set(evId, Math.max(prev, mapped));
      }
    }
  }
  // A second supporting source contributes at most 15%, independent of traversal order.
  for (const [id, second] of runnersUp) bm25fEvents.set(id, bm25fEvents.get(id)! + 0.15 * second);

  // 2. Entity channel: matched query entities + planner entities (+ activeEntityAnchors on `continue`)
  const entityConfById = entityChannelEnabled
    ? retrievalIndex.matchEntitiesMulti(effectiveQueries, decaySecondary)
    : new Map<string, number>();
  if (entityChannelEnabled) {
    for (const id of request.plannerEntityIds ?? []) {
      if (retrievalIndex.docTypes.get(id) === 'entity') {
        entityConfById.set(id, Math.max(entityConfById.get(id) ?? 0, 1.0));
      }
    }
    if (intent.primary === 'continue' && entityConfById.size === 0) {
      for (const { entityId, weight } of request.activeEntityAnchors ?? []) {
        if (retrievalIndex.docTypes.get(entityId) === 'entity' && Number.isFinite(weight) && weight > 0) {
          entityConfById.set(entityId, Math.max(entityConfById.get(entityId) ?? 0, Math.min(1, weight) * 0.8));
        }
      }
    }
    if (input.multiTimepoint) {
      // A rewrite can omit the name from the original question.
      for (const id of intent.explicitEntityIds) {
        if (retrievalIndex.docTypes.get(id) === 'entity') entityConfById.set(id, 1);
      }
    }
    // A secondary query or planner rewrite may mention an explicitly omitted entity again.
    for (const id of intent.excludedEntityIds ?? []) entityConfById.delete(id);
  }
  const entityEvents = entityChannelEnabled
    ? expandEntityChannel(entityConfById, events, {
      multiTimepoint: input.multiTimepoint, turningPointFloors: input.turningPointFloors,
      milestoneEventIds: input.multiTimepoint ? new Set(chapters.flatMap(c => c.milestoneEventIds)) : undefined,
      entityStats: retrievalIndex.entityStats, explicitEntityIds: new Set(intent.explicitEntityIds), openLoopIds: input.openLoopIds,
    })
    : new Map<string, number>();

  // 3. Concept channel
  const conceptEvents = searchQueries(effectiveQueries, decaySecondary, retrievalIndex.searchConcepts);

  // 4. OpenLoop channel (only include background active entities for prospective / continue intents)
  const loopActiveEntities = new Set<string>([
    ...intent.explicitEntityIds,
    ...(request.plannerEntityIds ?? []),
  ]);
  if (intent.primary === 'prospective' || intent.kinds.includes('prospective') || intent.primary === 'continue') {
    for (const id of intent.activeEntityIds) loopActiveEntities.add(id);
    for (const { entityId } of request.activeEntityAnchors ?? []) loopActiveEntities.add(entityId);
  }
  for (const id of intent.excludedEntityIds ?? []) loopActiveEntities.delete(id);
  // 参与者先验和规划器加分只用于排序，不能作为触发条件的独立证据。
  const lexicalLoops = searchQueries(loopQueries, decaySecondary, q => retrievalIndex.searchOpenLoops(q));
  const openLoopEvents = loopActiveEntities.size
    ? searchQueries(loopQueries, decaySecondary, q => retrievalIndex.searchOpenLoops(q, loopActiveEntities))
    : lexicalLoops;
  const directOpenLoopIds = new Set<string>();
  const primary = normalizeForIndex(loopQueries[0] ?? '').trim();
  const rewritten = normalizeForIndex(effectiveQueries[0] ?? '').trim();
  for (const id of input.openLoopIds ?? lexicalLoops.keys()) {
    const loop = events.get(id)?.openLoop;
    if (!loop) continue;
    // 仅有一个开放伏笔时 IDF 可能很低，完整口令仍是直接证据。
    const condition = normalizeForIndex(loop.triggerCondition).trim();
    const exact = condition && (primary === condition || rewritten === condition);
    if (!exact && (lexicalLoops.get(id) ?? 0) < CHANNEL_MIN_SIGNIFICANCE.openLoop) continue;
    directOpenLoopIds.add(id);
    openLoopEvents.set(id, Math.max(openLoopEvents.get(id) ?? 0, CHANNEL_MIN_SIGNIFICANCE.openLoop));
  }
  for (const id of request.plannerLoopIds ?? []) {
    if (input.openLoopIds?.has(id) ?? isPendingLoop(events.get(id)?.openLoop)) {
      openLoopEvents.set(id, Math.max(openLoopEvents.get(id) ?? 0, 4.0));
    }
  }

  // 5. Vector channel (direct event embeddings + span embeddings mapped to span.eventIds)
  const hasVectorQuery = queryEmbeddings.some(hasValidNorm);
  const vectorEvents = new Map<string, number>();
  let hasMatchingEventEmbeddings = false;
  if (hasVectorQuery) {
    for (const eventId of events.keys()) {
      if (!nodeHasVector.has(eventId)) continue;
      hasMatchingEventEmbeddings = true;
      // Keep valid zero similarities in the distribution. Missing vectors get no vote.
      vectorEvents.set(eventId, nodeVectorScores.get(eventId) ?? 0);
    }
    for (const span of spans.values()) {
      if (!nodeHasVector.has(span.id) || span.eventIds.length === 0 || !isSubstantiveSpanMatch(span, retrievalIndex.entityTrie)) continue;
      const score = nodeVectorScores.get(span.id) ?? 0;
      for (const evId of span.eventIds) {
        if (!events.has(evId)) continue;
        hasMatchingEventEmbeddings = true;
        const mapped = score * 0.95;
        if (mapped > (vectorEvents.get(evId) ?? -1)) {
          vectorEvents.set(evId, mapped);
        }
      }
    }
  }

  // 6. Chapter direct scores for chapter significance gating
  const chapterDirectScores = new Map<string, number>();
  for (const chapter of chapters) {
    const cRaw = bm25RawByDoc.get(chapter.id) ?? 0;
    const cVec = nodeHasVector.has(chapter.id) ? (nodeVectorScores.get(chapter.id) ?? 0) : 0;
    if (cRaw >= dynamicThresholds.chapter || cVec >= CHANNEL_MIN_SIGNIFICANCE.vector) {
      chapterDirectScores.set(chapter.id, Math.max(cRaw, cVec * 4));
    }
  }

  return {
    bm25RawByDoc,
    entityConfById,
    bm25fEvents,
    entityEvents,
    conceptEvents,
    openLoopEvents,
    directOpenLoopIds,
    vectorEvents,
    spanDirectScores,
    chapterDirectScores,
    hasVectorQuery,
    hasMatchingEventEmbeddings,
    entityChannelEnabled,
    effectiveQueries,
    dynamicThresholds,
  };
}

/** Independent multi-character matches in the existing postings, counted once per
 * document and term. Mask names so an entity cannot vote again through its bigrams.
 * Squared normalized IDF discounts repeated scene vocabulary even in long queries. */
function contentCoverage(index: RetrievalIndex, text: string, minWeight: number): Map<string, number> {
  const { bm25f, entityTrie } = index;
  const maxIdf = Math.log((bm25f.size + 1) / 1.5);
  const scores = new Map<string, number>();
  const { tokens } = tokenizeText(entityTrie.withoutMentions(text), undefined, { emitIdentifierParts: false });
  for (const token of new Set(tokens)) {
    if (token.length < 2 || /^\d{1,2}$/.test(token)) continue;
    const idf = bm25f.computeIdf(token);
    if (!idf) continue;
    const weight = IDENTIFIER_RE.test(token) ? 1 : Math.max(minWeight, (idf / maxIdf) ** 2);
    let previous = -1;
    for (const { docIdx, docId } of bm25f.getPostings(token)) {
      if (docIdx === previous) continue;
      previous = docIdx;
      scores.set(docId, Math.min(1, (scores.get(docId) ?? 0) + weight));
    }
  }
  return scores;
}

/** One observation per far event, after aligning spans and taking the best query match. */
function standoutVectorThreshold(
  vectors: ReadonlyMap<string, number>, events: ReadonlyMap<string, EventNode>, farFloors: ReadonlySet<number>,
): number {
  const samples: number[] = [];
  for (const [id, score] of vectors) {
    const event = events.get(id);
    if (event && farFloors.has(event.floorId)) samples.push(score);
  }
  const n = samples.length;
  if (!n) return Infinity;
  if (n === 1) return 1 - 1e-6;
  samples.sort((a, b) => a - b);
  const p75 = samples[Math.floor(0.75 * (n - 1))];
  const mean = samples.reduce((sum, x) => sum + x, 0) / n;
  const std = Math.sqrt(samples.reduce((sum, x) => sum + (x - mean) ** 2, 0) / n);
  // With fewer than six observations, lean towards an exact match while
  // relaxing the two-sigma test, which a single peak cannot always reach.
  const confidence = Math.min(1, (n - 1) / (VECTOR_BASELINE_SIZE - 1));
  const minCosine = 0.72;
  return Math.max(1 - (1 - minCosine) * confidence, p75 + 0.22, mean + 2 * confidence * std);
}

export function scoreEventEvidence(input: {
  multiTimepoint?: boolean;
  chapters?: readonly ChapterSummaryNode[];
  drillDown?: boolean;
  index: RetrievalIndex;
  selection: EffectiveQuerySelection;
  queryText: string;
  intent: LocalRecallIntent;
  direct: DirectChannelBundle;
  events: ReadonlyMap<string, EventNode>;
  spans: ReadonlyMap<string, EvidenceSpan>;
  entities: ReadonlyMap<string, EntityNode>;
  sceneIds: ReadonlySet<string>;
  farFloors: ReadonlySet<number>;
  plannerEntityIds?: readonly string[];
  plannerLoopIds?: readonly string[];
  prospective: ReadonlyMap<string, number>;
}) {
  const { index, selection, intent, direct, events, entities, sceneIds, farFloors } = input;
  const explicit = new Set(intent.explicitEntityIds);
  const planned = new Set(input.plannerEntityIds);
  const loops = new Set(input.plannerLoopIds);
  const isHub = (id: string) => index.entityStats.get(id)?.isHub === true;
  const isCharacter = (id: string) => entities.get(id)?.kind === 'character';
  const focus = new Set([...sceneIds].filter(id => !isHub(id)));
  const namedActors = new Set([...explicit].filter(id => isCharacter(id) && (!isHub(id) || !sceneIds.has(id))));
  const sceneActors = new Set([...focus].filter(isCharacter));
  const overview = intent.kinds.includes('overview');
  const small = index.totalEventFloors < HUB_MIN_FLOORS;
  const vectorThreshold = intent.primary === 'low_info' || intent.primary === 'continue'
    ? Infinity : standoutVectorThreshold(direct.vectorEvents, events, farFloors);
  // In a tiny history a genuine phrase may occur in every document. Two
  // distinct bigrams can corroborate an exact vector even when IDF vanishes.
  // Check the original text too, without shifting embeddings for rewrites.
  const tinyVectorPool = direct.hasMatchingEventEmbeddings && events.size < VECTOR_BASELINE_SIZE;
  const contentQueries = tinyVectorPool && !selection.decaySecondary
    ? [retrievalText(input.queryText), ...selection.queries] : selection.queries;
  const content = searchQueries(contentQueries, selection.decaySecondary, query => contentCoverage(index, query, tinyVectorPool ? 0.125 : 0));
  const conflicts = new Set<string>();
  // A shared description can be rare enough to qualify on its own. Check the
  // original request against full identifiers before admitting a prefix hit.
  if (/[0-9０-９]/.test(input.queryText)) {
    const byPrefix = new Map<string, Set<string>>();
    for (const token of tokenizeText(input.queryText, undefined, { emitIdentifierParts: false }).tokens) {
      const prefix = SERIAL_TOKEN_RE.exec(token)?.[1];
      if (!prefix) continue;
      let serials = byPrefix.get(prefix);
      if (!serials) byPrefix.set(prefix, serials = new Set());
      serials.add(token);
    }
    for (const [prefix, serials] of byPrefix) {
      const matching = new Set<string>();
      for (const serial of serials) {
        for (const { docId } of index.bm25f.getPostings(serial)) matching.add(docId);
      }
      for (const posting of index.bm25f.getPostings(prefix)) {
        if (posting.serialPrefix && !matching.has(posting.docId)) conflicts.add(posting.docId);
      }
    }
  }
  const excluded = new Set(intent.excludedEntityIds);
  for (const pid of excluded) {
    conflicts.add(pid);
    for (const { docId } of index.bm25f.getPostings(ENTITY_TOKEN_PREFIX + pid)) conflicts.add(docId);
  }
  // A named object can occur in an atom without being an actor or target.
  // Count each explicit entity once, even if it occurs in several fields.
  const mentions = new Map<string, Set<string>>();
  for (const pid of explicit) {
    for (const { docId } of index.bm25f.getPostings(ENTITY_TOKEN_PREFIX + pid)) {
      if (!events.has(docId)) continue;
      let matched = mentions.get(docId);
      if (!matched) mentions.set(docId, matched = new Set());
      matched.add(pid);
    }
  }
  for (const span of input.spans.values()) {
    if (conflicts.has(span.id) || (excluded.size && span.entityIds.some(id => excluded.has(id)))) {
      conflicts.add(span.id);
      continue;
    }
    if (!isSubstantiveSpanMatch(span, index.entityTrie)) continue;
    const support = content.get(span.id);
    if (support) for (const id of span.eventIds) content.set(id, Math.max(content.get(id) ?? 0, support));
  }
  // Apply the same admission rule to both the displayed chapter and its event support.
  const { chapterDirectScores } = direct;
  if (!small && !overview && chapterDirectScores.size) {
    for (const chapter of input.chapters ?? []) {
      if ((content.get(chapter.id) ?? 0) < 0.5 && !chapter.keyEntityIds.some(id => explicit.has(id))) {
        chapterDirectScores.delete(chapter.id);
      }
    }
  }
  const chapterScore = (chapter: ChapterSummaryNode) => chapterDirectScores.get(chapter.id) ?? 0;
  const drills = !input.drillDown ? [] : (input.chapters ?? [])
    .filter(c => !conflicts.has(c.id) && chapterScore(c) >= direct.dynamicThresholds.chapter)
    .sort((a, b) => chapterScore(b) - chapterScore(a) || a.id.localeCompare(b.id)).slice(0, 2)
    .map(chapter => ({ chapter, milestones: new Set(chapter.milestoneEventIds), candidates: [] as EventNode[] }));
  const scores = new Map<string, number>();
  for (const event of events.values()) {
    if (!farFloors.has(event.floorId)) continue;
    const id = event.id;
    const participants = [...event.actorIds, ...event.targetIds];
    const lexical = content.get(id) ?? 0;
    // Sharing just one name with a conjunction is weaker than matching the
    // whole question. Both lexical evidence and causal edges can fill the gap.
    let named = 0, targeted = false, recalledObject = false;
    if (explicit.size) {
      const matched = mentions.get(id) ?? new Set<string>();
      for (const pid of participants) if (explicit.has(pid)) matched.add(pid);
      named = Math.sqrt(matched.size / explicit.size);
      for (const pid of matched) {
        if (namedActors.has(pid)) targeted = true;
        if (!isCharacter(pid) && !sceneIds.has(pid) && !isHub(pid)) recalledObject = true;
      }
    } else if (planned.size && participants.some(pid => planned.has(pid) && !isHub(pid))) named = 1;
    const otherActor = participants.some(pid => isCharacter(pid) && !isHub(pid) && !sceneIds.has(pid) && !explicit.has(pid));
    // A shared prop or a recurring supporting actor cannot substitute for the
    // named character. A distinctive clue can still point outside the scene.
    const missingCast = namedActors.size ? !targeted
      : sceneActors.size ? event.actorIds.filter(pid => sceneActors.has(pid)).length * 2 < sceneActors.size
        : !participants.some(pid => focus.has(pid));
    const trigger = direct.openLoopEvents.get(id) ?? 0;
    const requestedLoop = loops.has(id) && trigger > 0;
    const castConflict = !overview && !requestedLoop && !recalledObject && lexical < STRONG_CONTENT_EVIDENCE
      && otherActor && (namedActors.size > 0 || focus.size > 0) && missingCast;
    if (excluded.size && participants.some(pid => excluded.has(pid))) conflicts.add(id);
    // A different cast prevents an independent hit, but can still supply a
    // real cause or an actor's knowledge gap. Explicit exclusions are absolute.
    if (conflicts.has(id) || (!small && castConflict)) continue;

    for (const { chapter, candidates } of drills) {
      if (event.floorId >= chapter.floorStart && event.floorId <= chapter.floorEnd) candidates.push(event);
    }
    let contextual = 0;
    for (const pid of participants) {
      if (!focus.has(pid) || explicit.has(pid)) continue;
      const confidence = direct.entityConfById.get(pid) ?? 0;
      contextual = Math.max(contextual, confidence * (index.entityStats.get(pid)?.specificity ?? 1));
    }
    const bm25 = (direct.bm25fEvents.get(id) ?? 0) / direct.dynamicThresholds.bm25f;
    const concept = (direct.conceptEvents.get(id) ?? 0) / direct.dynamicThresholds.concept;
    const cosine = direct.vectorEvents.get(id) ?? 0;
    const vector = Math.max(0, (cosine - CHANNEL_MIN_SIGNIFICANCE.vector) / (1 - CHANNEL_MIN_SIGNIFICANCE.vector));
    const loop = direct.directOpenLoopIds.has(id) ? Math.max(0.5, Math.min(1, trigger / 3))
      : trigger >= CHANNEL_MIN_SIGNIFICANCE.openLoop && (lexical >= 0.25 || input.prospective.has(id))
      ? Math.min(1, trigger / 3) : 0;
    const anchor = small && participants.some(pid => sceneIds.has(pid)) ? 0.5 : 0;
    const evolution = input.multiTimepoint && direct.entityEvents.has(id) && participants.some(pid => explicit.has(pid));
    const directHit = Math.max(evolution ? 0.85 : 0, lexical, 0.65 * named, 0.75 * contextual, anchor, loop,
      requestedLoop ? 1 : 0, overview ? 0.6 : 0,
      small ? Math.min(1, Math.max(bm25, concept)) : 0);
    // A standout can stand alone. Never count it twice as corroboration.
    const semantic = !castConflict && cosine >= vectorThreshold ? cosine : 0;
    const score = Math.max(semantic, directHit + 0.25 * vector + 0.2 * named * lexical);
    if (score >= 0.5) scores.set(id, score);
  }
  // Only candidates that passed the far-floor, conflict and cast checks above can inherit
  // support. Keep chapter drill-down isolated from raw BM25F so it never distorts channel peaks.
  const chapterDrillScores = new Map<string, number>();
  for (const { chapter, milestones, candidates } of drills) {
    const alignment = (id: string) => Math.max(content.get(id) ?? 0, direct.vectorEvents.get(id) ?? 0);
    candidates.sort((a, b) => Number(milestones.has(b.id)) - Number(milestones.has(a.id))
      || alignment(b.id) - alignment(a.id) || b.salience - a.salience || a.id.localeCompare(b.id));
    const chapterRank = chapterScore(chapter);
    for (const { id } of candidates.slice(0, 6)) {
      const support = milestones.has(id) ? 0.75 : 0.5;
      chapterDrillScores.set(id, Math.max(chapterDrillScores.get(id) ?? 0, support * (1 + Math.min(0.25, chapterRank / 100))));
    }
  }
  return { scores, conflicts, content, chapterDrillScores };
}

export interface FusedEventCandidate {
  eventId: string;
  fusionScore: number;
  channelRanks: Partial<Record<RecallChannelId, number>>;
  fusionReasons: string[];
  isStrongDirectHit: boolean;
}

export interface FuseEventCandidatesInput {
  intent: RecallIntent;
  /** Qualified far roots and their absolute evidence, before any top-K or RRF. */
  evidence?: ReadonlyMap<string, number>;
  /** Auxiliary Epic chapter drill-down scores isolated from raw lexical channel gating. */
  chapterDrillEvents?: ReadonlyMap<string, number>;
  events: ReadonlyMap<string, EventNode>;
  channels: {
    bm25f: ReadonlyMap<string, number>;
    entity: ReadonlyMap<string, number>;
    concept: ReadonlyMap<string, number>;
    openLoop: ReadonlyMap<string, number>;
    vector: ReadonlyMap<string, number>;
    ppr: ReadonlyMap<string, number>;
  };
  /** Optional channel availability metadata for accurate skip reasons. */
  channelAvailability?: {
    entityEnabled?: boolean;
    hasVectorQuery?: boolean;
    hasMatchingEventEmbeddings?: boolean;
  };
  /** Explicit planner entity/loop anchors that override empty/low-info suppression. */
  hasPlannerAnchor?: boolean;
  hasDirectOpenLoop?: boolean;
  /** Whether a chapter passed direct significance gating (prevents suppressing valid overview/chapter queries). */
  hasSignificantChapter?: boolean;
  /** Whether a standalone span passed direct significance gating (prevents suppressing exact span-only hits). */
  hasSignificantSpan?: boolean;
  /** A current state or knowledge gap directly linked to a named entity. */
  hasStructuralEvidence?: boolean;
  fusionMode?: RecallFusionMode;
  rrfK?: number;
  channelTopK?: number;
  eventPoolSize?: number;
  enableEmptyGating?: boolean;
  minSignificanceOverrides?: Partial<Record<RecallChannelId, number>>;
}

export interface EventFusionResult {
  candidates: FusedEventCandidate[];
  candidateMap: Map<string, FusedEventCandidate>;
  activeChannels: RecallChannelId[];
  skippedChannels: Array<{ channel: RecallChannelId; reason: string }>;
  channelWeights: Record<RecallChannelId, number>;
  suppressFarRecall: boolean;
  suppressReason: string | null;
}

/**
 * Perform event-ID aligned candidate union, weak-channel gating, empty/low-info gating,
 * and intent-weighted (or uniform) Reciprocal Rank Fusion (RRF):
 *   RRF(d) = Σ_{c ∈ activeChannels, d ∈ rank_c} w_c(intent) / (k + rank_c(d))
 */
export function fuseEventCandidates(input: FuseEventCandidatesInput): EventFusionResult {
  const {
    intent,
    events,
    channels,
    channelAvailability,
    hasPlannerAnchor = false,
    hasSignificantChapter = false,
    hasSignificantSpan = false,
  } = input;

  const fusionMode = input.fusionMode ?? 'intent_rrf';
  const rrfK = input.rrfK !== undefined && Number.isFinite(input.rrfK) && input.rrfK > 0
    ? input.rrfK
    : DEFAULT_RRF_K;
  const channelTopK = Math.max(1, input.channelTopK ?? DEFAULT_CHANNEL_TOP_K);
  const eventPoolSize = Math.max(1, input.eventPoolSize ?? DEFAULT_EVENT_POOL_SIZE);
  const enableEmptyGating = input.enableEmptyGating ?? true;

  const activeChannels: RecallChannelId[] = [];
  const skippedChannels: Array<{ channel: RecallChannelId; reason: string }> = [];
  const rankedByChannel = new Map<RecallChannelId, Array<{ eventId: string; rawScore: number }>>();

  for (const ch of RECALL_CHANNEL_IDS) {
    if (ch === 'entity' && channelAvailability?.entityEnabled === false) {
      skippedChannels.push({ channel: ch, reason: 'disabled' });
      continue;
    }
    if (ch === 'vector') {
      if (channelAvailability?.hasVectorQuery === false) {
        skippedChannels.push({ channel: ch, reason: 'no_vector_query' });
        continue;
      }
      if (channelAvailability?.hasMatchingEventEmbeddings === false) {
        skippedChannels.push({ channel: ch, reason: 'no_matching_embeddings' });
        continue;
      }
    }

    const rawMap = channels[ch];
    if (!rawMap) {
      skippedChannels.push({ channel: ch, reason: 'empty' });
      continue;
    }
    const minSig = input.minSignificanceOverrides?.[ch] ?? CHANNEL_MIN_SIGNIFICANCE[ch];
    const entries: Array<{ eventId: string; rawScore: number }> = [];
    let peak = 0;

    for (const [eventId, rawScore] of rawMap) {
      if (!events.has(eventId) || !Number.isFinite(rawScore) || rawScore <= 0) continue;
      if (input.evidence && !input.evidence.has(eventId)) continue;
      if (rawScore > peak) peak = rawScore;
      entries.push({ eventId, rawScore });
    }

    if (entries.length === 0) {
      skippedChannels.push({ channel: ch, reason: ch === 'ppr' ? 'zero_ppr' : 'empty' });
      continue;
    }

    if (peak < minSig) {
      skippedChannels.push({ channel: ch, reason: 'below_significance' });
      continue;
    }

    // Keep items that are meaningful relative to both minSig and the channel peak,
    // pruning long-tail single-character noise when a strong lexical/concept match exists.
    const itemFloor = ch === 'ppr' || ch === 'openLoop'
      ? minSig
      : ch === 'bm25f' || ch === 'concept'
        ? Math.max(minSig * 0.45, peak * 0.2)
        : Math.min(minSig * 0.6, peak * 0.35);
    const filtered = entries.filter(item => item.rawScore >= itemFloor);
    filtered.sort((a, b) => {
      if (Math.abs(b.rawScore - a.rawScore) > 1e-9) return b.rawScore - a.rawScore;
      const evA = events.get(a.eventId)!;
      const evB = events.get(b.eventId)!;
      if (Math.abs(evB.salience - evA.salience) > 1e-6) return evB.salience - evA.salience;
      if (evB.floorId !== evA.floorId) return evB.floorId - evA.floorId;
      return a.eventId.localeCompare(b.eventId);
    });

    activeChannels.push(ch);
    rankedByChannel.set(ch, filtered.slice(0, channelTopK));
  }

  // Empty / low-info gating (does NOT affect @BRIDGE or explicit short `continue`).
  // PPR expansion never counts as direct evidence.
  const hasExplicitAnchor = intent.explicitEntityIds.length > 0 || hasPlannerAnchor;
  const structuralQuery = intent.explicitEntityIds.length > 0
    && (input.hasStructuralEvidence || intent.kinds.includes('state') || intent.kinds.includes('epistemic'));
  const activeDirectChannels = activeChannels.filter(ch => ch !== 'ppr');
  let suppressFarRecall = false;
  let suppressReason: string | null = null;

  if (enableEmptyGating && !input.hasDirectOpenLoop) {
    if (
      intent.primary === 'low_info'
      && !hasExplicitAnchor
      && (intent.confidence >= 0.8 || (activeDirectChannels.length === 0 && !hasSignificantChapter && !hasSignificantSpan))
    ) {
      suppressFarRecall = true;
      suppressReason = 'low_info_no_anchor';
    } else if (input.evidence?.size === 0 && !hasSignificantChapter && !hasSignificantSpan && !structuralQuery) {
      suppressFarRecall = true;
      suppressReason = 'no_qualified_far_evidence';
    } else if (
      intent.primary !== 'continue'
      && !hasExplicitAnchor
      && !hasSignificantChapter
      && !hasSignificantSpan
      && activeDirectChannels.length === 0
    ) {
      suppressFarRecall = true;
      suppressReason = 'no_significant_direct_evidence';
    }
  }

  // Compute channel weights normalized strictly over `activeChannels`
  const channelWeights = zeroChannelRecord();
  if (activeChannels.length > 0) {
    if (fusionMode === 'uniform_rrf') {
      const uniform = 1 / activeChannels.length;
      for (const ch of activeChannels) channelWeights[ch] = uniform;
    } else {
      const intentWeights = getIntentChannelWeights(intent, activeChannels);
      for (const ch of activeChannels) channelWeights[ch] = intentWeights[ch];
    }
  }

  // Build candidate union & compute exact RRF score
  const unionMap = new Map<string, {
    eventId: string;
    fusionScore: number;
    channelRanks: Partial<Record<RecallChannelId, number>>;
    fusionReasons: string[];
    isStrongDirectHit: boolean;
    channelCount: number;
  }>();

  for (const ch of activeChannels) {
    const list = rankedByChannel.get(ch)!;
    const weight = channelWeights[ch];
    for (let i = 0; i < list.length; i++) {
      const { eventId, rawScore } = list[i];
      const rank = i + 1; // 1-indexed rank
      let entry = unionMap.get(eventId);
      if (!entry) {
        entry = {
          eventId,
          fusionScore: 0,
          channelRanks: {},
          fusionReasons: [],
          isStrongDirectHit: false,
          channelCount: 0,
        };
        unionMap.set(eventId, entry);
      }
      entry.fusionScore += weight * (input.evidence?.get(eventId) ?? 1) / (rrfK + rank);
      entry.channelRanks[ch] = rank;
      entry.fusionReasons.push(`${ch}#${rank}`);
      entry.channelCount++;

      if (ch === 'bm25f' || ch === 'openLoop' || ch === 'vector') {
        const strongCfg = STRONG_DIRECT_THRESHOLDS[ch];
        if (rank <= strongCfg.maxRank && rawScore >= strongCfg.minRaw) {
          entry.isStrongDirectHit = true;
          entry.fusionReasons.push(`strong_direct:${ch}`);
        }
      }
    }
  }

  if (!suppressFarRecall && input.chapterDrillEvents?.size) {
    const drilled = [...input.chapterDrillEvents.entries()]
      .filter(([eventId, score]) => events.has(eventId) && score > 0)
      .sort((a, b) => b[1] - a[1]
        || (events.get(b[0])!.salience - events.get(a[0])!.salience)
        || a[0].localeCompare(b[0]));
    for (let i = 0; i < drilled.length; i++) {
      const [eventId, rawSupport] = drilled[i];
      const rank = i + 1;
      let entry = unionMap.get(eventId);
      if (!entry) {
        entry = {
          eventId,
          fusionScore: 0,
          channelRanks: {},
          fusionReasons: [],
          isStrongDirectHit: false,
          channelCount: 0,
        };
        unionMap.set(eventId, entry);
      }
      entry.fusionScore += 0.15 * Math.min(1, rawSupport) / (rrfK + rank);
      entry.fusionReasons.push(`chapter_drill#${rank}`);
    }
  }

  const allCandidates = [...unionMap.values()].sort((a, b) => {
    if (Math.abs(b.fusionScore - a.fusionScore) > 1e-12) return b.fusionScore - a.fusionScore;
    if (a.isStrongDirectHit !== b.isStrongDirectHit) return Number(b.isStrongDirectHit) - Number(a.isStrongDirectHit);
    if (b.channelCount !== a.channelCount) return b.channelCount - a.channelCount;
    const pprDiff = (channels.ppr.get(b.eventId) ?? 0) - (channels.ppr.get(a.eventId) ?? 0);
    if (Math.abs(pprDiff) > 1e-12) return pprDiff;
    const evA = events.get(a.eventId)!;
    const evB = events.get(b.eventId)!;
    if (Math.abs(evB.salience - evA.salience) > 1e-6) return evB.salience - evA.salience;
    return a.eventId.localeCompare(b.eventId);
  });

  // Retain top `eventPoolSize`, guaranteeing all `isStrongDirectHit` events survive (fixes V5①)
  let pooled = allCandidates.slice(0, eventPoolSize);
  if (allCandidates.length > eventPoolSize) {
    const missingStrong = allCandidates.slice(eventPoolSize).filter(c => c.isStrongDirectHit);
    if (missingStrong.length > 0) {
      const totalStrong = pooled.filter(c => c.isStrongDirectHit).length + missingStrong.length;
      const keptNonStrongLimit = Math.max(0, eventPoolSize - totalStrong);
      const nextPool: typeof pooled = [];
      let nonStrongCount = 0;
      for (const c of pooled) {
        if (c.isStrongDirectHit) {
          nextPool.push(c);
        } else if (nonStrongCount < keptNonStrongLimit) {
          nextPool.push(c);
          nonStrongCount++;
        }
      }
      for (const s of missingStrong) {
        nextPool.push(s);
      }
      pooled = nextPool;
    }
  }

  const candidates: FusedEventCandidate[] = pooled.map(
    ({ eventId, fusionScore, channelRanks, fusionReasons, isStrongDirectHit }) => ({
      eventId,
      fusionScore,
      channelRanks,
      fusionReasons,
      isStrongDirectHit,
    }),
  );
  const candidateMap = new Map<string, FusedEventCandidate>(candidates.map(c => [c.eventId, c]));

  return {
    candidates,
    candidateMap,
    activeChannels,
    skippedChannels,
    channelWeights,
    suppressFarRecall,
    suppressReason,
  };
}

function hasValidNorm(vector: ArrayLike<number>): boolean {
  let squared = 0;
  for (let i = 0; i < vector.length; i++) squared += vector[i] ** 2;
  return squared > 0 && Number.isFinite(squared);
}

/** Preserve zero similarities between valid vectors, including orthogonal pairs. */
export function computeNodeVectorScores(
  documents: ReadonlyArray<{ id: string; embedding?: ArrayLike<number> }>,
  queryEmbeddings: readonly number[][],
  selection?: EffectiveQuerySelection,
): { scores: Map<string, number>; hasVector: Set<string> } {
  const scores = new Map<string, number>();
  const hasVector = new Set<string>();
  if (queryEmbeddings.length === 0) return { scores, hasVector };
  const weights = queryEmbeddings.map((q, i) => hasValidNorm(q)
    ? querySourceWeight(i, selection?.decaySecondary ?? false, selection?.queries[i]) : 0);

  for (const doc of documents) {
    if (!doc.embedding) continue;
    const dim = doc.embedding.length;
    if (!hasValidNorm(doc.embedding)) continue;
    let matched = false;
    let best = 0;
    for (let i = 0; i < queryEmbeddings.length; i++) {
      const q = queryEmbeddings[i];
      if (!weights[i] || q.length !== dim) continue;
      matched = true;
      const sim = cosineSimilarity(q, doc.embedding) * weights[i];
      if (sim > best) best = sim;
    }
    if (matched) {
      hasVector.add(doc.id);
      if (best > 0) scores.set(doc.id, best);
    }
  }
  return { scores, hasVector };
}

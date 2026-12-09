/**
 * Multi-channel candidate union, weak-channel gating, event-ID alignment,
 * and intent-weighted Reciprocal Rank Fusion (RRF) for MemoGraph Next (WP3).
 *
 * Addresses empirical bottlenecks V3 (cross-type lexicalMax suppression & weak-group
 * seed mass hijacking) and V5① (strong direct hits drowned out by PPR-only truncation).
 */

import type { ChapterSummaryNode, EventNode, EvidenceSpan } from '../types/graph';
import type {
  RecallChannelId,
  RecallFusionMode,
  RecallIntent,
  RecallIntentKind,
  RecallRequest,
} from '../types/recall';
import { cosineSimilarity } from './bm25';
import { isShortContinueMessage } from './queryPlanner';
import type { RetrievalIndex } from './retrievalIndex';

export const CORE_RECALL_CHANNEL_IDS: readonly RecallChannelId[] = [
  'bm25f',
  'entity',
  'concept',
  'openLoop',
  'vector',
  'ppr',
];

export const RECALL_CHANNEL_IDS: readonly RecallChannelId[] = [
  ...CORE_RECALL_CHANNEL_IDS,
  'pmi',
  'prf',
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

export const CHANNEL_MIN_SIGNIFICANCE: Record<RecallChannelId, number> = {
  bm25f: 0.8,
  entity: 0.25,
  concept: 0.65,
  openLoop: 1.15,
  vector: 0.38,
  ppr: 1e-6,
  pmi: 0.45,
  prf: 0.25,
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
  fact:        { bm25f: 0.36, entity: 0.22, concept: 0.08, openLoop: 0.06, vector: 0.22, ppr: 0.16, pmi: 0.05, prf: 0.08 },
  state:       { bm25f: 0.28, entity: 0.28, concept: 0.06, openLoop: 0.08, vector: 0.18, ppr: 0.24, pmi: 0.05, prf: 0.08 },
  history:     { bm25f: 0.30, entity: 0.24, concept: 0.06, openLoop: 0.06, vector: 0.18, ppr: 0.24, pmi: 0.05, prf: 0.10 },
  causal:      { bm25f: 0.26, entity: 0.16, concept: 0.08, openLoop: 0.06, vector: 0.18, ppr: 0.34, pmi: 0.05, prf: 0.11 },
  epistemic:   { bm25f: 0.26, entity: 0.22, concept: 0.06, openLoop: 0.06, vector: 0.18, ppr: 0.32, pmi: 0.05, prf: 0.10 },
  prospective: { bm25f: 0.20, entity: 0.14, concept: 0.12, openLoop: 0.38, vector: 0.16, ppr: 0.16, pmi: 0.05, prf: 0.08 },
  overview:    { bm25f: 0.24, entity: 0.22, concept: 0.12, openLoop: 0.10, vector: 0.16, ppr: 0.26, pmi: 0.07, prf: 0.08 },
  continue:    { bm25f: 0.24, entity: 0.22, concept: 0.10, openLoop: 0.18, vector: 0.18, ppr: 0.26, pmi: 0.07, prf: 0.08 },
  low_info:    { bm25f: 0.30, entity: 0.25, concept: 0.10, openLoop: 0.10, vector: 0.15, ppr: 0.10, pmi: 0.03, prf: 0.03 },
  unknown:     { bm25f: 0.30, entity: 0.16, concept: 0.16, openLoop: 0.10, vector: 0.24, ppr: 0.16, pmi: 0.07, prf: 0.08 },
};

const SECONDARY_BLEND_ELIGIBLE = new Set<RecallIntentKind>([
  'state',
  'history',
  'causal',
  'epistemic',
  'prospective',
  'overview',
]);

const DEICTIC_REF_RE = /(?:他们|她们|这个|那个|这些|那些|此事|那事|这次|那次|这件事|那件事|那天|那晚|当时|对方|前者|后者|上面|刚才|他|她|它)/u;

function zeroChannelRecord(): Record<RecallChannelId, number> {
  return { bm25f: 0, entity: 0, concept: 0, openLoop: 0, vector: 0, ppr: 0, pmi: 0, prf: 0 };
}

/**
 * Compute intent-aware channel weights normalized strictly over `activeChannels`
 * (defaults to the 6 core channels). Inactive channels always receive weight `0`,
 * ensuring missing optional or disabled experimental channels never penalize active ones.
 */
export function getIntentChannelWeights(
  intent: RecallIntent,
  activeChannels: readonly RecallChannelId[] = CORE_RECALL_CHANNEL_IDS,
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
  decaySecondary: boolean;
  usedRecentContext: boolean;
}

function uniqueTrimmed(texts: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of texts) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Select effective queries for WP3 direct retrieval while preventing unrelated `recentTexts`
 * from triggering false positives on `low_info` or self-contained out-of-story queries.
 */
export function selectEffectiveQueries(
  request: Pick<RecallRequest, 'queryText' | 'recentTexts' | 'queries'>,
  intent: RecallIntent,
  retrievalIndex: RetrievalIndex,
): EffectiveQuerySelection {
  if (request.queries?.length) {
    return {
      queries: uniqueTrimmed(request.queries),
      decaySecondary: false,
      usedRecentContext: false,
    };
  }

  const primary = request.queryText.trim();
  const recentSubstantive = uniqueTrimmed(
    request.recentTexts.filter(text => !isShortContinueMessage(text)),
  ).filter(text => text !== primary);

  if (intent.primary === 'low_info') {
    return {
      queries: primary ? [primary] : [],
      decaySecondary: true,
      usedRecentContext: false,
    };
  }

  if (intent.primary === 'continue') {
    const reversed = [...recentSubstantive].reverse().slice(0, 3);
    return {
      queries: reversed.length > 0 ? reversed : (primary ? [primary] : []),
      decaySecondary: true,
      usedRecentContext: reversed.length > 0,
    };
  }

  const compactLen = Array.from(primary.replace(/[\s\p{P}\p{S}]/gu, '')).length;
  const hasDeictic = DEICTIC_REF_RE.test(primary);

  if (!hasDeictic && intent.explicitEntityIds.length > 0 && compactLen >= 8) {
    const explicitSet = new Set(intent.explicitEntityIds);
    const matchingRecent = [...recentSubstantive].reverse().find(text =>
      [...retrievalIndex.matchEntities(text).keys()].some(id => explicitSet.has(id)),
    );
    return {
      queries: uniqueTrimmed([primary, ...(matchingRecent ? [matchingRecent] : [])]),
      decaySecondary: true,
      usedRecentContext: Boolean(matchingRecent),
    };
  }

  if (!hasDeictic && intent.explicitEntityIds.length === 0 && compactLen >= 6) {
    return {
      queries: primary ? [primary] : [],
      decaySecondary: true,
      usedRecentContext: false,
    };
  }

  return {
    queries: uniqueTrimmed([primary, ...[...recentSubstantive].reverse().slice(0, 2)]),
    decaySecondary: true,
    usedRecentContext: recentSubstantive.length > 0,
  };
}

export interface ExpandEntityChannelOptions {
  /** Max events expanded per matched entity to prevent high-degree protagonist flooding (default 12). */
  perEntityLimit?: number;
  /** Minimum entity match confidence to trigger expansion (default 0.25). */
  minEntityConfidence?: number;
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
  const eventOverlapCount = new Map<string, number>();

  for (const event of events.values()) {
    if (event.floorId > maxFloor) maxFloor = event.floorId;
    const seenInEvent = new Set<string>();
    let overlap = 0;
    for (const pid of event.actorIds) {
      if (seenInEvent.has(pid)) continue;
      seenInEvent.add(pid);
      if (qualifiedEntities.has(pid)) {
        overlap++;
        let list = entityToEvents.get(pid);
        if (!list) {
          list = [];
          entityToEvents.set(pid, list);
        }
        list.push(event);
      }
    }
    for (const pid of event.targetIds) {
      if (seenInEvent.has(pid)) continue;
      seenInEvent.add(pid);
      if (qualifiedEntities.has(pid)) {
        overlap++;
        let list = entityToEvents.get(pid);
        if (!list) {
          list = [];
          entityToEvents.set(pid, list);
        }
        list.push(event);
      }
    }
    if (overlap > 0) {
      eventOverlapCount.set(event.id, overlap);
    }
  }

  const hitEntityCount = new Map<string, number>();
  const sortedEntities = [...qualifiedEntities.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );

  for (const [entityId, conf] of sortedEntities) {
    const participating = entityToEvents.get(entityId);
    if (!participating || participating.length === 0) continue;

    const deg = participating.length;
    const hubFactor = 1 / (1 + Math.log2(1 + Math.max(0, deg - 4) / 4));

    const ranked = [...participating]
      .sort((a, b) => {
        const ovDiff = (eventOverlapCount.get(b.id) ?? 0) - (eventOverlapCount.get(a.id) ?? 0);
        if (ovDiff !== 0) return ovDiff;
        const loopDiff = Number(b.openLoop?.status === 'open') - Number(a.openLoop?.status === 'open');
        if (loopDiff !== 0) return loopDiff;
        const salDiff = b.salience - a.salience;
        if (Math.abs(salDiff) > 1e-6) return salDiff;
        if (b.floorId !== a.floorId) return b.floorId - a.floorId;
        return a.id.localeCompare(b.id);
      })
      .slice(0, perEntityLimit);

    for (let i = 0; i < ranked.length; i++) {
      const event = ranked[i];
      const recency = maxFloor > 0 ? Math.max(0, event.floorId) / maxFloor : 0;
      const openBonus = event.openLoop?.status === 'open' ? 0.08 : 0;
      const rankDecay = 1 / (1 + 0.06 * i);
      const contrib = conf * hubFactor * rankDecay * (0.55 + 0.25 * event.salience + 0.12 * recency + openBonus);
      result.set(event.id, (result.get(event.id) ?? 0) + contrib);
      hitEntityCount.set(event.id, (hitEntityCount.get(event.id) ?? 0) + 1);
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
      const rawLex = Number.isFinite(c.rawLexicalScore) ? Math.max(0, c.rawLexicalScore) : 0;
      const vec = c.hasVector && Number.isFinite(c.vectorScore) ? Math.max(0, c.vectorScore) : 0;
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
    for (const weight of options.anchors.values()) {
      if (Number.isFinite(weight) && weight > 0) {
        anchorSum += weight;
        if (weight > maxAnchor) maxAnchor = weight;
      }
    }
    if (anchorSum > 0) {
      const allocatedAnchorMass = anchorMassWeight * Math.min(1, maxAnchor);
      groupMasses.anchor = allocatedAnchorMass;
      for (const [id, weight] of options.anchors) {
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
  retrievalIndex: RetrievalIndex;
  request: Pick<
    RecallRequest,
    'queryText' | 'recentTexts' | 'queries' | 'plannerEntityIds' | 'plannerLoopIds' | 'activeEntityAnchors' | 'nextOptions'
  >;
  intent: RecallIntent;
  events: ReadonlyMap<string, EventNode>;
  spans: ReadonlyMap<string, EvidenceSpan>;
  chapters: readonly ChapterSummaryNode[];
  queryEmbeddings: readonly number[][];
  nodeVectorScores: ReadonlyMap<string, number>;
  nodeHasVector: ReadonlySet<string>;
}

function searchMultiDecay(
  queries: readonly string[],
  decaySecondary: boolean,
  searchFn: (query: string) => Map<string, number>,
): Map<string, number> {
  const merged = new Map<string, number>();
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i];
    if (!q) continue;
    const factor = !decaySecondary || i === 0 ? 1.0 : Math.max(0.55, 0.82 - 0.08 * (i - 1));
    for (const [id, score] of searchFn(q)) {
      const weighted = score * factor;
      if (weighted > (merged.get(id) ?? 0)) {
        merged.set(id, weighted);
      }
    }
  }
  return merged;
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
  const { queries: effectiveQueries, decaySecondary } = selectEffectiveQueries(request, intent, retrievalIndex);
  const dynamicThresholds = computeDynamicLexicalThresholds(
    retrievalIndex.docTypes.size,
    effectiveQueries[0] ?? request.queryText,
  );

  // 1. BM25F raw scores across all docs, then align event + span.eventIds into `bm25fEvents`
  const bm25RawByDoc = retrievalIndex.searchBm25fMulti(effectiveQueries, decaySecondary);
  const bm25fEvents = new Map<string, number>();
  for (const eventId of events.keys()) {
    const raw = bm25RawByDoc.get(eventId) ?? 0;
    if (raw > 0) bm25fEvents.set(eventId, raw);
  }
  const spanDirectScores = new Map<string, number>();
  for (const span of spans.values()) {
    const sRaw = bm25RawByDoc.get(span.id) ?? 0;
    const sVec = nodeHasVector.has(span.id) ? (nodeVectorScores.get(span.id) ?? 0) : 0;
    if (sRaw >= dynamicThresholds.bm25f * 0.5 || sVec >= CHANNEL_MIN_SIGNIFICANCE.vector) {
      spanDirectScores.set(span.id, Math.max(sRaw, sVec * 3));
    }
    if (sRaw > 0 && span.eventIds.length > 0) {
      const mapped = sRaw * 0.95;
      for (const evId of span.eventIds) {
        if (!events.has(evId)) continue;
        const prev = bm25fEvents.get(evId) ?? 0;
        const combined = prev > 0 ? Math.max(prev, mapped) + 0.15 * Math.min(prev, mapped) : mapped;
        bm25fEvents.set(evId, combined);
      }
    }
  }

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
  }
  const entityEvents = entityChannelEnabled
    ? expandEntityChannel(entityConfById, events)
    : new Map<string, number>();

  // 3. Concept channel
  const conceptEvents = searchMultiDecay(effectiveQueries, decaySecondary, q => retrievalIndex.searchConcepts(q));

  // 4. OpenLoop channel (only include background active entities for prospective / continue intents)
  const loopActiveEntities = new Set<string>([
    ...intent.explicitEntityIds,
    ...(request.plannerEntityIds ?? []),
  ]);
  if (intent.primary === 'prospective' || intent.kinds.includes('prospective') || intent.primary === 'continue') {
    for (const id of intent.activeEntityIds) loopActiveEntities.add(id);
    for (const { entityId } of request.activeEntityAnchors ?? []) loopActiveEntities.add(entityId);
  }
  const openLoopEvents = searchMultiDecay(effectiveQueries, decaySecondary, q =>
    retrievalIndex.searchOpenLoops(q, loopActiveEntities.size > 0 ? loopActiveEntities : undefined),
  );
  for (const id of request.plannerLoopIds ?? []) {
    if (events.get(id)?.openLoop?.status === 'open') {
      openLoopEvents.set(id, Math.max(openLoopEvents.get(id) ?? 0, 4.0));
    }
  }

  // 5. Vector channel (direct event embeddings + span embeddings mapped to span.eventIds)
  const hasVectorQuery = queryEmbeddings.some(v => v.length > 0);
  const vectorEvents = new Map<string, number>();
  let hasMatchingEventEmbeddings = false;
  if (hasVectorQuery) {
    for (const eventId of events.keys()) {
      if (!nodeHasVector.has(eventId)) continue;
      hasMatchingEventEmbeddings = true;
      const score = nodeVectorScores.get(eventId) ?? 0;
      if (score > 0) vectorEvents.set(eventId, score);
    }
    for (const span of spans.values()) {
      if (!nodeHasVector.has(span.id) || span.eventIds.length === 0) continue;
      const score = nodeVectorScores.get(span.id) ?? 0;
      for (const evId of span.eventIds) {
        if (!events.has(evId)) continue;
        hasMatchingEventEmbeddings = true;
        const mapped = score * 0.95;
        if (mapped > (vectorEvents.get(evId) ?? 0)) {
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

export interface FusedEventCandidate {
  eventId: string;
  fusionScore: number;
  channelRanks: Partial<Record<RecallChannelId, number>>;
  fusionReasons: string[];
  isStrongDirectHit: boolean;
}

export interface FuseEventCandidatesInput {
  intent: RecallIntent;
  events: ReadonlyMap<string, EventNode>;
  channels: {
    bm25f: ReadonlyMap<string, number>;
    entity: ReadonlyMap<string, number>;
    concept: ReadonlyMap<string, number>;
    openLoop: ReadonlyMap<string, number>;
    vector: ReadonlyMap<string, number>;
    ppr: ReadonlyMap<string, number>;
    pmi?: ReadonlyMap<string, number>;
    prf?: ReadonlyMap<string, number>;
  };
  /** Optional channel availability metadata for accurate skip reasons. */
  channelAvailability?: {
    entityEnabled?: boolean;
    hasVectorQuery?: boolean;
    hasMatchingEventEmbeddings?: boolean;
    pmiEnabled?: boolean;
    prfEnabled?: boolean;
  };
  /** Explicit planner entity/loop anchors that override empty/low-info suppression. */
  hasPlannerAnchor?: boolean;
  /** Whether a chapter passed direct significance gating (prevents suppressing valid overview/chapter queries). */
  hasSignificantChapter?: boolean;
  /** Whether a standalone span passed direct significance gating (prevents suppressing exact span-only hits). */
  hasSignificantSpan?: boolean;
  fusionMode?: Exclude<RecallFusionMode, 'legacy_linear'>;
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

    if (ch === 'pmi') {
      if (channelAvailability?.pmiEnabled === false || (channelAvailability?.pmiEnabled !== true && channels.pmi === undefined)) {
        continue;
      }
    }
    if (ch === 'prf') {
      if (channelAvailability?.prfEnabled === false || (channelAvailability?.prfEnabled !== true && channels.prf === undefined)) {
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
    const itemFloor = ch === 'ppr'
      ? minSig
      : ch === 'bm25f' || ch === 'concept' || ch === 'openLoop'
        ? Math.max(minSig * 0.45, peak * 0.2)
        : ch === 'pmi' || ch === 'prf'
          ? Math.max(minSig * 0.6, peak * 0.25)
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
  // Secondary expansion channels (`ppr`, `pmi`, `prf`) never count as direct evidence.
  const hasExplicitAnchor = intent.explicitEntityIds.length > 0 || hasPlannerAnchor;
  const activeDirectChannels = activeChannels.filter(ch => ch !== 'ppr' && ch !== 'pmi' && ch !== 'prf');
  let suppressFarRecall = false;
  let suppressReason: string | null = null;

  if (enableEmptyGating) {
    if (
      intent.primary === 'low_info'
      && !hasExplicitAnchor
      && (intent.confidence >= 0.8 || (activeDirectChannels.length === 0 && !hasSignificantChapter && !hasSignificantSpan))
    ) {
      suppressFarRecall = true;
      suppressReason = 'low_info_no_anchor';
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
      entry.fusionScore += weight / (rrfK + rank);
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

/**
 * Helper to compute document cosine similarity scores against query embeddings.
 */
export function computeNodeVectorScores(
  documents: ReadonlyArray<{ id: string; embedding?: ArrayLike<number> }>,
  queryEmbeddings: readonly number[][],
): { scores: Map<string, number>; hasVector: Set<string> } {
  const scores = new Map<string, number>();
  const hasVector = new Set<string>();
  if (queryEmbeddings.length === 0) return { scores, hasVector };

  for (const doc of documents) {
    if (!doc.embedding) continue;
    const dim = doc.embedding.length;
    if (dim === 0) continue;
    let matched = false;
    let best = 0;
    for (let i = 0; i < queryEmbeddings.length; i++) {
      const q = queryEmbeddings[i];
      if (q.length !== dim) continue;
      matched = true;
      const sim = cosineSimilarity(q, doc.embedding);
      if (sim > best) best = sim;
    }
    if (matched) {
      hasVector.add(doc.id);
      if (best > 0) scores.set(doc.id, best);
    }
  }
  return { scores, hasVector };
}

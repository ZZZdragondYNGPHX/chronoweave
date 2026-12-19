import type { MemoryProfile } from './settings';
import type { ChapterSummaryNode, EntityNode, EventNode, GraphEdge, ProjectedGraph, ProjectedTimeline } from './graph';

export interface TruncationPlan {
  totalFloors: number;
  sentFloorIds: number[];
  truncatedFloorIds: number[];
  bridgeFloorIds: number[];
  farTruncatedFloorIds: number[];
  hiddenFloorIds: number[];
  alwaysKeptFloor0: boolean;
}

export interface RecallDecisionResult {
  skipFarRecall: boolean;
  selectedEventIds: string[];
  selectedChapterIds: string[];
  triggeredLoopIds: string[];
  rationale: string;
  latencyMs: number;
}

export type RecallChannelId = 'bm25f' | 'entity' | 'concept' | 'openLoop' | 'vector' | 'ppr';

export type RecallFusionMode = 'uniform_rrf' | 'intent_rrf';

export interface RecallSeedScore {
  decisionRank?: number;
  nodeId: string;
  nodeType: 'entity' | 'event' | 'span' | 'chapter';
  lexicalScore: number;
  vectorScore: number;
  fusedSeedScore: number;
  pprScore: number;
  anchorScore?: number;
  rerankScore?: number;
  channelRanks?: Partial<Record<RecallChannelId, number>>;
  fusionScore?: number;
  fusionReasons?: string[];
}

export interface RecallPathEdge {
  edgeId: string;
  fromId: string;
  toId: string;
  kind: GraphEdge['kind'];
  label: string;
  score: number;
}

export interface WireTokenUsage {
  totalBudget: number;
  totalUsed: number;
  bridgeUsed: number;
  graphUsed: number;
  quoteUsed: number;
  headerUsed: number;
}

export interface RecallDiagnostics {
  indexCacheHit?: boolean;
  prepareMs?: number;
  encodeMs?: number;
  totalMs?: number;
}

export interface RecallSnapshot {
  rollContextKey?: string;
  reusedOnRoll?: boolean;
  reusedFromRecallId?: string;
  diagnostics?: RecallDiagnostics;
  budgetDiagnostics?: WireBudgetDiagnostics;
  excludedItems?: RecallExcludedItem[];
  id: string;
  timestamp: number;
  chatId: string;
  queryText: string;
  usedEmbedding: boolean;
  usedDecision?: boolean;
  decisionSkippedFar?: boolean;
  decisionRationale?: string;
  decisionLatencyMs?: number;
  effectiveQueryText?: string;
  rewrittenQueries?: string[];
  plannerEntityIds?: string[];
  activeAnchorEntityIds?: string[];
  usedQueryRewrite?: boolean;
  usedRerank?: boolean;
  intent?: RecallIntent;
  activeChannels?: RecallChannelId[];
  skippedChannels?: Array<{ channel: RecallChannelId; reason: string }>;
  skipReason?: 'no_truncated_floors' | 'bridge_only' | null;
  truncationPlan: TruncationPlan;
  totalCandidateCount?: number;
  seedScores: RecallSeedScore[];
  activatedChapterIds?: string[];
  activatedEntityIds: string[];
  activatedEventIds: string[];
  activatedEdgeIds: string[];
  activatedSpanIds: string[];
  bridgeEventIds: string[];
  highlightedPaths: RecallPathEdge[];
  wireText: string;
  humanReadableSummary: string;
  tokenUsage: WireTokenUsage;
}

export type NextBm25fField = 'entityName' | 'openLoop' | 'atom' | 'causal' | 'cues' | 'verbatim';

export interface NextBm25fFieldConfig {
  weight: number;
  b: number;
}

export interface NextBm25fOptions {
  k1?: number;
  fields?: Partial<Record<NextBm25fField, Partial<NextBm25fFieldConfig>>>;
  bScale?: number;
  highDfThreshold?: number;
  highDfMinFactor?: number;
  emitEntityTokens?: boolean;
  unigramQueryWeight?: number;
  entityTokenQueryWeight?: number;
}

export type RetrievalCueMode = 'none' | 'fallback' | 'all';

export type RecallIntentKind =
  | 'continue'
  | 'fact'
  | 'state'
  | 'history'
  | 'causal'
  | 'epistemic'
  | 'prospective'
  | 'overview'
  | 'low_info'
  | 'unknown';

export interface RecallIntentTimeConstraint {
  fromFloor?: number;
  toFloor?: number;
  asOfFloor?: number;
  historical?: boolean;
}

export interface RecallIntent {
  needsVerbatim?: boolean;
  kinds: RecallIntentKind[];
  primary: RecallIntentKind;
  activeEntityIds: string[];
  explicitEntityIds: string[];
  actorPerspectiveIds?: string[];
  /** Entity IDs explicitly framed as a character POV (e.g. "从X视角"), distinct from omniscient epistemic queries. */
  explicitPerspectiveIds?: string[];
  timeConstraint?: RecallIntentTimeConstraint;
  confidence: number;
}

export interface NextRecallOptions {
  perspectiveScope?: RecallScope;
  excludedClaims?: ReadonlySet<string>;
  excludedSpans?: ReadonlySet<string>;
  cacheKeyGraph?: ProjectedGraph;
  policyRevision?: string;
  snapshotRevision?: string | number;
  useHierarchy?: boolean;
  perspective?: RecallPerspective;
  asOfFloor?: number;
  useTemporal?: boolean;
  useEpistemic?: boolean;
  useProspective?: boolean;
  bm25f?: NextBm25fOptions;
  useUniformWeights?: boolean;
  useEntityChannel?: boolean;
  cueMode?: RetrievalCueMode;
  intent?: RecallIntent;
  /** Optional full active-path graph (including sent floors) for epistemic access control, authoritative open-loop status, and asOfFloor timeline replay. */
  authorityGraph?: ProjectedGraph;
  fusionMode?: RecallFusionMode;
  rrfK?: number;
  channelTopK?: number;
  eventPoolSize?: number;
  enableEmptyGating?: boolean;
  /** Defaults: relation PPR, damping 0.70, graph-aware MMR with lambda 0.75. */
  pprMode?: 'none' | 'relation';
  pprDamping?: number;
  useMmr?: boolean;
  mmrLambda?: number;
  /** Hard edge cap; default min(64, max(8, floor(totalTokens / 32))), with at most two expansion layers. */
  maxClosureEdges?: number;
}

export interface RecallRequest {
  memoryProfile?: MemoryProfile;
  deliveredSpanIds?: string[];
  nextOptions?: NextRecallOptions;
  decisionResult?: RecallDecisionResult;
  decisionAllowSkipRecall?: boolean;
  chapters?: ChapterSummaryNode[];
  queryText: string;
  recentTexts: string[];
  truncationPlan: TruncationPlan;
  queryEmbedding?: number[];
  queries?: string[];
  queryEmbeddings?: number[][];
  embeddingFingerprint?: string | null;
  nodeEmbeddings?: ReadonlyMap<string, ArrayLike<number>>;
  activeEntityAnchors?: Array<{ entityId: string; weight: number }>;
  plannerEntityIds?: string[];
  plannerLoopIds?: string[];
  rerankScores?: ReadonlyMap<string, number>;
  rerankThreshold?: number;
  rewrittenQueries?: string[];
  usedQueryRewrite?: boolean;
  budget: {
    totalTokens: number;
    bridgeRatio: number;
    graphRatio: number;
    quoteRatio: number;
    bridgeMaxFloors: number;
  };
}

export interface WireEncodeInput {
  perspectiveScope?: RecallScope;
  entityAudienceMap?: ReadonlyMap<string, readonly string[]>;
  edgeAudienceMap?: ReadonlyMap<string, readonly string[]>;
  chapterAudienceMap?: ReadonlyMap<string, readonly string[]>;
  eventAudienceMap?: ReadonlyMap<string, readonly string[]>;
  quoteAudienceMap?: ReadonlyMap<string, readonly string[]>;
  /** Gap targets in the historical slice, including evidence on already sent floors. */
  epistemicGapTargetIds?: ReadonlySet<string>;
  candidateScores?: ReadonlyMap<string, number>;
  /** 逐段保护使用真实 spanId，独立事件引文使用 quote:<floorId>:<text>。 */
  protectedQuoteKeys?: ReadonlySet<string>;
  protectedQuotePriority?: ReadonlyMap<string, number>;
  /** 邻句与必需锚点均以 spanId 标识，无 ID 的引文使用 <floorId>:<text>。 */
  quoteDependencies?: ReadonlyMap<string, readonly string[]>;
  /** 每楼一组连续热桥接片段，按原始序号从新到旧排列。 */
  bridgeQuoteGroups?: readonly (readonly string[])[];
  protectedEventIds?: ReadonlySet<string>;
  protectedEdgeIds?: ReadonlySet<string>;
  intent?: RecallIntent;
  hierarchyPlan?: HierarchyPlan;
  perspective?: RecallPerspective;
  epistemicHighlights?: Array<{ actorId: string; targetId: string; status: string; label?: string }>;
  timeline?: ProjectedTimeline;
  chapters?: ChapterSummaryNode[];
  sentFloorIds: number[];
  truncatedFloorIds: number[];
  entities: EntityNode[];
  bridgeEvents: EventNode[];
  recalledEvents: EventNode[];
  edges: GraphEdge[];
  verbatimQuotes: Array<{ floorId: number; speaker?: string; text: string; spanId?: string; sequence?: number }>;
  budget: {
    totalTokens: number;
    bridgeRatio: number;
    graphRatio: number;
    quoteRatio: number;
  };
}

export type RecallScope = 'intersection' | 'union';
export type RecallPerspective = { mode: 'omniscient' | 'character'; entityIds?: string[] };
export type RecallExcludedItem = { id: string; nodeType: 'event' | 'edge' | 'span' | 'chapter'; reason: string };

export interface WireEncodeOutput {
  budgetDiagnostics?: WireBudgetDiagnostics;
  includedChapterIds?: string[];
  includedSpanIds?: string[];
  wireText: string;
  humanReadableSummary: string;
  tokenUsage: WireTokenUsage;
  includedEntityIds: string[];
  includedBridgeEventIds: string[];
  includedRecalledEventIds: string[];
  includedEdgeIds: string[];
}

export interface SceneGroup {
  id: string;
  floorStart: number;
  floorEnd: number;
  eventIds: string[];
  entityIds: string[];
  sceneTag?: string;
  storyClock?: string;
}

/** A derived retrieval view; it never changes event/chapter ownership. */
export interface HierarchyPlan {
  intent: RecallIntent['primary'];
  sceneGroups: SceneGroup[];
  eventSceneIds: ReadonlyMap<string, string>;
  eventChapterIds: ReadonlyMap<string, readonly string[]>;
  chapterEventIds: ReadonlyMap<string, readonly string[]>;
  scoreMultipliers: ReadonlyMap<string, number>;
  exemptEventIds: ReadonlySet<string>;
  preferredGranularity: 'chapter' | 'evidence';
}

export interface WireBudgetDiagnostics {
  trimmedCount: number;
  protectedTrimmedIds: string[];
  reason: 'within_budget' | 'budget_limit' | 'protected_over_budget' | 'non_positive_gain';
}

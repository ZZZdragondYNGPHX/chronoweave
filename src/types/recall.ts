import type { ChapterSummaryNode, EntityNode, EventNode, GraphEdge, ProjectedTimeline } from './graph';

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

export interface RecallSnapshot {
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

export interface RecallRequest {
  decisionResult?: RecallDecisionResult;
  decisionAllowSkipRecall?: boolean;
  chapters?: ChapterSummaryNode[];
  queryText: string;
  recentTexts: string[];
  truncationPlan: TruncationPlan;
  queryEmbedding?: number[];
  queries?: string[];
  queryEmbeddings?: number[][];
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
  timeline?: ProjectedTimeline;
  chapters?: ChapterSummaryNode[];
  sentFloorIds: number[];
  truncatedFloorIds: number[];
  entities: EntityNode[];
  bridgeEvents: EventNode[];
  recalledEvents: EventNode[];
  edges: GraphEdge[];
  verbatimQuotes: Array<{ floorId: number; speaker?: string; text: string }>;
  budget: {
    totalTokens: number;
    bridgeRatio: number;
    graphRatio: number;
    quoteRatio: number;
  };
}

export interface WireEncodeOutput {
  includedChapterIds?: string[];
  wireText: string;
  humanReadableSummary: string;
  tokenUsage: WireTokenUsage;
  includedEntityIds: string[];
  includedBridgeEventIds: string[];
  includedRecalledEventIds: string[];
  includedEdgeIds: string[];
}

import type { EntityNode, EventNode, GraphEdge } from './graph';

export interface TruncationPlan {
  totalFloors: number;
  sentFloorIds: number[];
  truncatedFloorIds: number[];
  bridgeFloorIds: number[];
  farTruncatedFloorIds: number[];
  hiddenFloorIds: number[];
  alwaysKeptFloor0: boolean;
}

export interface RecallSeedScore {
  nodeId: string;
  nodeType: 'entity' | 'event' | 'span';
  lexicalScore: number;
  vectorScore: number;
  fusedSeedScore: number;
  pprScore: number;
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
  truncationPlan: TruncationPlan;
  seedScores: RecallSeedScore[];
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
  queryText: string;
  recentTexts: string[];
  truncationPlan: TruncationPlan;
  queryEmbedding?: number[];
  budget: {
    totalTokens: number;
    bridgeRatio: number;
    graphRatio: number;
    quoteRatio: number;
    bridgeMaxFloors: number;
  };
}

export interface WireEncodeInput {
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
  wireText: string;
  humanReadableSummary: string;
  tokenUsage: WireTokenUsage;
  includedEntityIds: string[];
  includedBridgeEventIds: string[];
  includedRecalledEventIds: string[];
  includedEdgeIds: string[];
}

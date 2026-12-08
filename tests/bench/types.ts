import type {
  ChapterSummaryNode,
  FloorDelta,
  ManualGraphOverrides,
  ProjectedGraph,
} from '../../src/types/graph';
import type { RecallRequest, RecallSnapshot } from '../../src/types/recall';

export const TASK_CATEGORIES = [
  'exact_fact',
  'synonym_implicit',
  'multihop_causal',
  'temporal_state',
  'epistemic_belief',
  'prospective_loop',
  'short_continue',
  'verbatim_quote',
  'hierarchical_drill',
  'branch_governance',
  'empty_unknown',
  'scale_resilience',
] as const;

export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export const TASK_CATEGORY_LABELS: Record<TaskCategory, string> = {
  exact_fact: '精确事实与远期细节',
  synonym_implicit: '同义改写与隐含线索',
  multihop_causal: '多跳因果链',
  temporal_state: '时序与状态演进',
  epistemic_belief: '人物认知与信念边界',
  prospective_loop: '前瞻记忆与伏笔触发',
  short_continue: '短续写与指代消解',
  verbatim_quote: '精确原话与证据溯源',
  hierarchical_drill: '分层记忆与下钻',
  branch_governance: '分支与治理一致性',
  empty_unknown: '空结果与未知拒答',
  scale_resilience: '规模性能与异常容错',
};

export type BenchSplit = 'l1' | 'dev' | 'val' | 'blind-test';

export type BenchPerspective =
  | { mode: 'omniscient' }
  | { mode: 'character'; entityIds: string[] };

export interface BenchTruncationConfig {
  keepRecentFloors: number;
  bridgeMaxFloors: number;
  alwaysKeepFloor0?: boolean;
}

export interface BenchProbe {
  caseId: string;
  storyId: string;
  split: BenchSplit;
  category: TaskCategory;
  asOfFloor: number;
  perspective: BenchPerspective;
  truncation: BenchTruncationConfig;
  query: string;
  recentTexts: string[];
  requiredEventIds: string[];
  alternativeEvidenceGroups?: string[][];
  optionalEventIds?: string[];
  forbiddenFacts?: string[];
  forbiddenSourceIds?: string[];
  expectedBehavior: string;
  tags: string[];
  /** Optional semantic concept tags for deterministic offline vector simulation (M0-E) */
  conceptTags?: string[];
  /** Optional active entity anchors (e.g., from recent sent floors) */
  activeEntityAnchors?: Array<{ entityId: string; weight: number }>;
  plannerEntityIds?: string[];
  plannerLoopIds?: string[];
  /** Optional per-floor swipe overrides for branch isolation testing */
  swipeOverrides?: Record<number, number>;
  /** Optional prose hash overrides for stale_edit testing */
  currentProseHashes?: Record<number, string>;
  /** Optional exact quote substrings required in final wireText */
  requiredQuotes?: string[];
}

export interface BenchStory {
  storyId: string;
  title: string;
  genre: string;
  split: BenchSplit;
  chatId: string;
  totalFloors: number;
  deltas: FloorDelta[];
  chapters: ChapterSummaryNode[];
  manualOverrides: ManualGraphOverrides;
  /** Optional semantic concept tags per node ID for deterministic M0-E simulation */
  nodeConceptTags?: Record<string, string[]>;
}

export interface BenchRecallContext {
  probe: BenchProbe;
  story: BenchStory;
  graph: ProjectedGraph;
  request: RecallRequest;
  useVector: boolean;
}

export type BenchRecallRunner = (
  graph: ProjectedGraph,
  request: RecallRequest,
  context: BenchRecallContext,
) => RecallSnapshot;

export interface ProbeMetrics {
  caseId: string;
  storyId: string;
  split: BenchSplit;
  category: TaskCategory;
  asOfFloor: number;
  budget: number;
  hasGold: boolean;
  latencyMs: number;
  // Retrieval layer
  recallAt5: number | null;
  recallAt10: number | null;
  recallAt20: number | null;
  recallAt32: number | null;
  precisionAt10: number | null;
  ndcgAt10: number | null;
  mrr: number | null;
  emptyRecallCorrect: boolean | null;
  candidateEventRanks: string[];
  // Injection layer (strictly based on snapshot.wireText + activated*Ids)
  evidenceCoverage: number | null;
  groupHit: boolean | null;
  forbiddenApplicable: boolean;
  forbiddenTriggered: boolean;
  forbiddenReasons: string[];
  redundantRatio: number;
  dependencyIntegrity: boolean;
  danglingRefs: string[];
  budgetOverflow: boolean;
  totalUsedTokens: number;
  activatedEventCount: number;
  farActivatedEventCount: number;
}

export interface BootstrapCI {
  mean: number;
  lower: number;
  upper: number;
  nStories: number;
  uncertain: boolean;
}

export interface BenchMetrics {
  count: number;
  goldCount: number;
  emptyCount: number;
  forbiddenApplicableCount: number;
  failCount: number;
  // Retrieval layer
  recallAt5: number | null;
  recallAt10: number | null;
  recallAt20: number | null;
  recallAt32: number | null;
  precisionAt10: number | null;
  ndcgAt10: number | null;
  mrr: number | null;
  emptyRecallAccuracy: number | null;
  // Injection layer
  evidenceCoverage: number | null;
  groupHitRate: number | null;
  forbiddenRate: number | null;
  redundantRatio: number;
  dependencyIntegrityRate: number;
  budgetOverflowRate: number;
  // Latency
  latencyP50Ms: number;
  latencyP95Ms: number;
}

export interface FailureSample {
  caseId: string;
  storyId: string;
  split: BenchSplit;
  category: TaskCategory;
  budget: number;
  reasons: string[];
}

export interface BenchBudgetReport {
  budget: number;
  overall: BenchMetrics;
  macroAverage: {
    recallAt10: number | null;
    evidenceCoverage: number | null;
    groupHitRate: number | null;
    emptyRecallAccuracy: number | null;
  };
  byCategory: Partial<Record<TaskCategory, BenchMetrics>>;
  bySplit: Partial<Record<BenchSplit, BenchMetrics>>;
  byFloorBucket: Record<string, BenchMetrics>;
  bootstrapCI: {
    evidenceCoverage: BootstrapCI | null;
    groupHitRate: BootstrapCI | null;
    recallAt10: BootstrapCI | null;
  };
  failures: FailureSample[];
  probes: ProbeMetrics[];
}

export interface BenchReport {
  label: string;
  useVector: boolean;
  seed: number;
  budgets: number[];
  splits: BenchSplit[];
  probeCount: number;
  storyCount: number;
  byBudget: Record<number, BenchBudgetReport>;
}

export type ScaleFloorCount = 100 | 500 | 1000 | 3000;

export interface ScalePointResult {
  floors: ScaleFloorCount;
  entityCount: number;
  eventCount: number;
  edgeCount: number;
  spanCount: number;
  projectMs: number;
  coldRecallMs: number;
  warmP50Ms: number;
  warmP95Ms: number;
  warmMeanMs: number;
  budgetOverflowCount: number;
  approxHeapMb: number;
}

export interface ScaleBenchReport {
  label: string;
  budget: number;
  queryCount: number;
  points: ScalePointResult[];
}

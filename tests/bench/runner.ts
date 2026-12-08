import { DevLogger } from '../../src/core/devLogger';
import { projectGraph } from '../../src/core/ledger';
import { recall } from '../../src/core/recall';
import type { ChapterSummaryNode, FloorDelta, ProjectedGraph } from '../../src/types/graph';
import type { RecallRequest, RecallSnapshot, TruncationPlan } from '../../src/types/recall';
import { createDefaultSettings } from '../../src/types/settings';
import { buildL1Fixture } from './fixtures/l1Deterministic';
import {
  buildL2Fixture,
  buildOfflineNodeEmbeddings,
  simulateOfflineVector,
} from './fixtures/l2SyntheticStories';
import { generateScaleFixture } from './fixtures/l3ScaleGenerator';
import { evaluateProbe, percentile, summarizeBudgetReport } from './metrics';
import {
  TASK_CATEGORIES,
  TASK_CATEGORY_LABELS,
  type BenchBudgetReport,
  type BenchProbe,
  type BenchRecallRunner,
  type BenchReport,
  type BenchSplit,
  type BenchStory,
  type BenchTruncationConfig,
  type ProbeMetrics,
  type ScaleBenchReport,
  type ScaleFloorCount,
  type ScalePointResult,
} from './types';

const SILENT_LOGGER = new DevLogger({
  debugLogging: false,
  mirrorToConsole: false,
  maxLogEntries: 10,
});

const DEFAULT_BUDGET_RATIOS = (() => {
  const b = createDefaultSettings().budget;
  return {
    bridgeRatio: b.bridgeRatio,
    graphRatio: b.graphRatio,
    quoteRatio: b.quoteRatio,
  };
})();

export function buildTruncationPlanForProbe(
  asOfFloor: number,
  config: BenchTruncationConfig,
): TruncationPlan {
  const totalFloors = Math.max(0, asOfFloor + 1);
  const alwaysKeepFloor0 = config.alwaysKeepFloor0 ?? true;
  const keepRecent = Math.max(0, config.keepRecentFloors);
  const sentSet = new Set<number>();
  if (alwaysKeepFloor0 && totalFloors > 0) sentSet.add(0);
  const recentStart = Math.max(0, totalFloors - keepRecent);
  for (let f = recentStart; f < totalFloors; f++) sentSet.add(f);

  const sentFloorIds = [...sentSet].sort((a, b) => a - b);
  const truncatedFloorIds: number[] = [];
  for (let f = 0; f < totalFloors; f++) {
    if (!sentSet.has(f)) truncatedFloorIds.push(f);
  }
  const bridgeCount = Math.max(0, config.bridgeMaxFloors);
  const bridgeFloorIds = bridgeCount > 0 ? truncatedFloorIds.slice(-bridgeCount) : [];
  const farTruncatedFloorIds = truncatedFloorIds.slice(
    0,
    Math.max(0, truncatedFloorIds.length - bridgeFloorIds.length),
  );

  return {
    totalFloors,
    sentFloorIds,
    truncatedFloorIds,
    bridgeFloorIds,
    farTruncatedFloorIds,
    hiddenFloorIds: [],
    alwaysKeptFloor0: alwaysKeepFloor0,
  };
}

export function projectStoryAtFloor(
  story: BenchStory,
  probe: BenchProbe,
): { graph: ProjectedGraph; chapters: ChapterSummaryNode[]; deltas: FloorDelta[] } {
  const asOf = probe.asOfFloor;
  // Strictly exclude any delta or chapter beyond asOfFloor (zero future leakage)
  const deltas = story.deltas.filter((d) => d.floorId <= asOf);
  const chapters = story.chapters.filter((c) => c.floorEnd <= asOf);
  const activeFloorSwipes: Array<{ floorId: number; swipeId: number }> = [];
  for (let f = 0; f <= asOf; f++) {
    activeFloorSwipes.push({ floorId: f, swipeId: probe.swipeOverrides?.[f] ?? 0 });
  }
  const currentProseHashes = probe.currentProseHashes
    ? new Map<number, string>(
        Object.entries(probe.currentProseHashes).map(([k, v]) => [Number(k), v]),
      )
    : undefined;
  const graph = projectGraph(story.chatId, activeFloorSwipes, deltas, story.manualOverrides, {
    ...(currentProseHashes ? { currentProseHashes } : {}),
  });
  return { graph, chapters, deltas };
}

export interface RunBenchOptions {
  label?: string;
  recallFn?: BenchRecallRunner;
  budgets?: number[];
  splits?: BenchSplit[];
  useVector?: boolean;
  stories?: BenchStory[];
  probes?: BenchProbe[];
  seed?: number;
  bootstrapIterations?: number;
}

export function loadDefaultBenchDataset(): { stories: BenchStory[]; probes: BenchProbe[] } {
  const l1 = buildL1Fixture();
  const l2 = buildL2Fixture();
  return {
    stories: [...l1.stories, ...l2.stories],
    probes: [...l1.probes, ...l2.probes],
  };
}

const storyProjectionCache = new WeakMap<
  BenchStory,
  Map<string, { graph: ProjectedGraph; chapters: ChapterSummaryNode[] }>
>();

export function runMemoGraphBench(options: RunBenchOptions = {}): BenchReport {
  const defaults = !options.stories || !options.probes ? loadDefaultBenchDataset() : undefined;
  const allStories = options.stories ?? defaults!.stories;
  const allProbes = options.probes ?? defaults!.probes;
  const splits: BenchSplit[] = options.splits ?? ['l1', 'dev', 'val', 'blind-test'];
  const splitSet = new Set<BenchSplit>(splits);
  const probes = allProbes.filter((p) => splitSet.has(p.split));
  const budgets = options.budgets ?? [512, 1024, 2048, 4096];
  const useVector = options.useVector ?? false;
  const seed = options.seed ?? 20260401;
  const bootstrapIterations = options.bootstrapIterations ?? 400;
  const label = options.label ?? (useVector ? 'M0-E' : 'M0');
  const recallFn: BenchRecallRunner =
    options.recallFn ?? ((graph, request) => recall(graph, request, SILENT_LOGGER));

  const storyById = new Map<string, BenchStory>(allStories.map((s) => [s.storyId, s]));
  const usedStories = new Set<string>(probes.map((p) => p.storyId));

  const embeddingCache = new Map<string, Map<string, number[]>>();

  const getProjection = (story: BenchStory, probe: BenchProbe) => {
    const cacheKey = JSON.stringify([
      probe.asOfFloor,
      probe.swipeOverrides ?? null,
      probe.currentProseHashes ?? null,
    ]);
    let byCutoff = storyProjectionCache.get(story);
    if (!byCutoff) {
      byCutoff = new Map();
      storyProjectionCache.set(story, byCutoff);
    }
    let projected = byCutoff.get(cacheKey);
    if (!projected) {
      const res = projectStoryAtFloor(story, probe);
      projected = { graph: res.graph, chapters: res.chapters };
      byCutoff.set(cacheKey, projected);
    }
    let nodeEmbeddings: Map<string, number[]> | undefined;
    if (useVector) {
      const embKey = `${story.storyId}::${cacheKey}::${seed}`;
      nodeEmbeddings = embeddingCache.get(embKey);
      if (!nodeEmbeddings) {
        nodeEmbeddings = buildOfflineNodeEmbeddings(
          projected.graph,
          projected.chapters,
          story.nodeConceptTags,
          seed,
        );
        embeddingCache.set(embKey, nodeEmbeddings);
      }
    }
    return { graph: projected.graph, chapters: projected.chapters, nodeEmbeddings };
  };

  const byBudget: Record<number, BenchBudgetReport> = {};

  for (const totalTokens of budgets) {
    const probeResults: ProbeMetrics[] = [];
    for (const probe of probes) {
      const story = storyById.get(probe.storyId);
      if (!story) throw new Error(`Missing story "${probe.storyId}" for probe "${probe.caseId}"`);

      const { graph, chapters, nodeEmbeddings } = getProjection(story, probe);
      const truncationPlan = buildTruncationPlanForProbe(probe.asOfFloor, probe.truncation);

      const queryEmbedding = useVector
        ? simulateOfflineVector(
            [probe.query, ...probe.recentTexts].join(' '),
            probe.conceptTags ?? [],
            `query:${probe.caseId}`,
            seed,
          )
        : undefined;

      const request: RecallRequest = {
        chapters,
        queryText: probe.query,
        recentTexts: probe.recentTexts,
        truncationPlan,
        ...(probe.activeEntityAnchors ? { activeEntityAnchors: probe.activeEntityAnchors } : {}),
        ...(probe.plannerEntityIds ? { plannerEntityIds: probe.plannerEntityIds } : {}),
        ...(probe.plannerLoopIds ? { plannerLoopIds: probe.plannerLoopIds } : {}),
        ...(useVector && queryEmbedding && nodeEmbeddings
          ? { queryEmbedding, nodeEmbeddings }
          : {}),
        budget: {
          totalTokens,
          bridgeRatio: DEFAULT_BUDGET_RATIOS.bridgeRatio,
          graphRatio: DEFAULT_BUDGET_RATIOS.graphRatio,
          quoteRatio: DEFAULT_BUDGET_RATIOS.quoteRatio,
          bridgeMaxFloors: probe.truncation.bridgeMaxFloors,
        },
      };

      const started = performance.now();
      const snapshot = recallFn(graph, request, { probe, story, graph, request, useVector });
      const latencyMs = performance.now() - started;

      probeResults.push(evaluateProbe(probe, snapshot, graph, latencyMs));
    }

    byBudget[totalTokens] = summarizeBudgetReport(totalTokens, probeResults, seed, bootstrapIterations);
  }

  return {
    label,
    useVector,
    seed,
    budgets,
    splits,
    probeCount: probes.length,
    storyCount: usedStories.size,
    byBudget,
  };
}

export function runScaleBench(
  floorCounts: ScaleFloorCount[] = [100, 500, 1000, 3000],
  recallFn: (graph: ProjectedGraph, request: RecallRequest) => RecallSnapshot = (graph, request) =>
    recall(graph, request, SILENT_LOGGER),
  budgetTokens = 2048,
  label = 'M0',
): ScaleBenchReport {
  const points: ScalePointResult[] = [];
  let queryCount = 0;

  for (const floors of floorCounts) {
    const fixture = generateScaleFixture(floors);
    queryCount = fixture.queries.length;

    const projStart = performance.now();
    const graph = fixture.project();
    const projectMs = performance.now() - projStart;

    let coldRecallMs = 0;
    const warmLatencies: number[] = [];
    let budgetOverflowCount = 0;

    for (let i = 0; i < fixture.queries.length; i++) {
      const q = fixture.queries[i];
      const request: RecallRequest = {
        chapters: fixture.chapters,
        queryText: q.query,
        recentTexts: q.recentTexts,
        truncationPlan: fixture.truncationPlan,
        ...(q.activeEntityAnchors ? { activeEntityAnchors: q.activeEntityAnchors } : {}),
        budget: {
          totalTokens: budgetTokens,
          bridgeRatio: DEFAULT_BUDGET_RATIOS.bridgeRatio,
          graphRatio: DEFAULT_BUDGET_RATIOS.graphRatio,
          quoteRatio: DEFAULT_BUDGET_RATIOS.quoteRatio,
          bridgeMaxFloors: 8,
        },
      };

      const start = performance.now();
      const snap = recallFn(graph, request);
      const elapsed = performance.now() - start;

      if (snap.tokenUsage.totalUsed > snap.tokenUsage.totalBudget) budgetOverflowCount++;
      if (i === 0) coldRecallMs = elapsed;
      else warmLatencies.push(elapsed);
    }

    const nodeProc = (globalThis as { process?: { memoryUsage?: () => { heapUsed: number } } }).process;
    const heapMb =
      typeof nodeProc?.memoryUsage === 'function'
        ? nodeProc.memoryUsage().heapUsed / (1024 * 1024)
        : 0;

    points.push({
      floors,
      entityCount: graph.entities.size,
      eventCount: graph.events.size,
      edgeCount: graph.edges.size,
      spanCount: graph.spans.size,
      projectMs,
      coldRecallMs,
      warmP50Ms: percentile(warmLatencies, 50),
      warmP95Ms: percentile(warmLatencies, 95),
      warmMeanMs: warmLatencies.length
        ? warmLatencies.reduce((s, v) => s + v, 0) / warmLatencies.length
        : 0,
      budgetOverflowCount,
      approxHeapMb: heapMb,
    });
  }

  return { label, budget: budgetTokens, queryCount, points };
}

function pct(value: number | null): string {
  return value === null ? 'N/A' : `${(value * 100).toFixed(1)}%`;
}

function num(value: number | null, digits = 3): string {
  return value === null ? 'N/A' : value.toFixed(digits);
}

export function formatBenchReport(report: BenchReport): string {
  const lines: string[] = [];
  lines.push(
    `## MemoGraph-Bench Report [${report.label}] (vector=${report.useVector}, probes=${report.probeCount}, stories=${report.storyCount}, seed=${report.seed})`,
  );
  lines.push('');
  lines.push('### 1. 预算总览');
  lines.push(
    '| Budget | R@5 | R@10 | R@20 | P@10 | nDCG@10 | MRR | EmptyAcc | EvidCov | GroupHit | Forbid | Redund | DepOK | Ovfl | P50/P95(ms) | EvidCov 95% CI |',
  );
  lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const budget of report.budgets) {
    const b = report.byBudget[budget];
    const m = b.overall;
    const ci = b.bootstrapCI.evidenceCoverage;
    const ciStr = ci
      ? `[${(ci.lower * 100).toFixed(1)}%, ${(ci.upper * 100).toFixed(1)}%]${ci.uncertain ? '(不确定)' : ''}`
      : 'N/A';
    lines.push(
      `| ${budget} | ${pct(m.recallAt5)} | ${pct(m.recallAt10)} | ${pct(m.recallAt20)} | ${pct(m.precisionAt10)} | ${num(m.ndcgAt10)} | ${num(m.mrr)} | ${pct(m.emptyRecallAccuracy)} | ${pct(m.evidenceCoverage)} | ${pct(m.groupHitRate)} | ${pct(m.forbiddenRate)} | ${pct(m.redundantRatio)} | ${pct(m.dependencyIntegrityRate)} | ${pct(m.budgetOverflowRate)} | ${m.latencyP50Ms.toFixed(2)}/${m.latencyP95Ms.toFixed(2)} | ${ciStr} |`,
    );
  }

  const primaryBudget = report.budgets.includes(2048) ? 2048 : report.budgets[0];
  const primary = report.byBudget[primaryBudget];
  if (primary) {
    lines.push('');
    lines.push(`### 2. 分集汇总（Budget = ${primaryBudget}）`);
    lines.push('| Split | N | R@10 | EmptyAcc | EvidCov | GroupHit | Forbid | Fail |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const split of report.splits) {
      const m = primary.bySplit[split];
      if (!m) continue;
      lines.push(
        `| ${split} | ${m.count} | ${pct(m.recallAt10)} | ${pct(m.emptyRecallAccuracy)} | ${pct(m.evidenceCoverage)} | ${pct(m.groupHitRate)} | ${pct(m.forbiddenRate)} | ${m.failCount} |`,
      );
    }

    lines.push('');
    lines.push(
      `### 3. 12 类任务分桶（Budget = ${primaryBudget}，宏平均 EvidCov=${pct(primary.macroAverage.evidenceCoverage)} / GroupHit=${pct(primary.macroAverage.groupHitRate)} / R@10=${pct(primary.macroAverage.recallAt10)}）`,
    );
    lines.push('| Category | N | R@10 | nDCG@10 | EvidCov | GroupHit | Forbid | EmptyAcc | Fail |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const cat of TASK_CATEGORIES) {
      const m = primary.byCategory[cat];
      if (!m) continue;
      lines.push(
        `| ${cat} (${TASK_CATEGORY_LABELS[cat]}) | ${m.count} | ${pct(m.recallAt10)} | ${num(m.ndcgAt10)} | ${pct(m.evidenceCoverage)} | ${pct(m.groupHitRate)} | ${pct(m.forbiddenRate)} | ${pct(m.emptyRecallAccuracy)} | ${m.failCount} |`,
      );
    }

    lines.push('');
    lines.push(`### 4. 楼数分桶（Budget = ${primaryBudget}）`);
    lines.push('| FloorBucket | N | R@10 | EvidCov | GroupHit | P50/P95(ms) |');
    lines.push('|---|---:|---:|---:|---:|---:|');
    for (const [bucket, m] of Object.entries(primary.byFloorBucket)) {
      lines.push(
        `| ${bucket} | ${m.count} | ${pct(m.recallAt10)} | ${pct(m.evidenceCoverage)} | ${pct(m.groupHitRate)} | ${m.latencyP50Ms.toFixed(2)}/${m.latencyP95Ms.toFixed(2)} |`,
      );
    }

    lines.push('');
    lines.push(
      `### 5. 失败样本数：${primary.failures.length}/${primary.overall.count}（前 10 条）`,
    );
    for (const fail of primary.failures.slice(0, 10)) {
      lines.push(`- ${fail.caseId} [${fail.split}/${fail.category}]: ${fail.reasons.join(', ')}`);
    }
  }

  return lines.join('\n');
}

export function formatScaleBenchReport(report: ScaleBenchReport): string {
  const lines: string[] = [];
  lines.push(
    `## MemoGraph-Bench L3 Scale Report [${report.label}] (budget=${report.budget}, queries/scale=${report.queryCount})`,
  );
  lines.push('');
  lines.push('| Floors | Entities/Events/Edges/Spans | Project(ms) | Cold(ms) | Warm P50(ms) | Warm P95(ms) | Warm Mean(ms) | Overflow | Heap(MB) |');
  lines.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const pt of report.points) {
    lines.push(
      `| ${pt.floors} | ${pt.entityCount}/${pt.eventCount}/${pt.edgeCount}/${pt.spanCount} | ${pt.projectMs.toFixed(1)} | ${pt.coldRecallMs.toFixed(1)} | ${pt.warmP50Ms.toFixed(1)} | ${pt.warmP95Ms.toFixed(1)} | ${pt.warmMeanMs.toFixed(1)} | ${pt.budgetOverflowCount} | ${pt.approxHeapMb.toFixed(1)} |`,
    );
  }
  return lines.join('\n');
}

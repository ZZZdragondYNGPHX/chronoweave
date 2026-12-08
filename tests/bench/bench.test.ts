import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildL1Fixture } from './fixtures/l1Deterministic';
import { buildL2Fixture } from './fixtures/l2SyntheticStories';
import {
  formatBenchReport,
  formatScaleBenchReport,
  loadDefaultBenchDataset,
  projectStoryAtFloor,
  runMemoGraphBench,
  runScaleBench,
} from './runner';
import { TASK_CATEGORIES, type BenchSplit } from './types';

describe('MemoGraph-Bench WP0 infrastructure & M0/M0-E baselines', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn(() => {
      throw new Error('Network request is strictly forbidden during MemoGraph-Bench');
    });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('satisfies L1 & L2 dataset coverage and strict story-level split isolation invariants', () => {
    const l1 = buildL1Fixture();
    const l2 = buildL2Fixture();

    // L1 covers all 12 categories with 2-4 probes each, total 32-40
    expect(l1.probes.length).toBeGreaterThanOrEqual(32);
    expect(l1.probes.length).toBeLessThanOrEqual(40);
    for (const cat of TASK_CATEGORIES) {
      const count = l1.probes.filter((p) => p.category === cat).length;
      expect(count, `L1 category ${cat}`).toBeGreaterThanOrEqual(2);
    }

    // L2 has 6 independent stories (3 dev, 1 val, 2 blind-test), 60-180 floors, 120-150 probes
    expect(l2.stories).toHaveLength(6);
    expect(l2.probes.length).toBeGreaterThanOrEqual(120);
    expect(l2.probes.length).toBeLessThanOrEqual(150);
    expect(l2.stories.filter((s) => s.split === 'dev')).toHaveLength(3);
    expect(l2.stories.filter((s) => s.split === 'val')).toHaveLength(1);
    expect(l2.stories.filter((s) => s.split === 'blind-test')).toHaveLength(2);
    for (const story of l2.stories) {
      expect(story.totalFloors, story.storyId).toBeGreaterThanOrEqual(60);
      expect(story.totalFloors, story.storyId).toBeLessThanOrEqual(180);
    }

    // Every L2 split covers all 12 categories
    for (const split of ['dev', 'val', 'blind-test'] as const) {
      const splitProbes = l2.probes.filter((p) => p.split === split);
      for (const cat of TASK_CATEGORIES) {
        expect(
          splitProbes.some((p) => p.category === cat),
          `split=${split} missing ${cat}`,
        ).toBe(true);
      }
    }

    // Strict zero overlap of storyIds, entityIds, and character names across splits
    const splits: BenchSplit[] = ['l1', 'dev', 'val', 'blind-test'];
    const allStories = [...l1.stories, ...l2.stories];
    const allProbes = [...l1.probes, ...l2.probes];
    const storySplitMap = new Map<string, BenchSplit>();
    const entityNamesBySplit = new Map<BenchSplit, Set<string>>();
    const entityIdsBySplit = new Map<BenchSplit, Set<string>>();
    for (const split of splits) {
      entityNamesBySplit.set(split, new Set());
      entityIdsBySplit.set(split, new Set());
    }

    for (const story of allStories) {
      expect(storySplitMap.has(story.storyId), `duplicate storyId ${story.storyId}`).toBe(false);
      storySplitMap.set(story.storyId, story.split);
      for (const delta of story.deltas) {
        for (const ent of delta.upsertEntities) {
          entityIdsBySplit.get(story.split)!.add(ent.id);
          if (ent.kind === 'character') entityNamesBySplit.get(story.split)!.add(ent.name);
        }
      }
    }

    // Every probe matches its story's split and has unique caseId
    const caseIds = new Set<string>();
    for (const probe of allProbes) {
      expect(caseIds.has(probe.caseId), `duplicate caseId ${probe.caseId}`).toBe(false);
      caseIds.add(probe.caseId);
      expect(storySplitMap.get(probe.storyId)).toBe(probe.split);
    }

    // Cross-split entity ID & character name disjointness for L2 splits
    const l2Splits: BenchSplit[] = ['dev', 'val', 'blind-test'];
    for (let i = 0; i < l2Splits.length; i++) {
      for (let j = i + 1; j < l2Splits.length; j++) {
        const a = l2Splits[i];
        const b = l2Splits[j];
        for (const id of entityIdsBySplit.get(a)!) {
          expect(entityIdsBySplit.get(b)!.has(id), `entityId ${id} shared between ${a} and ${b}`).toBe(false);
        }
        for (const name of entityNamesBySplit.get(a)!) {
          expect(entityNamesBySplit.get(b)!.has(name), `character ${name} shared between ${a} and ${b}`).toBe(false);
        }
      }
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces zero future-floor leakage (> asOfFloor) during projection for every probe', () => {
    const { stories, probes } = loadDefaultBenchDataset();
    const storyById = new Map(stories.map((s) => [s.storyId, s]));
    const checkedCutoffs = new Set<string>();

    for (const probe of probes) {
      const story = storyById.get(probe.storyId)!;
      const key = `${story.storyId}:${probe.asOfFloor}:${JSON.stringify(probe.swipeOverrides ?? null)}:${JSON.stringify(probe.currentProseHashes ?? null)}`;
      if (checkedCutoffs.has(key)) continue;
      checkedCutoffs.add(key);

      const { graph, chapters, deltas } = projectStoryAtFloor(story, probe);
      expect(deltas.every((d) => d.floorId <= probe.asOfFloor)).toBe(true);
      expect(chapters.every((c) => c.floorEnd <= probe.asOfFloor)).toBe(true);
      expect(graph.activeFloorSwipes.every((p) => p.floorId <= probe.asOfFloor)).toBe(true);
      for (const ev of graph.events.values()) {
        expect(ev.floorId, `${probe.caseId} leaked event ${ev.id}`).toBeLessThanOrEqual(probe.asOfFloor);
      }
      for (const edge of graph.edges.values()) {
        expect(edge.sourceFloor, `${probe.caseId} leaked edge ${edge.id}`).toBeLessThanOrEqual(probe.asOfFloor);
      }
      for (const span of graph.spans.values()) {
        expect(span.floorId, `${probe.caseId} leaked span ${span.id}`).toBeLessThanOrEqual(probe.asOfFloor);
      }
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('produces strictly deterministic results across consecutive runs with zero network calls', () => {
    const l1 = buildL1Fixture();
    // Pick 1 representative probe per category (12 probes) for fast full-category determinism verification
    const sampleProbes = TASK_CATEGORIES.map(
      (cat) => l1.probes.find((p) => p.category === cat)!,
    );
    const run1 = runMemoGraphBench({
      label: 'M0-det-1',
      stories: l1.stories,
      probes: sampleProbes,
      splits: ['l1'],
      budgets: [2048],
      useVector: false,
      seed: 20260401,
      bootstrapIterations: 100,
    });
    const run2 = runMemoGraphBench({
      label: 'M0-det-2',
      stories: l1.stories,
      probes: sampleProbes,
      splits: ['l1'],
      budgets: [2048],
      useVector: false,
      seed: 20260401,
      bootstrapIterations: 100,
    });

    const b1 = run1.byBudget[2048];
    const b2 = run2.byBudget[2048];
    expect(b1.overall.recallAt10).toBe(b2.overall.recallAt10);
    expect(b1.overall.evidenceCoverage).toBe(b2.overall.evidenceCoverage);
    expect(b1.overall.groupHitRate).toBe(b2.overall.groupHitRate);
    expect(b1.overall.forbiddenRate).toBe(b2.overall.forbiddenRate);
    expect(b1.overall.emptyRecallAccuracy).toBe(b2.overall.emptyRecallAccuracy);
    expect(b1.bootstrapCI).toEqual(b2.bootstrapCI);
    expect(b1.failures).toEqual(b2.failures);
    expect(b1.probes.map((p) => p.candidateEventRanks)).toEqual(
      b2.probes.map((p) => p.candidateEventRanks),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('runs M0 and M0-E baselines across L1 + L2 with zero budget overflow and 100% dependency integrity', () => {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const fullReport = env?.MEMOGRAPH_BENCH_REPORT === '1';
    const budgets = fullReport ? [512, 1024, 2048, 4096] : [2048];

    const dataset = loadDefaultBenchDataset();
    const m0 = runMemoGraphBench({
      label: 'M0',
      stories: dataset.stories,
      probes: dataset.probes,
      budgets,
      splits: ['l1', 'dev', 'val', 'blind-test'],
      useVector: false,
      bootstrapIterations: fullReport ? 400 : 100,
    });
    const m0e = runMemoGraphBench({
      label: 'M0-E',
      stories: dataset.stories,
      probes: dataset.probes,
      budgets,
      splits: ['l1', 'dev', 'val', 'blind-test'],
      useVector: true,
      bootstrapIterations: fullReport ? 400 : 100,
    });

    for (const report of [m0, m0e]) {
      expect(report.probeCount).toBeGreaterThanOrEqual(152);
      expect(report.storyCount).toBe(10);
      for (const budget of budgets) {
        const b = report.byBudget[budget];
        expect(b.overall.budgetOverflowRate, `${report.label}@${budget}`).toBe(0);
        expect(b.overall.dependencyIntegrityRate, `${report.label}@${budget}`).toBe(1);
        expect(b.overall.recallAt10).not.toBeNull();
        expect(b.overall.evidenceCoverage).not.toBeNull();
        expect(b.overall.emptyRecallAccuracy).not.toBeNull();
        expect(b.overall.forbiddenRate).not.toBeNull();
        expect(b.bootstrapCI.evidenceCoverage).not.toBeNull();
        expect(b.bootstrapCI.evidenceCoverage!.uncertain).toBe(false);
      }
    }

    if (fullReport) {
      console.info('\n' + formatBenchReport(m0));
      console.info('\n' + formatBenchReport(m0e));
    }

    expect(m0.useVector).toBe(false);
    expect(m0e.useVector).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30000);

  const runScale =
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
      ?.MEMOGRAPH_BENCH_SCALE === '1';
  (runScale ? it : it.skip)(
    'runs L3 scale benchmark across 100/500/1000/3000 floors with zero budget overflow',
    () => {
      const report = runScaleBench([100, 500, 1000, 3000]);
      expect(report.points).toHaveLength(4);
      for (const pt of report.points) {
        expect(pt.budgetOverflowCount).toBe(0);
        expect(pt.coldRecallMs).toBeGreaterThanOrEqual(0);
        expect(pt.warmP95Ms).toBeGreaterThanOrEqual(0);
      }
      console.info('\n' + formatScaleBenchReport(report));
      expect(fetchSpy).not.toHaveBeenCalled();
    },
    120000,
  );
});

import type { ProjectedGraph } from '../../src/types/graph';
import type { RecallSnapshot } from '../../src/types/recall';
import { estimateTokens } from '../../src/core/wireEncoder';
import {
  TASK_CATEGORIES,
  type BenchBudgetReport,
  type BenchMetrics,
  type BenchProbe,
  type BenchSplit,
  type BootstrapCI,
  type FailureSample,
  type ProbeMetrics,
  type TaskCategory,
} from './types';

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasIdInWire(wireText: string, id: string): boolean {
  if (!wireText || !id) return false;
  const pattern = new RegExp(`(?:^|[\\s\\[\\],:(\\-=])${escapeRegExp(id)}(?:$|[\\s\\[\\],:)\\-=])`, 'm');
  return pattern.test(wireText);
}

function charBigrams(text: string): Set<string> {
  const normalized = text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const chars = Array.from(normalized);
  const grams = new Set<string>();
  if (chars.length === 1) {
    grams.add(chars[0]);
    return grams;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    grams.add(chars[i] + chars[i + 1]);
  }
  return grams;
}

function bigramJaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let intersect = 0;
  for (const item of a) if (b.has(item)) intersect++;
  const union = a.size + b.size - intersect;
  return union ? intersect / union : 0;
}

export function extractRankedCandidateIds(snapshot: RecallSnapshot): string[] {
  const seen = new Set<string>();
  const ranked: string[] = [];
  const push = (id: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    ranked.push(id);
  };

  const eventAndChapterSeeds = snapshot.seedScores
    .filter(
      (score) =>
        (score.nodeType === 'event' || score.nodeType === 'chapter') &&
        (score.pprScore > 0 ||
          score.fusedSeedScore > 0 ||
          (score.anchorScore ?? 0) > 0 ||
          score.decisionRank !== undefined),
    )
    .sort(
      (a, b) =>
        (a.decisionRank ?? Infinity) - (b.decisionRank ?? Infinity) ||
        b.pprScore - a.pprScore ||
        b.fusedSeedScore - a.fusedSeedScore,
    );

  for (const score of eventAndChapterSeeds) push(score.nodeId);
  const bridgeSet = new Set(snapshot.bridgeEventIds);
  for (const id of snapshot.activatedEventIds) if (!bridgeSet.has(id)) push(id);
  for (const id of snapshot.activatedChapterIds ?? []) push(id);
  for (const id of snapshot.bridgeEventIds) push(id);
  return ranked;
}

export function checkWireDependencyIntegrity(wireText: string): { ok: boolean; danglingRefs: string[] } {
  if (!wireText.trim()) return { ok: true, danglingRefs: [] };
  const definedEntities = new Set<string>();
  const definedEvents = new Set<string>();
  const requiredEntities: string[] = [];
  const requiredNodes: string[] = [];
  const requiredEvents: string[] = [];

  let section = '';
  for (const rawLine of wireText.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('MemoGraph Wire')) continue;
    if (line.startsWith('@')) {
      section = line;
      continue;
    }
    if (section === '@ENT') {
      const match = /^([^\s=]+)=/.exec(line);
      if (match) definedEntities.add(match[1]);
    } else if (section === '@BRIDGE' || section === '@RECALLED_CHAIN') {
      const evMatch = /^(\S+)\s+f\d+\/s\d+\s+.*?\s+\[([^\]]*)\]->\[([^\]]*)\]/.exec(line);
      if (evMatch) {
        definedEvents.add(evMatch[1]);
        for (const group of [evMatch[2], evMatch[3]]) {
          for (const id of group.split(',').map((s) => s.trim()).filter(Boolean)) {
            requiredEntities.push(id);
          }
        }
        continue;
      }
      const edgeMatch = /^\S+\s+(\S+?)-(?:STATE|CAUSES|ENABLES|FULFILLS|CONTRADICTS|KNOWS|UNAWARE_OF|MISBELIEVES|CONCEALS|SYNONYM)->(\S+)/.exec(line);
      if (edgeMatch) {
        requiredNodes.push(edgeMatch[1], edgeMatch[2]);
      }
    } else if (section === '@STATE_EVO' || section === '@EPISTEMIC') {
      const edgeMatch = /^\S+\s+(\S+?)-(?:STATE|CAUSES|ENABLES|FULFILLS|CONTRADICTS|KNOWS|UNAWARE_OF|MISBELIEVES|CONCEALS|SYNONYM)->(\S+)/.exec(line);
      if (edgeMatch) {
        requiredNodes.push(edgeMatch[1], edgeMatch[2]);
      }
    } else if (section === '@OPEN_LOOPS') {
      const loopMatch = /^(\S+)\s+(?:open|resolved|broken)/.exec(line);
      if (loopMatch) requiredEvents.push(loopMatch[1]);
    }
  }

  const dangling = new Set<string>();
  for (const id of requiredEntities) if (!definedEntities.has(id)) dangling.add(`entity:${id}`);
  for (const id of requiredNodes) if (!definedEntities.has(id) && !definedEvents.has(id)) dangling.add(`node:${id}`);
  for (const id of requiredEvents) if (!definedEvents.has(id)) dangling.add(`event:${id}`);
  return { ok: dangling.size === 0, danglingRefs: [...dangling] };
}

export function computeWireRedundantRatio(wireText: string, totalUsedTokens: number): number {
  if (!wireText.trim() || totalUsedTokens <= 0) return 0;
  let section = '';
  const seenLines = new Set<string>();
  const emittedEventTexts: string[] = [];
  const emittedEventGrams: Set<string>[] = [];
  const emittedQuotesByFloor = new Map<number, string[]>();
  const emittedChapterRanges: Array<{ start: number; end: number; grams: Set<string> }> = [];
  let redundantTokens = 0;

  for (const rawLine of wireText.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('MemoGraph Wire') || line.startsWith('@')) {
      if (line.startsWith('@')) section = line;
      continue;
    }

    if (seenLines.has(line)) {
      redundantTokens += estimateTokens(line);
      continue;
    }
    seenLines.add(line);

    if (section === '@ARCS') {
      const match = /\[f(\d+)-f(\d+)\]\s*(.*)$/.exec(line);
      if (match) {
        emittedChapterRanges.push({
          start: Number(match[1]),
          end: Number(match[2]),
          grams: charBigrams(match[3]),
        });
      }
    } else if (section === '@BRIDGE' || section === '@RECALLED_CHAIN') {
      const evMatch = /^\S+\s+f(\d+)\/s\d+.*?\]->\[[^\]]*\]\s+"((?:\\.|[^"\\])*)"/.exec(line);
      if (evMatch) {
        const floor = Number(evMatch[1]);
        const atom = evMatch[2];
        const grams = charBigrams(atom);
        const dupWithEvent = emittedEventGrams.some((prev) => bigramJaccard(prev, grams) >= 0.82);
        const dupWithChapter =
          section === '@RECALLED_CHAIN' &&
          emittedChapterRanges.some(
            (range) => floor >= range.start && floor <= range.end && bigramJaccard(range.grams, grams) >= 0.65,
          );
        if (dupWithEvent || dupWithChapter) {
          redundantTokens += estimateTokens(line);
        } else {
          emittedEventTexts.push(atom);
          emittedEventGrams.push(grams);
        }
      }
    } else if (section === '@VERBATIM') {
      const qMatch = /^f(\d+)(?:\s+"(?:\\.|[^"\\])*")?:\s+"((?:\\.|[^"\\])*)"$/.exec(line);
      if (qMatch) {
        const floor = Number(qMatch[1]);
        const quote = qMatch[2];
        const floorQuotes = emittedQuotesByFloor.get(floor) ?? [];
        const coveredByEvent = emittedEventTexts.some((atom) => atom.includes(quote));
        const coveredByQuote = floorQuotes.some((prev) => prev.includes(quote) || quote.includes(prev));
        if (coveredByEvent || coveredByQuote) {
          redundantTokens += estimateTokens(line);
        } else {
          floorQuotes.push(quote);
          emittedQuotesByFloor.set(floor, floorQuotes);
        }
      }
    }
  }

  return Math.min(1, Math.max(0, redundantTokens / totalUsedTokens));
}

export function evaluateProbe(
  probe: BenchProbe,
  snapshot: RecallSnapshot,
  _graph: ProjectedGraph,
  latencyMs: number,
): ProbeMetrics {
  const groups: string[][] = [];
  if (probe.requiredEventIds.length > 0) groups.push(probe.requiredEventIds);
  if (probe.alternativeEvidenceGroups?.length) {
    for (const group of probe.alternativeEvidenceGroups) {
      if (group.length > 0) groups.push(group);
    }
  }
  const hasGold = groups.length > 0;
  const rankedIds = extractRankedCandidateIds(snapshot);

  const recallAtK = (k: number): number | null => {
    if (!hasGold) return null;
    const topK = new Set(rankedIds.slice(0, k));
    let best = 0;
    for (const group of groups) {
      const hits = group.filter((id) => topK.has(id)).length;
      best = Math.max(best, hits / group.length);
    }
    return best;
  };

  const allRequiredUnion = new Set(groups.flat());
  const optionalSet = new Set(probe.optionalEventIds ?? []);
  const allRelevant = new Set([...allRequiredUnion, ...optionalSet]);

  let precisionAt10: number | null = null;
  let ndcgAt10: number | null = null;
  let mrr: number | null = null;

  if (hasGold) {
    const top10 = rankedIds.slice(0, 10);
    precisionAt10 =
      top10.length === 0 ? 0 : top10.filter((id) => allRelevant.has(id)).length / top10.length;

    let dcg = 0;
    for (let i = 0; i < top10.length; i++) {
      const id = top10[i];
      const rel = allRequiredUnion.has(id) ? 2 : optionalSet.has(id) ? 1 : 0;
      if (rel > 0) dcg += (Math.pow(2, rel) - 1) / Math.log2(i + 2);
    }
    const idealGrades = [
      ...Array.from({ length: allRequiredUnion.size }, () => 2),
      ...Array.from({ length: [...optionalSet].filter((id) => !allRequiredUnion.has(id)).length }, () => 1),
    ].slice(0, 10);
    let idcg = 0;
    for (let i = 0; i < idealGrades.length; i++) {
      idcg += (Math.pow(2, idealGrades[i]) - 1) / Math.log2(i + 2);
    }
    ndcgAt10 = idcg > 0 ? dcg / idcg : 0;

    const firstHitIdx = rankedIds.findIndex((id) => allRequiredUnion.has(id));
    mrr = firstHitIdx >= 0 ? 1 / (firstHitIdx + 1) : 0;
  }

  // Strictly evaluate injection layer from snapshot.wireText + activated sets
  const wireText = snapshot.wireText;
  const activatedAll = new Set<string>([
    ...snapshot.activatedEventIds,
    ...(snapshot.activatedChapterIds ?? []),
    ...snapshot.activatedEdgeIds,
    ...snapshot.activatedEntityIds,
    ...snapshot.activatedSpanIds,
  ]);
  const injectedEvidenceIds = new Set<string>([
    ...snapshot.activatedEventIds.filter((id) => hasIdInWire(wireText, id)),
    ...(snapshot.activatedChapterIds ?? []).filter((id) => hasIdInWire(wireText, id)),
  ]);

  let evidenceCoverage: number | null = null;
  let groupHit: boolean | null = null;
  if (hasGold) {
    let bestCoverage = 0;
    let anyGroupComplete = false;
    const reqQuotes = probe.requiredQuotes ?? [];
    const quoteHits = reqQuotes.filter((q) => wireText.includes(q)).length;
    const quotesOk = reqQuotes.length === 0 || quoteHits === reqQuotes.length;

    for (const group of groups) {
      const eventHits = group.filter((id) => injectedEvidenceIds.has(id)).length;
      const denom = group.length + reqQuotes.length;
      const cov = (eventHits + quoteHits) / denom;
      if (cov > bestCoverage) bestCoverage = cov;
      if (eventHits === group.length && quotesOk) anyGroupComplete = true;
    }
    evidenceCoverage = bestCoverage;
    groupHit = anyGroupComplete;
  }

  const forbiddenSourceIds = probe.forbiddenSourceIds ?? [];
  const forbiddenFacts = probe.forbiddenFacts ?? [];
  const forbiddenApplicable = forbiddenSourceIds.length > 0 || forbiddenFacts.length > 0;
  const forbiddenReasons: string[] = [];

  for (const srcId of forbiddenSourceIds) {
    if (activatedAll.has(srcId) || hasIdInWire(wireText, srcId)) {
      forbiddenReasons.push(`forbiddenSource:${srcId}`);
    }
  }
  for (const fact of forbiddenFacts) {
    if (fact && wireText.includes(fact)) {
      forbiddenReasons.push(`forbiddenFact:${fact}`);
    }
  }
  const forbiddenTriggered = forbiddenReasons.length > 0;

  const bridgeSet = new Set(snapshot.bridgeEventIds);
  const farActivatedEventCount = snapshot.activatedEventIds.filter((id) => !bridgeSet.has(id)).length;
  const emptyRecallCorrect = hasGold ? null : farActivatedEventCount <= 2 && !forbiddenTriggered;

  const depCheck = checkWireDependencyIntegrity(wireText);
  const actualWireTokens = wireText ? estimateTokens(wireText) : 0;
  const budgetOverflow =
    snapshot.tokenUsage.totalUsed > snapshot.tokenUsage.totalBudget ||
    actualWireTokens > snapshot.tokenUsage.totalBudget;
  const redundantRatio = computeWireRedundantRatio(wireText, snapshot.tokenUsage.totalUsed);

  return {
    caseId: probe.caseId,
    storyId: probe.storyId,
    split: probe.split,
    category: probe.category,
    asOfFloor: probe.asOfFloor,
    budget: snapshot.tokenUsage.totalBudget,
    hasGold,
    latencyMs,
    recallAt5: recallAtK(5),
    recallAt10: recallAtK(10),
    recallAt20: recallAtK(20),
    recallAt32: recallAtK(32),
    precisionAt10,
    ndcgAt10,
    mrr,
    emptyRecallCorrect,
    candidateEventRanks: rankedIds.slice(0, 32),
    evidenceCoverage,
    groupHit,
    forbiddenApplicable,
    forbiddenTriggered,
    forbiddenReasons,
    redundantRatio,
    dependencyIntegrity: depCheck.ok,
    danglingRefs: depCheck.danglingRefs,
    budgetOverflow,
    totalUsedTokens: snapshot.tokenUsage.totalUsed,
    activatedEventCount: snapshot.activatedEventIds.length,
    farActivatedEventCount,
  };
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function meanNullable(values: Array<number | null>): number | null {
  let sum = 0;
  let count = 0;
  for (const v of values) {
    if (v !== null && Number.isFinite(v)) {
      sum += v;
      count++;
    }
  }
  return count > 0 ? sum / count : null;
}

function isProbeFailure(p: ProbeMetrics): boolean {
  if (p.budgetOverflow || !p.dependencyIntegrity || p.forbiddenTriggered) return true;
  if (p.hasGold && p.groupHit === false) return true;
  if (!p.hasGold && p.emptyRecallCorrect === false) return true;
  return false;
}

export function aggregateMetrics(probes: ProbeMetrics[]): BenchMetrics {
  const goldProbes = probes.filter((p) => p.hasGold);
  const emptyProbes = probes.filter((p) => !p.hasGold);
  const forbiddenProbes = probes.filter((p) => p.forbiddenApplicable);
  const latencies = probes.map((p) => p.latencyMs);

  return {
    count: probes.length,
    goldCount: goldProbes.length,
    emptyCount: emptyProbes.length,
    forbiddenApplicableCount: forbiddenProbes.length,
    failCount: probes.filter(isProbeFailure).length,
    recallAt5: meanNullable(goldProbes.map((p) => p.recallAt5)),
    recallAt10: meanNullable(goldProbes.map((p) => p.recallAt10)),
    recallAt20: meanNullable(goldProbes.map((p) => p.recallAt20)),
    recallAt32: meanNullable(goldProbes.map((p) => p.recallAt32)),
    precisionAt10: meanNullable(goldProbes.map((p) => p.precisionAt10)),
    ndcgAt10: meanNullable(goldProbes.map((p) => p.ndcgAt10)),
    mrr: meanNullable(goldProbes.map((p) => p.mrr)),
    emptyRecallAccuracy:
      emptyProbes.length > 0
        ? emptyProbes.filter((p) => p.emptyRecallCorrect === true).length / emptyProbes.length
        : null,
    evidenceCoverage: meanNullable(goldProbes.map((p) => p.evidenceCoverage)),
    groupHitRate:
      goldProbes.length > 0
        ? goldProbes.filter((p) => p.groupHit === true).length / goldProbes.length
        : null,
    forbiddenRate:
      forbiddenProbes.length > 0
        ? forbiddenProbes.filter((p) => p.forbiddenTriggered).length / forbiddenProbes.length
        : null,
    redundantRatio: probes.length > 0 ? probes.reduce((s, p) => s + p.redundantRatio, 0) / probes.length : 0,
    dependencyIntegrityRate:
      probes.length > 0 ? probes.filter((p) => p.dependencyIntegrity).length / probes.length : 1,
    budgetOverflowRate:
      probes.length > 0 ? probes.filter((p) => p.budgetOverflow).length / probes.length : 0,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
  };
}

export function storyGroupedBootstrapCI(
  probes: ProbeMetrics[],
  extractor: (probe: ProbeMetrics) => number | null,
  seed = 20260401,
  iterations = 400,
): BootstrapCI | null {
  const byStory = new Map<string, number[]>();
  for (const probe of probes) {
    const val = extractor(probe);
    if (val === null || !Number.isFinite(val)) continue;
    const list = byStory.get(probe.storyId) ?? [];
    list.push(val);
    byStory.set(probe.storyId, list);
  }
  const storyIds = [...byStory.keys()].sort();
  const nStories = storyIds.length;
  if (nStories === 0) return null;

  const allValues = storyIds.flatMap((id) => byStory.get(id)!);
  const mean = allValues.reduce((s, v) => s + v, 0) / allValues.length;
  if (nStories === 1) {
    return { mean, lower: mean, upper: mean, nStories: 1, uncertain: true };
  }

  const rand = createMulberry32(seed);
  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    let count = 0;
    for (let j = 0; j < nStories; j++) {
      const picked = storyIds[Math.floor(rand() * nStories)];
      const vals = byStory.get(picked)!;
      for (const v of vals) {
        sum += v;
        count++;
      }
    }
    samples.push(count > 0 ? sum / count : mean);
  }
  samples.sort((a, b) => a - b);
  const lower = samples[Math.floor(0.025 * (iterations - 1))];
  const upper = samples[Math.ceil(0.975 * (iterations - 1))];
  return {
    mean,
    lower,
    upper,
    nStories,
    uncertain: nStories < 3,
  };
}

export function floorBucketOf(asOfFloor: number): string {
  if (asOfFloor <= 50) return '0-50f';
  if (asOfFloor <= 100) return '51-100f';
  if (asOfFloor <= 150) return '101-150f';
  return '151+f';
}

export function summarizeBudgetReport(
  budget: number,
  probes: ProbeMetrics[],
  seed = 20260401,
  bootstrapIterations = 400,
): BenchBudgetReport {
  const overall = aggregateMetrics(probes);
  const byCategory: Partial<Record<TaskCategory, BenchMetrics>> = {};
  for (const cat of TASK_CATEGORIES) {
    const group = probes.filter((p) => p.category === cat);
    if (group.length > 0) byCategory[cat] = aggregateMetrics(group);
  }

  const bySplit: Partial<Record<BenchSplit, BenchMetrics>> = {};
  for (const split of ['l1', 'dev', 'val', 'blind-test'] as const) {
    const group = probes.filter((p) => p.split === split);
    if (group.length > 0) bySplit[split] = aggregateMetrics(group);
  }

  const byFloorBucket: Record<string, BenchMetrics> = {};
  const bucketOrder = ['0-50f', '51-100f', '101-150f', '151+f'];
  for (const bucket of bucketOrder) {
    const group = probes.filter((p) => floorBucketOf(p.asOfFloor) === bucket);
    if (group.length > 0) byFloorBucket[bucket] = aggregateMetrics(group);
  }

  const catMetrics = Object.values(byCategory).filter((m): m is BenchMetrics => Boolean(m));
  const macroAverage = {
    recallAt10: meanNullable(catMetrics.map((m) => m.recallAt10)),
    evidenceCoverage: meanNullable(catMetrics.map((m) => m.evidenceCoverage)),
    groupHitRate: meanNullable(catMetrics.map((m) => m.groupHitRate)),
    emptyRecallAccuracy: meanNullable(catMetrics.map((m) => m.emptyRecallAccuracy)),
  };

  const failures: FailureSample[] = [];
  for (const p of probes) {
    const reasons: string[] = [];
    if (p.budgetOverflow) reasons.push(`budgetOverflow(${p.totalUsedTokens}/${p.budget})`);
    if (!p.dependencyIntegrity) reasons.push(`dangling(${p.danglingRefs.join(',')})`);
    if (p.forbiddenTriggered) reasons.push(...p.forbiddenReasons);
    if (p.hasGold && p.groupHit === false) reasons.push(`missedGroup(cov=${((p.evidenceCoverage ?? 0) * 100).toFixed(0)}%)`);
    if (!p.hasGold && p.emptyRecallCorrect === false) reasons.push(`nonEmptyRecall(far=${p.farActivatedEventCount})`);
    if (reasons.length > 0) {
      failures.push({
        caseId: p.caseId,
        storyId: p.storyId,
        split: p.split,
        category: p.category,
        budget,
        reasons,
      });
    }
  }

  return {
    budget,
    overall,
    macroAverage,
    byCategory,
    bySplit,
    byFloorBucket,
    bootstrapCI: {
      evidenceCoverage: storyGroupedBootstrapCI(probes, (p) => p.evidenceCoverage, seed, bootstrapIterations),
      groupHitRate: storyGroupedBootstrapCI(
        probes,
        (p) => (p.groupHit === null ? null : p.groupHit ? 1 : 0),
        seed + 1,
        bootstrapIterations,
      ),
      recallAt10: storyGroupedBootstrapCI(probes, (p) => p.recallAt10, seed + 2, bootstrapIterations),
    },
    failures,
    probes,
  };
}

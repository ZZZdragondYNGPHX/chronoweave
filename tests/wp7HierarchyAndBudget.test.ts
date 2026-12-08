import { describe, expect, it } from 'vitest';
import { hashJson } from '../src/core/hash';
import { encodeWire, estimateTokens } from '../src/core/wireEncoder';
import {
  budgetObjective, IncrementalWireBudget, selectBudgetedClosure, tokenHalfUnits,
  WIRE_SECTIONS, wireChannelOf, type BudgetClosureCandidate, type WireRecord,
} from '../src/core/budgetSelector';
import { buildSceneGroups, coordinateHierarchy } from '../src/core/hierarchy';
import { recall } from '../src/core/recall';
import { DevLogger } from '../src/core/devLogger';
import { createEmptyManualOverrides, type ChapterSummaryNode, type EntityNode, type EventNode, type GraphEdge, type ProjectedGraph, type ProjectedTimeline } from '../src/types/graph';
import type { RecallIntent, RecallRequest, WireEncodeInput } from '../src/types/recall';
import { loadDefaultBenchDataset, runMemoGraphBench } from './bench/runner';
import { checkWireDependencyIntegrity, percentile } from './bench/metrics';
import { generateScaleFixture } from './bench/fixtures/l3ScaleGenerator';
import { createDefaultSettings } from '../src/types/settings';

const logger = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 5 });

const entity = (id: string, extra: Partial<EntityNode> = {}): EntityNode => ({
  id, name: id, kind: 'character', firstFloor: 0, lastFloor: 0, aliases: [], summary: '', ...extra,
});
const event = (id: string, floorId: number, extra: Partial<EventNode> = {}): EventNode => ({
  id, floorId, swipeId: 0, actorIds: [], targetIds: [], modality: 'FACT', atom: id,
  salience: 0.8, verbatimQuotes: [], ...extra,
});
const edge = (id: string, kind: GraphEdge['kind'], fromId: string, toId: string, extra: Partial<GraphEdge> = {}): GraphEdge => ({
  id, kind, fromId, toId, label: kind, sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1, ...extra,
});
const chapter = (extra: Partial<ChapterSummaryNode> = {}): ChapterSummaryNode => ({
  id: 'chapter', chatId: 'wp7', floorStart: 1, floorEnd: 4, swipeSignature: '', sourceDeltaHash: '',
  title: '往事', summary: '归还信物的旅程', keyEntityIds: ['p'], milestoneEventIds: ['a'],
  netStateChanges: [], status: 'ok', createdAt: 1, ...extra,
});
const intent = (primary: RecallIntent['primary']): RecallIntent => ({
  primary, kinds: [primary], activeEntityIds: [], explicitEntityIds: [], confidence: 1,
});
const wireInput = (extra: Partial<WireEncodeInput> = {}): WireEncodeInput => ({
  entities: [], bridgeEvents: [], recalledEvents: [], edges: [], verbatimQuotes: [],
  sentFloorIds: [9], truncatedFloorIds: [1, 2, 3, 4, 5, 6, 7, 8],
  budget: { totalTokens: 2048, bridgeRatio: 0.2, graphRatio: 0.6, quoteRatio: 0.2 }, ...extra,
});

function compatibilityInputs(): WireEncodeInput[] {
  const inputs: WireEncodeInput[] = [];
  for (const text of ['ASCII 123', '中文叙事奇数汉', 'Emoji 😀é𝄞\n"\\']) {
    const events = [
      event('a', 1, { actorIds: ['p'], targetIds: ['q'], atom: text, sceneTag: text,
        openLoop: { id: 'loop', status: 'open', description: text, triggerCondition: text } }),
      event('b', 3, { actorIds: ['q'], atom: text.repeat(3), causalNotes: text }),
      event('c', 7, { actorIds: ['p'], atom: text, mvuDiscrepancy: text }),
      event('sent', 9, { atom: text }),
    ];
    for (const totalTokens of [0, 120, 180, 240, 320, 512, 768, 1024, 2048, 4096]) {
      for (const perspective of [undefined, { mode: 'omniscient' as const }, { mode: 'character' as const, entityIds: ['p'] }]) {
        inputs.push(wireInput({
          entities: [entity('p', { name: text, aliases: ['别名'], summary: text }), entity('q')],
          bridgeEvents: [events[2]], recalledEvents: [events[1], events[0], events[3]], perspective,
          edges: [edge('cause', 'CAUSES', 'a', 'b'), edge('state', 'STATE', 'p', 'q'),
            edge('knows', 'KNOWS', 'q', 'a'), edge('invalid', 'CAUSES', 'missing', 'b')],
          chapters: [chapter({ summary: text })],
          epistemicHighlights: [{ actorId: 'p', targetId: 'b', status: 'UNKNOWN' }],
          timeline: { active: true, floorClocks: new Map([[1, { floorId: 1, phase: 1, day: 1, label: 'D1·晨' }]]),
            milestones: [], currentClock: 'D2·夜' },
          verbatimQuotes: [{ floorId: 1, text: text.repeat(8) }, { floorId: 1, text },
            { floorId: 3, speaker: '旁白', text }, { floorId: 9, text: 'sent' }],
          budget: { totalTokens, bridgeRatio: 0.2, graphRatio: 0.6, quoteRatio: 0.2 },
        }));
      }
    }
  }
  return inputs;
}

describe('WP7 legacy byte compatibility', () => {
  it('matches the frozen pre-WP7 encoder over 90 multilingual budget and perspective cases', () => {
    expect(hashJson(compatibilityInputs().map(input => encodeWire(input)))).toBe('2d7c60b51f03f227');
  });
  it('keeps the unqualified v1 protocol and exact no-perspective bytes', () => {
    const output = encodeWire(wireInput({ recalledEvents: [event('a', 1)] }));
    expect(output.wireText).toBe('MemoGraph Wire v1 | Historical memory; FACT/CLAIM/BELIEF/PLAN differ. STATE/EPISTEMIC [from,until) is historical. Now: f9 (sent f9).\n@RECALLED_CHAIN\na f1/s0 FACT []->[] "a"\n');
    expect(output.budgetDiagnostics).toBeUndefined();
  });
});

const record = (key: string, section: WireRecord['section'], text: string): WireRecord => ({
  key, section, text, channel: wireChannelOf(section),
});
const limits = { bridge: 100000, graph: 100000, quote: 100000 };

function fullSerialize(header: string, records: ReadonlyMap<string, WireRecord>) {
  const usage = { bridge: 0, graph: 0, quote: 0 };
  const chunks = WIRE_SECTIONS.map(section => {
    const rows = [...records.values()].filter(row => row.section === section);
    const text = rows.length ? `${section}\n${rows.map(row => row.text).join('\n')}\n` : '';
    usage[wireChannelOf(section)] += estimateTokens(text);
    return text;
  });
  const headerUsed = records.size ? estimateTokens(header) : 0;
  return { text: records.size ? header + chunks.join('') : '', usage, headerUsed,
    total: headerUsed + usage.bridge + usage.graph + usage.quote };
}

describe('WP7 exact half-unit accounting', () => {
  it.each(['', 'abc123', '中', '中文奇数汉', '😀é𝄞', 'a中😀\n"\\', '\ud800'])('matches estimateTokens for %j', text => {
    expect(Math.ceil(tokenHalfUnits(text) / 2)).toBe(estimateTokens(text));
  });
  it('matches full serialize through odd-Han rounding, duplicate dependencies, replacement and empty transitions', () => {
    const header = 'Header 中😀\n';
    const meter = new IncrementalWireBudget(header);
    const operations: Array<[WireRecord[], string[]]> = [
      [[], []],
      [[record('a', '@ENT', '中')], []],
      [[record('a', '@ENT', 'ignored duplicate'), record('b', '@ENT', '国')], []],
      [[record('c', '@BRIDGE', '😀'), record('d', '@RECALLED_CHAIN', 'ASCII')], []],
      [[record('short', '@VERBATIM', '引文')], []],
      [[record('long', '@VERBATIM', '中文引文😀')], ['short']],
      [[record('d', '@RECALLED_CHAIN', 'replaced 汉')], ['d']],
      [[], ['a', 'b', 'c', 'd', 'long']],
      [[record('after', '@ARCS', '复活')], []],
    ];
    for (const [add, remove] of operations) {
      const before = [...meter.records];
      const next = new Map(meter.records);
      for (const key of remove) next.delete(key);
      for (const row of add) if (!next.has(row.key)) next.set(row.key, row);
      const expected = fullSerialize(header, next);
      const trial = meter.preview(add, remove);
      expect([...meter.records]).toEqual(before);
      expect(trial.total).toBe(expected.total);
      expect(trial.headerUsed).toBe(expected.headerUsed);
      meter.commit(trial);
      expect([...meter.records]).toEqual([...next]);
      expect(meter.total).toBe(expected.total);
      expect(meter.usage).toEqual(expected.usage);
    }
  });
  it('matches full serialize on 240 deterministic mixed-section replacement trials', () => {
    const meter = new IncrementalWireBudget('奇 Header\n');
    const texts = ['ASCII', '汉', '中文', '😀', 'é𝄞中', 'a\nb\\c'];
    for (let i = 0; i < 240; i++) {
      const section = WIRE_SECTIONS[i % WIRE_SECTIONS.length];
      const lines = [record(`r${i % 19}`, section, texts[i % texts.length]),
        record(`shared${i % 3}`, '@ENT', '共享中')];
      const removals = i % 3 === 0 ? [`r${(i + 7) % 19}`, `r${i % 19}`] : [];
      const next = new Map(meter.records);
      for (const key of removals) next.delete(key);
      for (const line of lines) if (!next.has(line.key)) next.set(line.key, line);
      const trial = meter.preview(lines, removals);
      const expected = fullSerialize('奇 Header\n', next);
      expect(trial.total).toBe(expected.total);
      meter.commit(trial);
      expect(meter.usage).toEqual(expected.usage);
    }
  });
});

describe('WP7 deterministic hierarchy', () => {
  it('splits by floor gap, scene, story clock and participant continuity without mutating ownership', () => {
    const events = [event('b', 2, { actorIds: ['p'], sceneTag: '港口' }),
      event('a', 1, { actorIds: ['p'], sceneTag: '港口' }),
      event('c', 3, { actorIds: ['p'], sceneTag: '山林' }),
      event('d', 4, { actorIds: ['p'], sceneTag: '山林' }),
      event('e', 5, { actorIds: ['q'], sceneTag: '山林' }),
      event('f', 8, { actorIds: ['q'], sceneTag: '山林' })];
    const timeline: ProjectedTimeline = { active: true, milestones: [], floorClocks: new Map(
      [1, 2, 3, 4, 5, 8].map(floorId => [floorId, { floorId, phase: 1, day: floorId >= 4 ? 2 : 1, label: floorId >= 4 ? 'D2' : 'D1' }]),
    ) };
    const before = JSON.stringify(events);
    const groups = buildSceneGroups(events, timeline);
    expect(groups.map(group => group.eventIds)).toEqual([['a', 'b'], ['c'], ['d'], ['e'], ['f']]);
    expect(buildSceneGroups([...events].reverse(), timeline)).toEqual(groups);
    expect(JSON.stringify(events)).toBe(before);
    expect(buildSceneGroups([])).toEqual([]);
  });
  it('favors overview arcs while exempting direct hits, protected items, open loops and knowledge gaps', () => {
    const events = ['ordinary', 'direct', 'protected', 'loop', 'gap', 'salient'].map((id, i) => event(id, i + 1, {
      salience: id === 'salient' ? 1 : 0.2, actorIds: ['p'],
      ...(id === 'loop' ? { openLoop: { id: 'l', status: 'open' as const, description: '承诺', triggerCondition: '重逢' } } : {}),
    }));
    const plan = coordinateHierarchy({ intent: intent('overview'), events, chapters: [chapter({ floorEnd: 6 })],
      directEventIds: new Set(['direct']), protectedEventIds: new Set(['protected']), epistemicEventIds: new Set(['gap']) });
    expect(plan.preferredGranularity).toBe('chapter');
    expect(plan.scoreMultipliers.get('ordinary')).toBeLessThan(1);
    for (const id of ['direct', 'protected', 'loop', 'gap', 'salient']) expect(plan.scoreMultipliers.get(id)).toBe(1);
    const details = coordinateHierarchy({ intent: intent('fact'), events, chapters: [chapter({ floorEnd: 6 })] });
    expect(details.preferredGranularity).toBe('evidence');
    expect(details.scoreMultipliers.get('chapter')).toBeLessThan(details.scoreMultipliers.get('ordinary')!);
    expect(plan.chapterEventIds.get('chapter')).toHaveLength(6);
  });
  it('admits details ahead of arcs and drops highly atom-covered arcs from the actual selected view', () => {
    const events = [event('a', 1, { atom: '具体信物编号', salience: 0.2 }), event('b', 2, { atom: '交付地点', salience: 0.2 })];
    const chapters = [chapter({ floorEnd: 2, title: '旅程', summary: '信物的交接经过' })];
    const candidateScores = new Map([['a', 1], ['b', 1], ['chapter', 1]]);
    const detailPlan = coordinateHierarchy({ intent: intent('fact'), events, chapters, candidateScores });
    const detail = encodeWire(wireInput({ budgetMode: 'marginal', recalledEvents: events, chapters,
      candidateScores, hierarchyPlan: detailPlan, budget: { totalTokens: 1000, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } }));
    expect([...detail.includedRecalledEventIds].sort()).toEqual(['a', 'b']);
    expect(detail.includedChapterIds).toEqual([]);
    const overviewPlan = coordinateHierarchy({ intent: intent('overview'), events, chapters, candidateScores });
    const arcOnly = encodeWire(wireInput({ budgetMode: 'marginal', recalledEvents: [], chapters }));
    const overview = encodeWire(wireInput({ budgetMode: 'marginal', recalledEvents: events, chapters,
      candidateScores, hierarchyPlan: overviewPlan,
      budget: { totalTokens: arcOnly.tokenUsage.totalUsed, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } }));
    expect(overview.includedChapterIds).toEqual(['chapter']);
    expect(overview.includedRecalledEventIds).toEqual([]);
  });
});

describe('WP7 marginal closure selection', () => {
  it('beats sequential admission and reaches the exhaustive optimum on a tight small graph', () => {
    const shared = record('entity:p', '@ENT', 'p="中"');
    const candidates: BudgetClosureCandidate[] = [
      { id: 'large', channel: 'graph', relevance: 9, lines: [shared, record('large', '@RECALLED_CHAIN', 'L'.repeat(80))] },
      { id: 'small1', channel: 'graph', relevance: 6, lines: [shared, record('small1', '@RECALLED_CHAIN', 's'.repeat(35))] },
      { id: 'small2', channel: 'graph', relevance: 6, lines: [shared, record('small2', '@RECALLED_CHAIN', 't'.repeat(35))] },
    ];
    const budget = new IncrementalWireBudget('H\n').preview(candidates[0].lines).total;
    const meter = new IncrementalWireBudget('H\n');
    const selected = selectBudgetedClosure({ meter, candidates, totalBudget: budget, limits });
    const achieved = budgetObjective(candidates.filter(candidate => selected.selectedCandidateIds.includes(candidate.id)));
    let optimal = 0;
    for (let mask = 0; mask < 1 << candidates.length; mask++) {
      const subset = candidates.filter((_, index) => mask & (1 << index));
      const cost = new IncrementalWireBudget('H\n').preview(subset.flatMap(candidate => [...candidate.lines])).total;
      if (cost <= budget) optimal = Math.max(optimal, budgetObjective(subset));
    }
    const sequential = new IncrementalWireBudget('H\n');
    const sequentialCandidates: BudgetClosureCandidate[] = [];
    for (const candidate of candidates) {
      const trial = sequential.preview(candidate.lines);
      if (trial.total <= budget) { sequential.commit(trial); sequentialCandidates.push(candidate); }
    }
    expect(selected.selectedCandidateIds).toEqual(['small1', 'small2']);
    expect(achieved / optimal).toBe(1);
    expect(achieved).toBeGreaterThan(budgetObjective(sequentialCandidates));
    console.info(`WP7 small-graph approximation: ${achieved}/${optimal}=1.000; sequential=${budgetObjective(sequentialCandidates)}/${optimal}`);
  });
  it('accounts shared dependencies once and accepts positive zero-cost groups before finite ratios', () => {
    const meter = new IncrementalWireBudget('H\n');
    const dependency = record('entity:p', '@ENT', '共享实体');
    const first = [dependency, record('event:a', '@RECALLED_CHAIN', 'a')];
    meter.commit(meter.preview(first));
    expect(meter.preview(first).deltaTokens).toBe(0);
    const candidates: BudgetClosureCandidate[] = [
      { id: 'new', channel: 'graph', lines: [dependency, record('event:b', '@RECALLED_CHAIN', 'b')], relevance: 2 },
      { id: 'free', channel: 'graph', lines: first, relevance: 1 },
      { id: 'zeroNoise', channel: 'graph', lines: [], relevance: 0, coverage: ['fake'] },
      { id: 'negativeNoise', channel: 'graph', lines: [], relevance: -1, coverage: ['fake2'] },
    ];
    expect(meter.preview(candidates[0].lines).deltaTokens).toBe(2);
    const result = selectBudgetedClosure({ meter, candidates, totalBudget: meter.total + 2, limits });
    expect(result.selectedCandidateIds).toEqual(['free', 'new']);
    expect(meter.records.size).toBe(3);
  });
  it('applies coverage/support and redundancy to the marginal set objective', () => {
    const candidates: BudgetClosureCandidate[] = [
      { id: 'a', channel: 'graph', lines: [], relevance: 0.1, coverage: ['scene'], dependencySupport: ['p'], redundancy: ['same'] },
      { id: 'b', channel: 'graph', lines: [], relevance: 0.1, coverage: ['scene'], dependencySupport: ['p'], redundancy: ['same'] },
      { id: 'c', channel: 'graph', lines: [], relevance: 0.1, coverage: ['other'], dependencySupport: ['q'], redundancy: ['other'] },
    ];
    const result = selectBudgetedClosure({ meter: new IncrementalWireBudget(''), candidates, totalBudget: 0, limits });
    expect(result.selectedCandidateIds).toEqual(['a', 'c']);
    expect(budgetObjective([candidates[0], candidates[2]])).toBeGreaterThan(budgetObjective(candidates));
  });
  it('keeps state/knowledge before core and bridge, reporting protected rows it cannot fit', () => {
    const candidates: BudgetClosureCandidate[] = [
      { id: 'bridge', channel: 'bridge', relevance: 100, protectedPriority: 1, protectedIds: ['bridge'],
        lines: [record('bridge', '@BRIDGE', 'b'.repeat(25))] },
      { id: 'core', channel: 'graph', relevance: 100, protectedPriority: 2, protectedIds: ['core'],
        lines: [record('core', '@RECALLED_CHAIN', 'c'.repeat(25))] },
      { id: 'state', channel: 'graph', relevance: 1, protectedPriority: 3, protectedIds: ['state'],
        lines: [record('state', '@STATE_EVO', 's'.repeat(25))] },
    ];
    const meter = new IncrementalWireBudget('H\n');
    const budget = meter.preview(candidates[2].lines).total;
    const result = selectBudgetedClosure({ meter, candidates, totalBudget: budget, limits });
    expect(result.selectedCandidateIds).toEqual(['state']);
    expect(result.diagnostics).toEqual({ trimmedCount: 2, protectedTrimmedIds: ['core', 'bridge'], reason: 'protected_over_budget' });
    expect(meter.total).toBeLessThanOrEqual(budget);
  });
  it('never overflows, closes references and sorts bridge/chain by floor across every tight budget', () => {
    const events = [event('a', 1, { actorIds: ['p'], targetIds: ['q'] }),
      event('b', 2, { actorIds: ['p'] }), event('c', 3, { targetIds: ['q'] })];
    const bridge = [event('b8', 8, { actorIds: ['p'] }), event('b6', 6, { actorIds: ['p'] }), event('b7', 7, { actorIds: ['p'] })];
    const edges = [edge('cause', 'CAUSES', 'a', 'b'), edge('enable', 'ENABLES', 'b', 'c', { sourceFloor: 2 }),
      edge('state', 'STATE', 'p', 'q'), edge('gap', 'UNAWARE_OF', 'p', 'c', { sourceFloor: 3 }),
      edge('bridgeDep', 'CAUSES', 'b6', 'c', { sourceFloor: 6 })];
    for (let budget = 0; budget <= 1200; budget += 13) {
      const output = encodeWire(wireInput({ budgetMode: 'marginal', entities: [entity('p'), entity('q')],
        recalledEvents: [events[2], events[0], events[1]], bridgeEvents: bridge, edges,
        protectedEventIds: new Set(['a']), protectedEdgeIds: new Set(['state', 'gap']),
        budget: { totalTokens: budget, bridgeRatio: 0.2, graphRatio: 0.6, quoteRatio: 0.2 } }));
      expect(output.tokenUsage.totalUsed).toBeLessThanOrEqual(budget);
      expect(estimateTokens(output.wireText)).toBeLessThanOrEqual(budget);
      expect(checkWireDependencyIntegrity(output.wireText)).toEqual({ ok: true, danglingRefs: [] });
      const bridgeFloors = [...output.wireText.matchAll(/^b[678] f(\d+)\/s/gm)].map(match => Number(match[1]));
      expect(bridgeFloors).toEqual([...bridgeFloors].sort((a, b) => a - b));
      if (bridgeFloors.length) expect(bridgeFloors).toEqual([6, 7, 8].filter(floor => floor >= bridgeFloors[0]));
      const chain = output.wireText.split('@RECALLED_CHAIN\n')[1]?.split('\n@')[0] ?? '';
      const floors = chain.split('\n').filter(Boolean).map(line => {
        const eventFloor = line.match(/^([abc]) f(\d+)\/s/);
        return eventFloor ? Number(eventFloor[2]) : edges.find(edge => line.startsWith(`${edge.id} `))?.sourceFloor ?? Infinity;
      });
      expect(floors).toEqual([...floors].sort((a, b) => a - b));
    }
  });
  it('refuses an event whose participant entity is unavailable, and rejects zero/negative-scored noise', () => {
    const output = encodeWire(wireInput({ budgetMode: 'marginal',
      recalledEvents: [event('dangling', 1, { actorIds: ['missing'] }), event('zero', 2), event('negative', 3)],
      candidateScores: new Map([['zero', 0], ['negative', -1]]) }));
    expect(output.wireText).toBe('');
    expect(output.budgetDiagnostics?.reason).toBe('non_positive_gain');
  });
});

describe('WP7 recall integration', () => {
  it('defaults next to hierarchy/marginal, forwards diagnostics, and leaves the legacy engine switch isolated', () => {
    const a = event('a', 1, { actorIds: ['p'], atom: '林归还信物' });
    const graph: ProjectedGraph = { chatId: 'wp7', entities: new Map([['p', entity('p', { name: '林' })]]),
      events: new Map([['a', a]]), edges: new Map(), spans: new Map(), floorDeltaStatus: new Map(),
      manualOverrides: createEmptyManualOverrides(),
      activeFloorSwipes: [0, 1, 2].map(floorId => ({ floorId, swipeId: 0 })) };
    const request: RecallRequest = { engine: 'next', queryText: '林归还了什么信物？', recentTexts: [],
      truncationPlan: { totalFloors: 3, sentFloorIds: [0, 2], truncatedFloorIds: [1],
        farTruncatedFloorIds: [1], bridgeFloorIds: [], hiddenFloorIds: [], alwaysKeptFloor0: true },
      budget: { totalTokens: 1024, bridgeRatio: 0.2, graphRatio: 0.6, quoteRatio: 0.2, bridgeMaxFloors: 0 } };
    const implicit = recall(graph, request, logger);
    const explicit = recall(graph, { ...request, nextOptions: { useHierarchy: true, budgetMode: 'marginal' } }, logger);
    expect(implicit.wireText).toBe(explicit.wireText);
    expect(implicit.budgetDiagnostics).toEqual(explicit.budgetDiagnostics);
    expect(implicit.budgetDiagnostics).toBeDefined();
    expect(implicit.activatedEventIds).toContain('a');
    expect(recall(graph, { ...request, nextOptions: { budgetMode: 'legacy', useHierarchy: false } }, logger).budgetDiagnostics).toBeUndefined();
    const legacy = recall(graph, { ...request, engine: 'legacy' }, logger);
    const legacyWithNextOptions = recall(graph, { ...request, engine: 'legacy',
      nextOptions: { useHierarchy: true, budgetMode: 'marginal' } }, logger);
    expect(legacy.wireText).toBe(legacyWithNextOptions.wireText);
    expect(legacy.budgetDiagnostics).toBeUndefined();
    const decided = recall(graph, { ...request, queryText: 'xyzunrelated',
      chapters: [chapter({ floorStart: 1, floorEnd: 1 })],
      decisionResult: { skipFarRecall: false, selectedChapterIds: ['chapter'], selectedEventIds: [],
        triggeredLoopIds: [], rationale: 'selected chapter', latencyMs: 0 } }, logger);
    expect(decided.activatedChapterIds).toContain('chapter');
  });
});

const benchmarkEnabled = (globalThis as { process?: { env?: Record<string, string> } }).process?.env?.WP7_BENCH === '1';
describe.runIf(benchmarkEnabled)('WP7 A9 ablation and L3 performance', () => {
  it('compares four budgets on all 176 L1+L2 probes, without vectors and with each probe perspective', () => {
    const dataset = loadDefaultBenchDataset();
    expect(dataset.probes).toHaveLength(176);
    const rows = [];
    for (const mode of ['WP6', 'WP7'] as const) {
      const report = runMemoGraphBench({ ...dataset, label: mode, useVector: false, bootstrapIterations: 1,
        recallFn: (graph, request, context) => recall(graph, { ...request, engine: 'next',
          nextOptions: { perspective: context.probe.perspective, useHierarchy: mode === 'WP7',
            budgetMode: mode === 'WP7' ? 'marginal' : 'legacy' } }, logger) });
      for (const budget of report.budgets) {
        const metrics = report.byBudget[budget].overall;
        expect(metrics.dependencyIntegrityRate).toBe(1);
        expect(metrics.budgetOverflowRate).toBe(0);
        rows.push({ mode, budget, EvidCov: metrics.evidenceCoverage, GroupHit: metrics.groupHitRate,
          RedundantRatio: metrics.redundantRatio, Forbid: metrics.forbiddenRate,
          DepOK: metrics.dependencyIntegrityRate, Ovfl: metrics.budgetOverflowRate,
          P50: metrics.latencyP50Ms, P95: metrics.latencyP95Ms });
      }
    }
    console.info('WP7_A9', JSON.stringify(rows));
  }, 120000);
  it('measures repeated cold and warm P50/P95 for WP6 and WP7 at 100/500/1000/3000 floors', () => {
    const rows = [];
    for (const floors of [100, 500, 1000, 3000] as const) {
      const fixture = generateScaleFixture(floors);
      for (const mode of ['WP6', 'WP7'] as const) {
        const cold: number[] = [], warm: number[] = [];
        for (let round = 0; round < 3; round++) {
          const graph = fixture.project();
          for (let index = 0; index < fixture.queries.length; index++) {
            const query = fixture.queries[index];
            const request: RecallRequest = { chapters: fixture.chapters, queryText: query.query,
              recentTexts: query.recentTexts, truncationPlan: fixture.truncationPlan,
              activeEntityAnchors: query.activeEntityAnchors,
              engine: 'next' as const,
              nextOptions: { useHierarchy: mode === 'WP7', budgetMode: mode === 'WP7' ? 'marginal' as const : 'legacy' as const },
              budget: { ...createDefaultSettings().budget, totalTokens: 2048, bridgeMaxFloors: 8 } };
            const start = performance.now();
            const output = recall(graph, request, logger);
            const elapsed = performance.now() - start;
            (index === 0 ? cold : warm).push(elapsed);
            expect(output.tokenUsage.totalUsed).toBeLessThanOrEqual(2048);
            expect(checkWireDependencyIntegrity(output.wireText).ok).toBe(true);
          }
        }
        const row = { mode, floors, coldN: cold.length, warmN: warm.length, coldP50: percentile(cold, 50),
          coldP95: percentile(cold, 95), warmP50: percentile(warm, 50), warmP95: percentile(warm, 95) };
        rows.push(row);
        console.info('WP7_L3_POINT', JSON.stringify(row));
      }
    }
    console.info('WP7_L3', JSON.stringify(rows));
  }, 300000);
});

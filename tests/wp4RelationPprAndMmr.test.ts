import { describe, expect, it } from 'vitest';
import { DevLogger } from '../src/core/devLogger';
import { DEFAULT_MMR_LAMBDA, selectDiverseEventsMMR } from '../src/core/mmr';
import { buildAdjacency, DEFAULT_PPR_DAMPING, directedPersonalizedPageRank, personalizedPageRank } from '../src/core/ppr';
import { prepareRecallCandidates, recall } from '../src/core/recall';
import { buildRelationGraph, type DirectedTransitionGraph } from '../src/core/relationGraph';
import { createEmptyManualOverrides, type ChapterSummaryNode, type EntityNode, type EventNode, type GraphEdge, type ProjectedGraph } from '../src/types/graph';
import type { NextRecallOptions, RecallIntent, RecallRequest } from '../src/types/recall';
import { loadDefaultBenchDataset, runMemoGraphBench } from './bench/runner';
import type { BenchBudgetReport, BenchMetrics } from './bench/types';

const logger = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 10 });
const event = (id: string, extra: Partial<EventNode> = {}): EventNode => ({
  id, atom: '沈砚收好青玉密钥', floorId: 1, swipeId: 0, modality: 'FACT',
  actorIds: ['hero'], targetIds: ['key'], salience: 0.8, verbatimQuotes: [], ...extra,
});
const entity = (id: string): EntityNode => ({
  id, name: id, aliases: [], kind: 'character', summary: '', firstFloor: 0, lastFloor: 20,
});
const edge = (id: string, kind: GraphEdge['kind'], fromId: string, toId: string, extra: Partial<GraphEdge> = {}): GraphEdge => ({
  id, kind, fromId, toId, label: kind, weight: 1, sourceFloor: 1, validFromFloor: 1, sourceSwipeId: 0, ...extra,
});
const intent = (primary: RecallIntent['primary'], extra: Partial<RecallIntent> = {}): RecallIntent => ({
  primary, kinds: [primary], activeEntityIds: [], explicitEntityIds: [], confidence: 1, ...extra,
});
function graph(events: EventNode[] = [], edges: GraphEdge[] = [], entityIds = ['hero', 'key']): ProjectedGraph {
  return {
    chatId: 'wp4', events: new Map(events.map(e => [e.id, e])), edges: new Map(edges.map(e => [e.id, e])),
    entities: new Map(entityIds.map(id => [id, entity(id)])), spans: new Map(),
    activeFloorSwipes: [], floorDeltaStatus: new Map(), manualOverrides: createEmptyManualOverrides(),
  };
}
const request = (extra: Partial<RecallRequest> = {}): RecallRequest => ({
  engine: 'next', queryText: '沈砚青玉密钥藏在哪里', recentTexts: [],
  truncationPlan: {
    totalFloors: 22, sentFloorIds: [0, 21], truncatedFloorIds: Array.from({ length: 20 }, (_, i) => i + 1),
    bridgeFloorIds: [], farTruncatedFloorIds: Array.from({ length: 20 }, (_, i) => i + 1),
    hiddenFloorIds: [], alwaysKeptFloor0: true,
  },
  budget: { totalTokens: 16000, bridgeRatio: 0.1, graphRatio: 0.8, quoteRatio: 0.1, bridgeMaxFloors: 0 },
  ...extra,
});
const weight = (g: DirectedTransitionGraph, from: string, to: string) =>
  g.nodes.get(from)!.outgoing.find(e => e.toId === to)!.weight;
const ids = (events: EventNode[]) => events.map(e => e.id);

describe('WP4 relation-aware directed projection', () => {
  it.each(['CAUSES', 'ENABLES', 'FULFILLS'] as const)('preserves %s direction and reverses emphasis for reason queries', kind => {
    const g = graph([event('a'), event('b')], [edge('r', kind, 'a', 'b')]);
    const before = JSON.stringify([...g.edges]);
    const why = buildRelationGraph(g, intent('causal'), [], { queryText: '为什么会发生？' });
    const consequence = buildRelationGraph(g, intent('causal'), [], { queryText: '这会带来什么后果？' });
    expect(weight(why, 'b', 'a')).toBeGreaterThan(weight(why, 'a', 'b') * 4);
    expect(weight(consequence, 'a', 'b')).toBeGreaterThan(weight(consequence, 'b', 'a') * 4);
    expect(weight(why, 'a', 'b')).toBeGreaterThan(0);
    expect(JSON.stringify([...g.edges])).toBe(before);
  });

  it('retains invalid STATE weights for history and suppresses them for current/default queries', () => {
    const g = graph([event('old'), event('new')], [
      edge('old-state', 'STATE', 'hero', 'old', { invalidAtFloor: 4 }),
      edge('new-state', 'STATE', 'hero', 'new'),
    ]);
    // Remove implicit participation so this assertion isolates relation weights.
    for (const e of g.events.values()) { e.actorIds = []; e.targetIds = []; }
    for (const primary of ['state', 'unknown'] as const) {
      const current = buildRelationGraph(g, intent(primary));
      expect(weight(current, 'hero', 'old')).toBeLessThan(weight(current, 'hero', 'new') * 0.1);
    }
    for (const historical of [intent('history'), intent('fact', { timeConstraint: { historical: true } })]) {
      const history = buildRelationGraph(g, historical);
      expect(weight(history, 'hero', 'old')).toBe(weight(history, 'hero', 'new'));
    }
  });

  it('counts degree across event/entity/span/chapter links and suppresses all four edge families', () => {
    const g = graph([event('ev', { actorIds: ['hub'], targetIds: [] })],
      Array.from({ length: 8 }, (_, i) => edge(`r${i}`, 'SYNONYM', 'hub', `peer${i}`)),
      ['hub', ...Array.from({ length: 8 }, (_, i) => `peer${i}`)]);
    for (let i = 0; i < 8; i++) g.spans.set(`sp${i}`, {
      id: `sp${i}`, floorId: 1, swipeId: 0, role: 'assistant', speaker: '', text: '',
      entityIds: ['hub'], eventIds: [],
    });
    const chapter: ChapterSummaryNode = {
      id: 'ch', chatId: 'wp4', status: 'ok', floorStart: 1, floorEnd: 3, title: '', summary: '',
      keyEntityIds: ['hub'], milestoneEventIds: [], netStateChanges: [], swipeSignature: '', sourceDeltaHash: '', createdAt: 0,
    };
    const damped = buildRelationGraph(g, intent('fact'), [chapter]);
    const plain = buildRelationGraph(g, intent('fact'), [chapter], { hubDegreeThreshold: 100 });
    expect(damped.entityDegrees.get('hub')).toBe(18);
    for (const from of ['ev', 'peer0', 'sp0', 'ch']) {
      expect(weight(damped, from, 'hub') / weight(plain, from, 'hub')).toBeCloseTo(Math.sqrt(16 / 18), 12);
    }
    const node = damped.nodes.get('hub')!;
    expect(node.outWeight).toBeCloseTo(node.outgoing.reduce((sum, link) => sum + link.weight, 0), 12);
  });

  it('marks symmetric conflicts and strengthens epistemic relations without changing authority', () => {
    const g = graph([event('a'), event('b')], [
      edge('conflict', 'CONTRADICTS', 'a', 'b'), edge('knows', 'KNOWS', 'hero', 'a'),
    ]);
    const fact = buildRelationGraph(g, intent('fact'));
    const epistemic = buildRelationGraph(g, intent('epistemic'));
    expect(fact.nodes.get('a')!.outgoing.find(e => e.toId === 'b')?.conflict).toBe(true);
    expect(weight(fact, 'a', 'b')).toBe(weight(fact, 'b', 'a'));
    expect(weight(epistemic, 'hero', 'a')).toBeGreaterThan(weight(fact, 'hero', 'a'));
    expect(g.edges.get('knows')?.kind).toBe('KNOWS');
  });
});

function transitionGraph(arcs: Array<[string, string, number]>, allIds: string[]): DirectedTransitionGraph {
  return {
    nodeIds: allIds,
    entityDegrees: new Map(),
    nodes: new Map(allIds.map(id => {
      const outgoing = arcs.filter(([from]) => from === id).map(([, toId, weight]) => ({ toId, weight, conflict: false }));
      return [id, { outgoing, outWeight: outgoing.reduce((sum, e) => sum + e.weight, 0) }];
    })),
  };
}

describe('WP4 directed PPR', () => {
  it('returns empty for zero/unknown/non-finite seeds', () => {
    const g = transitionGraph([], ['a']);
    expect(directedPersonalizedPageRank(g, new Map())).toEqual(new Map());
    expect(directedPersonalizedPageRank(g, new Map([['missing', 1], ['a', 0]]))).toEqual(new Map());
    expect(directedPersonalizedPageRank(g, new Map([['a', NaN]]))).toEqual(new Map());
  });

  it('redistributes dangling mass through restart and leaves disconnected components at zero', () => {
    const g = transitionGraph([['a', 'b', 1], ['c', 'c', 1]], ['a', 'b', 'c', 'isolated']);
    const scores = directedPersonalizedPageRank(g, new Map([['a', 1]]), { damping: 0.85, tolerance: 1e-12, maxIterations: 200 });
    expect(scores.get('a')).toBeCloseTo(1 / 1.85, 10);
    expect(scores.get('b')).toBeCloseTo(0.85 / 1.85, 10);
    expect(scores.get('c')).toBe(0);
    expect(scores.get('isolated')).toBe(0);
    expect([...scores.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });

  it('supports cycles, self-loops, multiple seeds and deterministic insertion-independent projections', () => {
    const g = graph([event('b'), event('a')], [edge('r', 'CAUSES', 'a', 'b'), edge('self', 'STATE', 'a', 'a')]);
    const projection = buildRelationGraph(g, intent('causal'));
    const reverse = buildRelationGraph({ ...g, events: new Map([...g.events].reverse()), edges: new Map([...g.edges].reverse()) }, intent('causal'));
    const seeds = new Map([['a', 2], ['b', 1]]);
    expect(directedPersonalizedPageRank(projection, seeds)).toEqual(directedPersonalizedPageRank(reverse, seeds));
    expect([...directedPersonalizedPageRank(projection, seeds).values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    const single = transitionGraph([['a', 'a', 1]], ['a']);
    expect(directedPersonalizedPageRank(single, new Map([['a', 1]]))).toEqual(new Map([['a', 1]]));
  });

  it('stops on L1 residual, while tolerance=0 allows the configured iteration bound', () => {
    const g = transitionGraph([['a', 'b', 1], ['b', 'a', 1]], ['a', 'b']);
    const seed = new Map([['a', 1]]);
    const one = directedPersonalizedPageRank(g, seed, { maxIterations: 1 });
    expect(directedPersonalizedPageRank(g, seed, { tolerance: 2 })).toEqual(one);
    const converged = directedPersonalizedPageRank(g, seed);
    expect(converged.get('a')).toBeCloseTo(1 / (1 + DEFAULT_PPR_DAMPING), 5);
    expect(converged.get('b')).toBeCloseTo(DEFAULT_PPR_DAMPING / (1 + DEFAULT_PPR_DAMPING), 5);
    expect(converged).not.toEqual(one);
    expect(() => directedPersonalizedPageRank(g, seed, { damping: 2 })).toThrow(RangeError);
  });

  it('leaves original undirected PPR contracts available', () => {
    const g = graph([event('a'), event('b')], [edge('r', 'CAUSES', 'a', 'b')]);
    const adjacency = buildAdjacency(g);
    expect(adjacency.get('a')!.get('b')).toBe(adjacency.get('b')!.get('a'));
    expect([...personalizedPageRank(adjacency, new Map([['a', 1]])).values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });
});

describe('WP4 graph-aware MMR', () => {
  const select = (g: ProjectedGraph, extra: Partial<Parameters<typeof selectDiverseEventsMMR>[1]> = {}) =>
    selectDiverseEventsMMR([...g.events.values()].map((e, i) => ({ event: e, score: 10 - i })), { graph: g, ...extra });

  it('omits homogeneous duplicate evidence and prefers a diverse alternative', () => {
    const g = graph([event('a'), event('b'), event('c', { atom: '林墨在山顶发现密道', actorIds: ['other'], targetIds: [] })]);
    expect(ids(select(g))).toEqual(['a', 'c']);
    expect(ids(select(g, { maxEvents: 2 }))).toEqual(['a', 'c']);
    expect(ids(select(g, { protectedEvents: new Set(['b']), maxEvents: 1 }))).toEqual(['b']);
  });

  it('normalizes score scale and handles zero relevance deterministically', () => {
    const g = graph([event('b'), event('a'), event('c', { atom: '山顶密道', actorIds: [] })]);
    const candidates = [...g.events.values()].map((e, i) => ({ event: e, score: 100 - i }));
    const a = selectDiverseEventsMMR(candidates, { graph: g });
    const b = selectDiverseEventsMMR(candidates.map(c => ({ ...c, score: c.score * 0.001 })), { graph: g });
    expect(ids(a)).toEqual(ids(b));
    expect(ids(selectDiverseEventsMMR(candidates.map(c => ({ ...c, score: 0 })).reverse(), { graph: g }))[0]).toBe('a');
    expect(selectDiverseEventsMMR([], { graph: g })).toEqual([]);
  });

  it.each(['CONTRADICTS', 'FULFILLS', 'CAUSES', 'ENABLES'] as const)('cannot discard either endpoint of %s even with maxEvents=1', kind => {
    const g = graph([event('a'), event('b')], [edge('r', kind, 'a', 'b')]);
    expect(ids(select(g, { maxEvents: 1, lambda: 0 }))).toEqual(['a', 'b']);
  });

  it('protects old/new STATE evidence of the same subject', () => {
    const g = graph([event('old'), event('new')], [
      edge('s-old', 'STATE', 'hero', 'old', { invalidAtFloor: 2 }),
      edge('s-new', 'STATE', 'hero', 'new', { validFromFloor: 2, sourceFloor: 2 }),
    ]);
    expect(ids(select(g, { maxEvents: 1 }))).toEqual(['old', 'new']);
  });

  it('protects distinct character knowledge and misbelief about the same topic', () => {
    const g = graph([event('knows'), event('believes')], [
      edge('k', 'KNOWS', 'hero', 'knows'), edge('m', 'MISBELIEVES', 'other', 'believes'),
    ], ['hero', 'other', 'key']);
    expect(ids(select(g, { maxEvents: 1 }))).toEqual(['knows', 'believes']);
  });

  it('protects state evolution and epistemic evidence sourced by entity-to-entity edges', () => {
    const stateGraph = graph([event('old'), event('new', { floorId: 2 })], [
      edge('s1', 'STATE', 'hero', 'key', { invalidAtFloor: 2 }),
      edge('s2', 'STATE', 'hero', 'key', { validFromFloor: 2, sourceFloor: 2 }),
    ]);
    expect(ids(select(stateGraph, { maxEvents: 1 }))).toEqual(['old', 'new']);
    const epistemicGraph = graph([
      event('knows'), event('unaware', { actorIds: ['other'], floorId: 2 }),
    ], [
      edge('k', 'KNOWS', 'hero', 'key'),
      edge('u', 'UNAWARE_OF', 'other', 'key', { sourceFloor: 2 }),
    ], ['hero', 'other', 'key']);
    expect(ids(select(epistemicGraph, { maxEvents: 1 }))).toEqual(['knows', 'unaware']);
  });

  it('protects open-loop promise and resolution without requiring a FULFILLS edge', () => {
    const g = graph([
      event('promise', { openLoop: { id: 'loop', status: 'resolved', description: '归还密钥', triggerCondition: '天亮', resolvedAtFloor: 2 } }),
      event('resolution', { floorId: 2 }),
    ]);
    expect(ids(select(g, { maxEvents: 1 }))).toEqual(['promise', 'resolution']);
  });

  it('uses optional vectors and shared EvidenceSpan sources without suppressing complementarity', () => {
    const g = graph([event('a'), event('b', { floorId: 2 })], [edge('r', 'CONTRADICTS', 'a', 'b')]);
    g.spans.set('span', { id: 'span', floorId: 1, swipeId: 0, role: 'assistant', speaker: '', text: '', entityIds: [], eventIds: ['a', 'b'] });
    expect(ids(select(g, { embeddings: new Map([['a', [1, 0]], ['b', [1, 0]]]), maxEvents: 1 }))).toEqual(['a', 'b']);
  });
});

describe('WP4 next recall integration and bounded closure', () => {
  it('skips the PPR channel without penalizing direct channels and supports all PPR modes', () => {
    const g = graph([event('a'), event('b', { atom: '青玉密钥被移到山顶' })], [edge('r', 'CAUSES', 'a', 'b')]);
    for (const pprMode of ['none', 'legacy', 'relation'] as const) {
      const prepared = prepareRecallCandidates(g, request({ nextOptions: { pprMode } }));
      expect(prepared.fusionResult?.activeChannels).toContain('bm25f');
      if (pprMode === 'none') {
        expect(prepared.ppr.size).toBe(0);
        expect(prepared.fusionResult?.activeChannels).not.toContain('ppr');
        expect(Object.values(prepared.fusionResult!.channelWeights).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
      } else expect(prepared.ppr.get('a')).toBeGreaterThan(0);
    }
    const none = recall(g, request({ nextOptions: { pprMode: 'none', fusionMode: 'legacy_linear' } }), logger);
    expect(none.activatedEventIds).toContain('a');
  });

  it('bounds edge expansion, keeps direct causal evidence ahead of hub states and respects zero', () => {
    const g = graph([event('seed'), event('cause', { atom: '被选中的因果前端' }),
      ...Array.from({ length: 60 }, (_, i) => event(`filler${i}`, { floorId: (i % 20) + 1, atom: `无关状态${i}` }))],
    [edge('causal', 'CAUSES', 'cause', 'seed'),
      ...Array.from({ length: 60 }, (_, i) => edge(`state${i}`, 'STATE', 'hero', `filler${i}`))]);
    const base = request({
      nextOptions: { maxClosureEdges: 4 },
      decisionResult: { selectedEventIds: ['seed', 'cause'], selectedChapterIds: [], triggeredLoopIds: [], skipFarRecall: false, rationale: '', latencyMs: 0 },
    });
    const snap = recall(g, base, logger);
    expect(snap.activatedEdgeIds).toContain('causal');
    expect(snap.activatedEdgeIds.length).toBeLessThanOrEqual(4);
    const zero = recall(g, { ...base, nextOptions: { maxClosureEdges: 0 } }, logger);
    expect(zero.activatedEdgeIds).toEqual([]);
    expect(zero.activatedEventIds).toEqual(expect.arrayContaining(['seed', 'cause']));
    expect(snap.activatedEventIds).not.toContain('filler59');
    const automatic = recall(g, request({ nextOptions: { maxClosureEdges: 4, useMmr: false } }), logger);
    expect(automatic.activatedEdgeIds.length).toBeLessThanOrEqual(4);
  });

  it('limits transitive expansion to two layers and prioritizes protected edges within the cap', () => {
    const chain = graph([event('seed'), ...Array.from({ length: 8 }, (_, i) => event(`hop${i}`, { atom: `间接证据${i}` }))],
      [edge('first', 'CAUSES', 'seed', 'hop0'), ...Array.from({ length: 7 }, (_, i) => edge(`link${i}`, 'CAUSES', `hop${i}`, `hop${i + 1}`))]);
    const req = request({ nextOptions: { pprMode: 'none', useMmr: false, maxClosureEdges: 20 } });
    const prepared = prepareRecallCandidates(chain, req);
    // Isolate a single direct candidate, leaving the rest eligible only for closure.
    prepared.fusionResult!.candidateMap = new Map([...prepared.fusionResult!.candidateMap].filter(([id]) => id === 'seed'));
    const snap = recall(chain, req, logger, prepared);
    expect(snap.activatedEventIds).toEqual(expect.arrayContaining(['seed', 'hop0', 'hop1']));
    expect(snap.activatedEventIds).not.toContain('hop2');
    const g = graph([event('seed')], [edge('protected', 'STATE', 'hero', 'key'), edge('ordinary', 'CAUSES', 'seed', 'key')]);
    const protectedSnap = recall(g, request({ activeEntityAnchors: [{ entityId: 'hero', weight: 1 }], nextOptions: { maxClosureEdges: 1 } }), logger);
    expect(protectedSnap.activatedEdgeIds).toEqual(['protected']);
  });

  it('keeps Decision selection authoritative and bypasses MMR', () => {
    const g = graph([event('a'), event('duplicate')]);
    const decisionResult = { selectedEventIds: ['a', 'duplicate'], selectedChapterIds: [], triggeredLoopIds: [], skipFarRecall: false, rationale: '', latencyMs: 0 };
    expect(recall(g, request({ decisionResult }), logger).activatedEventIds).toEqual(expect.arrayContaining(['a', 'duplicate']));
    expect(recall(g, request({ nextOptions: { maxClosureEdges: 0 } }), logger).activatedEventIds).toEqual(['a']);
  });

  it('does not reintroduce MMR duplicates through ordinary state closure', () => {
    const g = graph([event('a'), event('duplicate')], [edge('s1', 'STATE', 'hero', 'a'), edge('s2', 'STATE', 'hero', 'duplicate')]);
    const snap = recall(g, request(), logger);
    expect(snap.activatedEventIds).toEqual(['a']);
    expect(snap.activatedEdgeIds).toEqual(['s1']);
  });
});

// Explicit phases keep the blind split out of ordinary regression and tuning runs.
// WP4_BENCH=tune|final npx vitest run tests/wp4RelationPprAndMmr.test.ts -t 'WP4 A5/A6'
const benchPhase = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.WP4_BENCH;
describe.skipIf(benchPhase !== 'tune' && benchPhase !== 'final')('WP4 A5/A6 ablation', () => {
  it('evaluates the requested phase with explicit split isolation', () => {
    const dataset = loadDefaultBenchDataset();
    const fmt = (value: number | null) => value === null ? 'N/A' : (100 * value).toFixed(2);
    const row = (label: string, budget: number, m: BenchMetrics) => [
      label, budget, fmt(m.recallAt10), (m.ndcgAt10 ?? 0).toFixed(4), fmt(m.evidenceCoverage),
      fmt(m.groupHitRate), fmt(m.redundantRatio), fmt(m.forbiddenRate), fmt(m.budgetOverflowRate),
      fmt(m.dependencyIntegrityRate), m.latencyP95Ms.toFixed(2),
    ].join(' | ');
    const run = (label: string, nextOptions: NextRecallOptions, budgets: number[]): Record<number, BenchBudgetReport> =>
      runMemoGraphBench({
        ...dataset, label, budgets, splits: benchPhase === 'tune' ? ['dev', 'val'] : ['l1', 'dev', 'val', 'blind-test'],
        useVector: false, bootstrapIterations: 20,
        recallFn: (g, req) => recall(g, { ...req, engine: 'next', nextOptions }, logger),
      }).byBudget;
    const lines = [
      `WP4 ${benchPhase}; vector=false; fixed default damping=${DEFAULT_PPR_DAMPING}, lambda=${DEFAULT_MMR_LAMBDA}`,
      `Splits/probes: ${(['l1', 'dev', 'val', 'blind-test'] as const)
        .filter(split => benchPhase === 'final' || split === 'dev' || split === 'val')
        .map(split => `${split}=${dataset.probes.filter(probe => probe.split === split).length}`).join(', ')}`,
      'Mode | Budget | R@10% | nDCG@10 | EvidCov% | GroupHit% | RedundantRatio% | Forbid% | Overflow% | DepOK% | P95ms',
    ];
    const record = (label: string, result: Record<number, BenchBudgetReport>) => {
      for (const [budget, report] of Object.entries(result)) {
        expect(report.overall.budgetOverflowRate).toBe(0);
        expect(report.overall.dependencyIntegrityRate).toBe(1);
        lines.push(row(label, Number(budget), report.overall));
        if (benchPhase === 'final') {
          for (const [split, metrics] of Object.entries(report.bySplit)) lines.push(row(`${label}/${split}`, Number(budget), metrics));
          if (Number(budget) === 2048) {
            for (const [category, metrics] of Object.entries(report.byCategory)) lines.push(row(`${label}/${category}`, Number(budget), metrics));
          }
        }
      }
    };
    if (benchPhase === 'tune') {
      for (const damping of [0.7, 0.8, 0.85, 0.9]) {
        record(`A5 damping=${damping}`, run(`A5-${damping}`, { pprMode: 'relation', pprDamping: damping, useMmr: false }, [2048]));
      }
      for (const lambda of [0.6, 0.75, 0.9]) {
        record(`A6 lambda=${lambda}`, run(`A6-${lambda}`, { pprMode: 'relation', mmrLambda: lambda }, [512, 1024, 2048]));
      }
    } else {
      // Shared relation/no-MMR 2048 result is evaluated once for both A5 and A6.
      for (const pprMode of ['none', 'legacy', 'relation'] as const) {
        record(`A5 ${pprMode}; A6 off`, run(`A5-${pprMode}`, { pprMode, useMmr: false }, pprMode === 'relation' ? [512, 1024, 2048] : [2048]));
      }
      record('A6 on', run('A6-on', { pprMode: 'relation', useMmr: true }, [512, 1024, 2048]));
    }
    console.log(lines.join('\n'));
  }, 120000);
});

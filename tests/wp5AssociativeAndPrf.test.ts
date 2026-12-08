import { describe, expect, it } from 'vitest';
import {
  clearAssociativeIndexCache,
  computePpmi,
  expandEventsByPmi,
  getOrBuildAssociativeIndex,
  toEntityTermKey,
} from '../src/core/associativeIndex';
import { DevLogger } from '../src/core/devLogger';
import { fuseEventCandidates, getIntentChannelWeights } from '../src/core/rankFusion';
import { DEFAULT_USE_PMI, DEFAULT_USE_PRF, prepareRecallCandidates, recall } from '../src/core/recall';
import { reconstructBoundedEvidence } from '../src/core/reconstruct';
import { getOrBuildRetrievalIndex } from '../src/core/retrievalIndex';
import {
  createEmptyManualOverrides,
  type EntityNode,
  type EventNode,
  type GraphEdge,
  type ProjectedGraph,
} from '../src/types/graph';
import type { NextRecallOptions, RecallIntent, RecallRequest } from '../src/types/recall';
import { loadDefaultBenchDataset, runMemoGraphBench, runScaleBench } from './bench/runner';
import { TASK_CATEGORIES, type BenchBudgetReport, type BenchMetrics } from './bench/types';

const logger = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 10 });

const mkEntity = (id: string, name = id, extra: Partial<EntityNode> = {}): EntityNode => ({
  id,
  name,
  aliases: [],
  kind: 'character',
  summary: '',
  firstFloor: 0,
  lastFloor: 30,
  ...extra,
});

const mkEvent = (id: string, floorId: number, atom: string, extra: Partial<EventNode> = {}): EventNode => ({
  id,
  floorId,
  swipeId: 0,
  modality: 'FACT',
  actorIds: [],
  targetIds: [],
  atom,
  salience: 0.75,
  verbatimQuotes: [],
  ...extra,
});

const mkEdge = (
  id: string,
  kind: GraphEdge['kind'],
  fromId: string,
  toId: string,
  extra: Partial<GraphEdge> = {},
): GraphEdge => ({
  id,
  kind,
  fromId,
  toId,
  label: kind,
  weight: 1,
  sourceFloor: 1,
  validFromFloor: 1,
  sourceSwipeId: 0,
  ...extra,
});

const mkIntent = (primary: RecallIntent['primary'], extra: Partial<RecallIntent> = {}): RecallIntent => ({
  primary,
  kinds: [primary],
  activeEntityIds: [],
  explicitEntityIds: [],
  confidence: 1,
  ...extra,
});

function mkGraph(
  events: EventNode[],
  edges: GraphEdge[],
  entities: EntityNode[],
  chatId = 'wp5-test',
): ProjectedGraph {
  const maxFloor = events.reduce((m, e) => Math.max(m, e.floorId), 0);
  return {
    chatId,
    entities: new Map(entities.map(e => [e.id, e])),
    events: new Map(events.map(e => [e.id, e])),
    edges: new Map(edges.map(e => [e.id, e])),
    spans: new Map(),
    activeFloorSwipes: Array.from({ length: maxFloor + 1 }, (_, f) => ({ floorId: f, swipeId: 0 })),
    floorDeltaStatus: new Map(),
    manualOverrides: createEmptyManualOverrides(),
  };
}

function mkRequest(
  queryText: string,
  maxFloor: number,
  extra: Partial<RecallRequest> = {},
): RecallRequest {
  const truncated = Array.from({ length: maxFloor }, (_, i) => i + 1);
  return {
    engine: 'next',
    queryText,
    recentTexts: [],
    truncationPlan: {
      totalFloors: maxFloor + 2,
      sentFloorIds: [0, maxFloor + 1],
      truncatedFloorIds: truncated,
      bridgeFloorIds: [],
      farTruncatedFloorIds: truncated,
      hiddenFloorIds: [],
      alwaysKeptFloor0: true,
    },
    budget: {
      totalTokens: 8000,
      bridgeRatio: 0.1,
      graphRatio: 0.8,
      quoteRatio: 0.1,
      bridgeMaxFloors: 0,
    },
    ...extra,
  };
}

describe('WP5 AssociativeIndex (PPMI statistical co-occurrence)', () => {
  it('computes exact PPMI formula and clamps negative PMI or invalid counts to 0', () => {
    // N = 20, c(x) = 4, c(y) = 5, c(x,y) = 3 => ln(20 * 3 / (4 * 5)) = ln(3)
    expect(computePpmi(20, 4, 5, 3)).toBeCloseTo(Math.log(3), 12);
    // Independent: N = 20, c(x) = 4, c(y) = 5, c(x,y) = 1 => ln(20 / 20) = 0
    expect(computePpmi(20, 4, 5, 1)).toBe(0);
    // Negative PMI: N = 20, c(x) = 10, c(y) = 10, c(x,y) = 2 => ln(40 / 100) < 0 => clamped to 0
    expect(computePpmi(20, 10, 10, 2)).toBe(0);
    // Zero / invalid counts
    expect(computePpmi(0, 1, 1, 1)).toBe(0);
    expect(computePpmi(10, 0, 2, 1)).toBe(0);
    expect(computePpmi(10, 2, 2, 0)).toBe(0);
    expect(computePpmi(NaN, 2, 2, 1)).toBe(0);
  });

  it('enforces minSupport, filters high-DF protagonist hubs, and caps neighbors per node', () => {
    clearAssociativeIndexCache();
    // 20 effective events:
    // - protagonist `hero` appears in 14/20 events (DF ratio = 0.70 > 0.45 => MUST be filtered)
    // - `smith` + `relic` co-occur in 3 events (DF=4 each, N=20 => PPMI = ln(20*3/16) = ln(3.75))
    // - `smith` + `dock` co-occur in 2 events (passes minSupport=2, fails minSupport=3)
    // - `rare_hub` co-occurs with 10 distinct partners (`p0`..`p9`) 2-3 times each to test maxNeighbors cap
    const entities: EntityNode[] = [
      mkEntity('hero', '主角'),
      mkEntity('smith', '老铁匠'),
      mkEntity('relic', '青铜符印'),
      mkEntity('dock', '北岸渡口'),
      ...Array.from({ length: 10 }, (_, i) => mkEntity(`p${i}`, `搭档${i}`)),
    ];
    const events: EventNode[] = [];
    // Events 1-3: hero + smith + relic
    for (let i = 1; i <= 3; i++) {
      events.push(mkEvent(`ev_sr_${i}`, i, `老铁匠打造青铜符印${i}`, {
        actorIds: ['hero', 'smith'],
        targetIds: ['relic'],
        sceneTag: '铁匠铺',
      }));
    }
    // Event 4: smith + dock (smith DF=4, dock DF=2 after ev 5)
    events.push(mkEvent('ev_sd_1', 4, '老铁匠前往北岸渡口', {
      actorIds: ['hero', 'smith'],
      targetIds: ['dock'],
    }));
    // Event 5: smith + dock + relic? No, keep relic DF=4 via another event without smith
    events.push(mkEvent('ev_sd_2', 5, '北岸渡口交接包裹', {
      actorIds: ['hero', 'smith'],
      targetIds: ['dock'],
    }));
    events.push(mkEvent('ev_r_only', 6, '青铜符印发出微光', {
      actorIds: ['hero'],
      targetIds: ['relic'],
    }));
    // Events 7-20: 14 filler events (8 include hero => hero DF = 14/20 = 0.70 > 0.45)
    // Also link `p0`..`p9` with `relic` or `dock`? Let's link `dock` with 5 partners for neighbor cap test separately.
    for (let i = 7; i <= 20; i++) {
      events.push(mkEvent(`ev_bg_${i}`, i, `日常巡逻记录${i}`, {
        actorIds: i <= 14 ? ['hero'] : [],
        targetIds: [],
      }));
    }

    const g = mkGraph(events, [], entities);
    const edgesBefore = JSON.stringify([...g.edges]);

    // Check exact PPMI & minSupport=3
    const idx3 = getOrBuildAssociativeIndex(g, { minSupport: 3, maxDfRatio: 0.45, maxNeighbors: 8, cueMode: 'none' });
    expect(idx3.totalEvents).toBe(20);
    // Protagonist filtered out
    expect(idx3.filteredHighDfKeys.has(toEntityTermKey('hero'))).toBe(true);
    expect(idx3.getEntityNeighbors('hero')).toEqual([]);
    // smith <-> relic has c=3, df(smith)=5, df(relic)=4, N=20 => ln(20*3/(5*4)) = ln(3)
    const smithNb3 = idx3.getEntityNeighbors('smith');
    expect(smithNb3.some(n => n.id === 'hero')).toBe(false);
    const relicNb = smithNb3.find(n => n.id === 'relic');
    expect(relicNb).toBeDefined();
    expect(relicNb!.coCount).toBe(3);
    expect(relicNb!.ppmi).toBeCloseTo(Math.log((20 * 3) / (5 * 4)), 10);
    // smith <-> dock has c=2 => filtered at minSupport=3, included at minSupport=2
    expect(smithNb3.some(n => n.id === 'dock')).toBe(false);

    const idx2 = getOrBuildAssociativeIndex(g, { minSupport: 2, maxDfRatio: 0.45, maxNeighbors: 8, cueMode: 'none' });
    expect(idx2.getEntityNeighbors('smith').some(n => n.id === 'dock')).toBe(true);

    // At minSupport=5, smith <-> relic (c=3) is filtered out
    const idx5 = getOrBuildAssociativeIndex(g, { minSupport: 5, maxDfRatio: 0.45, maxNeighbors: 8, cueMode: 'none' });
    expect(idx5.getEntityNeighbors('smith')).toEqual([]);

    // Neighbor cap test: build graph where `smith` co-occurs with 10 distinct partners >= 2 times each
    const capEvents: EventNode[] = [];
    let f = 1;
    for (let p = 0; p < 10; p++) {
      const repeats = p < 4 ? 3 : 2;
      for (let r = 0; r < repeats; r++) {
        capEvents.push(mkEvent(`ev_cap_${f}`, f, `事件${f}`, {
          actorIds: ['smith'],
          targetIds: [`p${p}`],
        }));
        f++;
      }
    }
    // Add background events so smith DF (24) / N <= 0.45 => N >= 60
    while (capEvents.length < 70) {
      capEvents.push(mkEvent(`ev_pad_${f}`, f, `背景${f}`));
      f++;
    }
    const gCap = mkGraph(capEvents, [], entities);
    const idxCap = getOrBuildAssociativeIndex(gCap, { minSupport: 2, maxDfRatio: 0.45, maxNeighbors: 4, cueMode: 'none' });
    const capped = idxCap.getEntityNeighbors('smith');
    expect(capped.length).toBe(4);
    for (let i = 1; i < capped.length; i++) {
      expect(capped[i - 1].ppmi).toBeGreaterThanOrEqual(capped[i].ppmi);
    }

    // expandEventsByPmi scores events containing associated `relic` when seeded with `smith`,
    // never includes protagonist drift, and NEVER writes GraphEdge!
    const expanded = expandEventsByPmi(idx3, ['smith'], [], g.events);
    expect(expanded.get('ev_r_only') ?? 0).toBeGreaterThan(0);
    // Protagonist seed produces empty expansion because hero is filtered as high-DF
    expect(expandEventsByPmi(idx3, ['hero'], [], g.events).size).toBe(0);
    // Iron law: GraphEdges strictly untouched
    expect(JSON.stringify([...g.edges])).toBe(edgesBefore);
    expect(g.edges.size).toBe(0);
  });

  it('caches by WeakMap and automatically invalidates on event, swipe, cue, override, or option changes', () => {
    clearAssociativeIndexCache();
    const entities = [mkEntity('a', '甲'), mkEntity('b', '乙')];
    const events = [
      mkEvent('e1', 1, '甲乙同行', { actorIds: ['a'], targetIds: ['b'], sceneTag: '密林' }),
      mkEvent('e2', 2, '甲乙再遇', { actorIds: ['a'], targetIds: ['b'], sceneTag: '密林' }),
      ...Array.from({ length: 8 }, (_, i) => mkEvent(`bg${i}`, i + 3, `背景${i}`)),
    ];
    const g = mkGraph(events, [], entities);

    const first = getOrBuildAssociativeIndex(g, { minSupport: 2 });
    const second = getOrBuildAssociativeIndex(g, { minSupport: 2 });
    expect(second).toBe(first);

    // Different option => different fingerprint & entry
    const withMin3 = getOrBuildAssociativeIndex(g, { minSupport: 3 });
    expect(withMin3).not.toBe(first);
    expect(withMin3.fingerprint).not.toBe(first.fingerprint);

    // Mutate swipe path => cache invalidated
    g.activeFloorSwipes[1] = { floorId: 1, swipeId: 1 };
    const afterSwipe = getOrBuildAssociativeIndex(g, { minSupport: 2 });
    expect(afterSwipe).not.toBe(first);
    expect(afterSwipe.fingerprint).not.toBe(first.fingerprint);

    // Mutate event cue => cache invalidated
    g.events.get('e1')!.retrievalCues = { version: 1, concepts: ['暗道交易'] };
    const afterCue = getOrBuildAssociativeIndex(g, { minSupport: 2 });
    expect(afterCue).not.toBe(afterSwipe);
    expect(afterCue.fingerprint).not.toBe(afterSwipe.fingerprint);

    // Mutate manual override => cache invalidated without overriding manual merges
    g.manualOverrides.mergedEntities['legacy_alias'] = 'a';
    const afterOverride = getOrBuildAssociativeIndex(g, { minSupport: 2 });
    expect(afterOverride).not.toBe(afterCue);
    expect(g.manualOverrides.mergedEntities['legacy_alias']).toBe('a');
  });
});

describe('WP5 Bounded Reconstruction / Local PRF (reconstruct.ts)', () => {
  it('never triggers on low_info intent or suppressFarRecall=true', () => {
    const entities = [mkEntity('hero', '沈砚'), mkEntity('key', '青玉密钥')];
    const events = [
      mkEvent('e1', 1, '沈砚藏起青玉密钥', { actorIds: ['hero'], targetIds: ['key'] }),
      mkEvent('e2', 2, '青玉密钥引发失窃案', { actorIds: ['hero'], targetIds: ['key'] }),
    ];
    const edges = [mkEdge('c1', 'CAUSES', 'e1', 'e2')];
    const g = mkGraph(events, edges, entities);
    const retrievalIndex = getOrBuildRetrievalIndex(g);
    const dummyFusion = fuseEventCandidates({
      intent: mkIntent('fact'),
      events: g.events,
      channels: {
        bm25f: new Map([['e1', 5]]),
        entity: new Map(),
        concept: new Map(),
        openLoop: new Map(),
        vector: new Map(),
        ppr: new Map(),
      },
    });
    const dummyDirect = {
      bm25RawByDoc: new Map([['e1', 5]]),
      entityConfById: new Map(),
      bm25fEvents: new Map([['e1', 5]]),
      entityEvents: new Map(),
      conceptEvents: new Map(),
      openLoopEvents: new Map(),
      vectorEvents: new Map(),
      spanDirectScores: new Map(),
      chapterDirectScores: new Map(),
      hasVectorQuery: false,
      hasMatchingEventEmbeddings: false,
      entityChannelEnabled: true,
      effectiveQueries: ['嗯'],
      dynamicThresholds: { bm25f: 0.8, concept: 0.65, chapter: 1.2 },
    };

    const lowInfoRes = reconstructBoundedEvidence({
      graph: g,
      intent: mkIntent('low_info'),
      retrievalIndex,
      initialFusion: dummyFusion,
      directChannels: dummyDirect,
      queryText: '嗯',
      suppressFarRecall: false,
    });
    expect(lowInfoRes.triggered).toBe(false);
    expect(lowInfoRes.roundsExecuted).toBe(0);
    expect(lowInfoRes.skipReason).toBe('suppressed_or_low_info');
    expect(lowInfoRes.scores.size).toBe(0);

    const suppressedRes = reconstructBoundedEvidence({
      graph: g,
      intent: mkIntent('causal'),
      retrievalIndex,
      initialFusion: dummyFusion,
      directChannels: dummyDirect,
      queryText: '为什么会失窃',
      suppressFarRecall: true,
    });
    expect(suppressedRes.triggered).toBe(false);
    expect(suppressedRes.roundsExecuted).toBe(0);
    expect(suppressedRes.skipReason).toBe('suppressed_or_low_info');
  });

  it('expands bounded depth 2-3 causal paths with provenance, avoids invalidated non-historical edges, and suppresses hubs', () => {
    const entities = [
      mkEntity('protag', '主角'),
      mkEntity('rare', '密探'),
    ];
    // Causal chain: hop3 -> hop2 -> hop1 -> seed
    // Invalid non-historical edge: seed -> invalid_ev (invalidAtFloor: 5)
    // Hub flood: protag participates in 14 events including unrelated_hub_ev
    const events: EventNode[] = [
      mkEvent('seed', 10, '古董阁突发纵火案', { actorIds: ['protag'], salience: 0.9 }),
      mkEvent('hop1', 8, '账簿被悄悄调包', { actorIds: ['rare'], salience: 0.85 }),
      mkEvent('hop2', 6, '密探潜入账房抄录密档', { actorIds: ['rare'], salience: 0.85 }),
      mkEvent('hop3', 4, '幕后主使下达灭口指令', { salience: 0.85 }),
      mkEvent('hop4', 2, '多年前的远古旧怨', { salience: 0.85 }),
      mkEvent('invalid_ev', 3, '已撤销的错误指控', { salience: 0.8 }),
      ...Array.from({ length: 14 }, (_, i) =>
        mkEvent(`hub_bg_${i}`, i + 11, `主角日常琐事${i}`, { actorIds: ['protag'], salience: 0.5 }),
      ),
    ];
    const edges: GraphEdge[] = [
      mkEdge('e_h1', 'CAUSES', 'hop1', 'seed'),
      mkEdge('e_h2', 'CAUSES', 'hop2', 'hop1'),
      mkEdge('e_h3', 'CAUSES', 'hop3', 'hop2'),
      mkEdge('e_h4', 'CAUSES', 'hop4', 'hop3'),
      mkEdge('e_inv', 'CAUSES', 'invalid_ev', 'seed', { invalidAtFloor: 5 }),
    ];
    const g = mkGraph(events, edges, entities);
    const retrievalIndex = getOrBuildRetrievalIndex(g);
    const initialFusion = fuseEventCandidates({
      intent: mkIntent('causal'),
      events: g.events,
      channels: {
        bm25f: new Map([['seed', 6.0]]),
        entity: new Map(),
        concept: new Map(),
        openLoop: new Map(),
        vector: new Map(),
        ppr: new Map(),
      },
    });
    const direct = {
      bm25RawByDoc: new Map([['seed', 6.0]]),
      entityConfById: new Map(),
      bm25fEvents: new Map([['seed', 6.0]]),
      entityEvents: new Map(),
      conceptEvents: new Map(),
      openLoopEvents: new Map(),
      vectorEvents: new Map(),
      spanDirectScores: new Map(),
      chapterDirectScores: new Map(),
      hasVectorQuery: false,
      hasMatchingEventEmbeddings: false,
      entityChannelEnabled: true,
      effectiveQueries: ['古董阁为什么发生纵火案'],
      dynamicThresholds: { bm25f: 0.8, concept: 0.65, chapter: 1.2 },
    };

    // Depth 2: reaches hop1 (depth=1) and hop2 (depth=2), does NOT reach hop3, invalid_ev, or hub_bg_*
    const depth2 = reconstructBoundedEvidence({
      graph: g,
      intent: mkIntent('causal'),
      retrievalIndex,
      initialFusion,
      directChannels: direct,
      queryText: '古董阁为什么发生纵火案',
      maxDepth: 2,
    });
    expect(depth2.triggered).toBe(true);
    expect(depth2.roundsExecuted).toBe(1);
    expect(depth2.rolledBack).toBe(false);
    expect(depth2.scores.has('hop1')).toBe(true);
    expect(depth2.scores.has('hop2')).toBe(true);
    expect(depth2.scores.has('hop3')).toBe(false);
    expect(depth2.scores.has('invalid_ev')).toBe(false);
    expect([...depth2.scores.keys()].some(id => id.startsWith('hub_bg_'))).toBe(false);

    // Check provenance metadata
    const hop2Item = depth2.items.find(it => it.eventId === 'hop2');
    expect(hop2Item).toBeDefined();
    expect(hop2Item!.parentSeedId).toBe('seed');
    expect(hop2Item!.edgeKind).toBe('CAUSES');
    expect(hop2Item!.depth).toBe(2);
    expect(hop2Item!.reason).toContain('CAUSES');

    // Depth 3: reaches hop3 (depth=3), still stops before hop4 (depth=4)
    const depth3 = reconstructBoundedEvidence({
      graph: g,
      intent: mkIntent('causal'),
      retrievalIndex,
      initialFusion,
      directChannels: direct,
      queryText: '古董阁为什么发生纵火案',
      maxDepth: 3,
      minItemScore: 0.15,
    });
    expect(depth3.roundsExecuted).toBe(1);
    expect(depth3.scores.has('hop3')).toBe(true);
    expect(depth3.scores.has('hop4')).toBe(false);
    expect(depth3.items.find(it => it.eventId === 'hop3')?.depth).toBe(3);

    // Invalid maxDepth throws RangeError
    expect(() =>
      reconstructBoundedEvidence({
        graph: g,
        intent: mkIntent('causal'),
        retrievalIndex,
        initialFusion,
        directChannels: direct,
        queryText: '古董阁为什么发生纵火案',
        maxDepth: 4,
      }),
    ).toThrow(RangeError);
  });

  it('automatically rolls back when all expanded items are already in initial top-K or below threshold', () => {
    const entities = [mkEntity('a', '林墨')];
    const events = [
      mkEvent('seed', 1, '林墨开启玄铁宝箱', { actorIds: ['a'], salience: 0.9 }),
      mkEvent('already_top', 2, '宝箱内藏有残缺海图', { actorIds: ['a'], salience: 0.85 }),
    ];
    const edges = [mkEdge('e1', 'CAUSES', 'seed', 'already_top')];
    const g = mkGraph(events, edges, entities);
    const retrievalIndex = getOrBuildRetrievalIndex(g);

    const initialFusion = fuseEventCandidates({
      intent: mkIntent('causal'),
      events: g.events,
      channels: {
        bm25f: new Map([['seed', 5.0]]),
        entity: new Map(),
        concept: new Map(),
        openLoop: new Map(),
        vector: new Map(),
        ppr: new Map([['already_top', 0.45]]),
      },
    });
    const direct = {
      bm25RawByDoc: new Map([['seed', 5.0]]),
      entityConfById: new Map(),
      bm25fEvents: new Map([['seed', 5.0]]),
      entityEvents: new Map(),
      conceptEvents: new Map(),
      openLoopEvents: new Map(),
      vectorEvents: new Map(),
      spanDirectScores: new Map(),
      chapterDirectScores: new Map(),
      hasVectorQuery: false,
      hasMatchingEventEmbeddings: false,
      entityChannelEnabled: true,
      effectiveQueries: ['林墨开启玄铁宝箱'],
      dynamicThresholds: { bm25f: 0.8, concept: 0.65, chapter: 1.2 },
    };

    const rolledAllTop = reconstructBoundedEvidence({
      graph: g,
      intent: mkIntent('causal'),
      retrievalIndex,
      initialFusion,
      directChannels: direct,
      queryText: '林墨开启玄铁宝箱',
    });
    expect(rolledAllTop.triggered).toBe(true);
    expect(rolledAllTop.roundsExecuted).toBe(1);
    expect(rolledAllTop.rolledBack).toBe(true);
    expect(rolledAllTop.rollbackReason).toBe('all_in_initial_top');
    expect(rolledAllTop.items).toEqual([]);
    expect(rolledAllTop.scores.size).toBe(0);

    // Below-significance rollback
    const gWeak = mkGraph(
      [
        mkEvent('seed', 1, '林墨开启玄铁宝箱', { salience: 0.9 }),
        mkEvent('weak_nb', 2, '微弱关联', { salience: 0.3 }),
      ],
      [mkEdge('e_weak', 'SYNONYM', 'seed', 'weak_nb', { weight: 0.1 })],
      entities,
    );
    const weakFusion = fuseEventCandidates({
      intent: mkIntent('fact'),
      events: gWeak.events,
      channels: {
        bm25f: new Map([['seed', 5.0]]),
        entity: new Map(),
        concept: new Map(),
        openLoop: new Map(),
        vector: new Map(),
        ppr: new Map(),
      },
    });
    const rolledWeak = reconstructBoundedEvidence({
      graph: gWeak,
      intent: mkIntent('fact'),
      retrievalIndex: getOrBuildRetrievalIndex(gWeak),
      initialFusion: weakFusion,
      directChannels: direct,
      queryText: '林墨开启玄铁宝箱',
      minItemScore: 0.6,
    });
    expect(rolledWeak.rolledBack).toBe(true);
    expect(rolledWeak.rollbackReason).toBe('below_significance_threshold');
    expect(rolledWeak.scores.size).toBe(0);
  });
});

describe('WP5 rankFusion & recall.ts independent switch integration', () => {
  it('keeps zero overhead and zero weight interference when PMI/PRF are off, and normalizes cleanly when enabled', () => {
    const wCore = getIntentChannelWeights(mkIntent('causal'));
    expect(wCore.pmi).toBe(0);
    expect(wCore.prf).toBe(0);
    expect(Object.values(wCore).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);

    const wWithBoth = getIntentChannelWeights(mkIntent('causal'), ['bm25f', 'ppr', 'pmi', 'prf']);
    expect(wWithBoth.pmi).toBeGreaterThan(0);
    expect(wWithBoth.prf).toBeGreaterThan(0);
    expect(wWithBoth.pmi).toBeLessThan(wWithBoth.bm25f);
    expect(wWithBoth.prf).toBeLessThan(wWithBoth.ppr);
    expect(Object.values(wWithBoth).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);

    const entities = [mkEntity('smith', '老铁匠'), mkEntity('relic', '青铜符印')];
    const events: EventNode[] = [
      mkEvent('e1', 1, '老铁匠打造青铜符印', { actorIds: ['smith'], targetIds: ['relic'] }),
      mkEvent('e2', 2, '老铁匠擦拭青铜符印', { actorIds: ['smith'], targetIds: ['relic'] }),
      mkEvent('e3', 3, '青铜符印被锁入暗盒', { targetIds: ['relic'] }),
      mkEvent('e4', 4, '暗盒的秘密机关被启动', {}),
      ...Array.from({ length: 8 }, (_, i) => mkEvent(`bg${i}`, i + 5, `无关路人记录${i}`)),
    ];
    const edges = [mkEdge('c1', 'CAUSES', 'e3', 'e4')];
    const g = mkGraph(events, edges, entities);
    const edgesBefore = JSON.stringify([...g.edges]);

    const off = prepareRecallCandidates(g, mkRequest('老铁匠在做什么', 12, {
      nextOptions: { usePmi: false, usePrf: false },
    }));
    expect(off.fusionResult!.activeChannels).not.toContain('pmi');
    expect(off.fusionResult!.activeChannels).not.toContain('prf');
    expect(off.prfResult).toBeUndefined();

    const pmiOn = prepareRecallCandidates(g, mkRequest('老铁匠在做什么', 12, {
      nextOptions: { usePmi: true, usePrf: false, pmiMinSupport: 2 },
    }));
    expect(pmiOn.fusionResult!.activeChannels).toContain('pmi');
    expect(pmiOn.fusionResult!.activeChannels).not.toContain('prf');
    expect(JSON.stringify([...g.edges])).toBe(edgesBefore);

    // Low-info query never activates PRF or bypasses empty gating
    const lowInfo = prepareRecallCandidates(g, mkRequest('嗯', 12, {
      nextOptions: { usePmi: true, usePrf: true, pmiMinSupport: 2 },
    }));
    expect(lowInfo.fusionResult!.suppressFarRecall).toBe(true);
    expect(lowInfo.prfResult?.triggered).toBe(false);
    expect(lowInfo.fusionResult!.activeChannels).not.toContain('pmi');
    expect(lowInfo.fusionResult!.activeChannels).not.toContain('prf');

    // Legacy path remains completely unaffected, and A7 stop-loss keeps both experimental defaults off
    const legacySnap = recall(g, mkRequest('老铁匠在做什么', 12, { engine: 'legacy' }), logger);
    expect(legacySnap.activeChannels).toBeUndefined();
    expect(DEFAULT_USE_PMI).toBe(false);
    expect(DEFAULT_USE_PRF).toBe(false);
  });
});

// Explicit phases keep blind-test isolated from tuning and keep daily `npm test` fast (<3s).
// Tuning on dev+val: WP5_BENCH=tune npx vitest run tests/wp5AssociativeAndPrf.test.ts -t 'WP5 A7'
// Final once on L1+L2+blind+L3: WP5_BENCH=final npx vitest run tests/wp5AssociativeAndPrf.test.ts -t 'WP5 A7'
const benchPhase = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.WP5_BENCH;

describe.skipIf(benchPhase !== 'tune' && benchPhase !== 'final')('WP5 A7 independent ablation', () => {
  it('runs A7 tuning (dev+val) or frozen final evaluation (L1+L2+blind-test+L3)', () => {
    const dataset = loadDefaultBenchDataset();
    const fmt = (v: number | null) => (v === null ? 'N/A' : (100 * v).toFixed(2));
    const row = (label: string, budget: number, m: BenchMetrics) => [
      label,
      budget,
      fmt(m.recallAt10),
      (m.ndcgAt10 ?? 0).toFixed(4),
      fmt(m.evidenceCoverage),
      fmt(m.groupHitRate),
      fmt(m.emptyRecallAccuracy),
      fmt(m.forbiddenRate),
      fmt(m.redundantRatio),
      fmt(m.budgetOverflowRate),
      fmt(m.dependencyIntegrityRate),
      m.latencyP95Ms.toFixed(2),
    ].join(' | ');

    const runConfig = (
      label: string,
      nextOptions: NextRecallOptions,
      budgets: number[],
      splits: ('l1' | 'dev' | 'val' | 'blind-test')[],
    ): Record<number, BenchBudgetReport> =>
      runMemoGraphBench({
        ...dataset,
        label,
        budgets,
        splits,
        useVector: false,
        bootstrapIterations: 20,
        recallFn: (g, req) => recall(g, { ...req, engine: 'next', nextOptions }, logger),
      }).byBudget;

    const lines: string[] = [
      `WP5 A7 (${benchPhase}); vector=false`,
      'Mode | Budget | R@10% | nDCG@10 | EvidCov% | GroupHit% | EmptyAcc% | Forbid% | Redund% | Ovfl% | DepOK% | P95ms',
    ];

    if (benchPhase === 'tune') {
      const tuneSplits: ('dev' | 'val')[] = ['dev', 'val'];
      const base = runConfig('off/off (WP4 baseline)', { usePmi: false, usePrf: false }, [2048], tuneSplits);
      lines.push(row('off/off (WP4 baseline)', 2048, base[2048].overall));

      for (const minSupport of [2, 3, 5]) {
        const res = runConfig(`pmi-only (minSup=${minSupport})`, {
          usePmi: true,
          usePrf: false,
          pmiMinSupport: minSupport,
        }, [2048], tuneSplits);
        expect(res[2048].overall.budgetOverflowRate).toBe(0);
        lines.push(row(`pmi-only (minSup=${minSupport})`, 2048, res[2048].overall));
      }

      for (const maxDepth of [2, 3]) {
        const res = runConfig(`prf-only (depth=${maxDepth})`, {
          usePmi: false,
          usePrf: true,
          prfMaxDepth: maxDepth,
        }, [2048], tuneSplits);
        expect(res[2048].overall.budgetOverflowRate).toBe(0);
        lines.push(row(`prf-only (depth=${maxDepth})`, 2048, res[2048].overall));
      }

      const both2 = runConfig('pmi+prf (minSup=2,depth=2)', {
        usePmi: true,
        usePrf: true,
        pmiMinSupport: 2,
        prfMaxDepth: 2,
      }, [2048], tuneSplits);
      expect(both2[2048].overall.budgetOverflowRate).toBe(0);
      lines.push(row('pmi+prf (minSup=2,depth=2)', 2048, both2[2048].overall));

      const both3 = runConfig('pmi+prf (minSup=3,depth=2)', {
        usePmi: true,
        usePrf: true,
        pmiMinSupport: 3,
        prfMaxDepth: 2,
      }, [2048], tuneSplits);
      expect(both3[2048].overall.budgetOverflowRate).toBe(0);
      lines.push(row('pmi+prf (minSup=3,depth=2)', 2048, both3[2048].overall));

      // Per-category diff at 2048 on dev+val for base vs pmi(2) vs prf(2) vs pmi(2)+prf(2)
      const pmi2 = runConfig('pmi-2-cat', { usePmi: true, usePrf: false, pmiMinSupport: 2 }, [2048], tuneSplits);
      const prf2 = runConfig('prf-2-cat', { usePmi: false, usePrf: true, prfMaxDepth: 2 }, [2048], tuneSplits);
      lines.push('');
      lines.push('Category (dev+val @ 2048) | base EvidCov% | pmi(2) EvidCov% | prf(2) EvidCov% | pmi(2)+prf(2) EvidCov%');
      for (const cat of TASK_CATEGORIES) {
        const b = base[2048].byCategory[cat];
        if (!b || b.count === 0) continue;
        lines.push([
          cat,
          fmt(b.evidenceCoverage),
          fmt(pmi2[2048].byCategory[cat]?.evidenceCoverage ?? null),
          fmt(prf2[2048].byCategory[cat]?.evidenceCoverage ?? null),
          fmt(both2[2048].byCategory[cat]?.evidenceCoverage ?? null),
        ].join(' | '));
      }
    } else {
      // Frozen parameters chosen strictly from dev+val tuning
      const frozenPmiMinSupport = Number(
        (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.WP5_MIN_SUPPORT ?? 2,
      );
      const frozenPrfDepth = Number(
        (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.WP5_PRF_DEPTH ?? 2,
      );
      const fullSplits: ('l1' | 'dev' | 'val' | 'blind-test')[] = ['l1', 'dev', 'val', 'blind-test'];
      const combos: Array<{ name: string; opts: NextRecallOptions }> = [
        { name: 'off/off', opts: { usePmi: false, usePrf: false } },
        { name: 'pmi-only', opts: { usePmi: true, usePrf: false, pmiMinSupport: frozenPmiMinSupport } },
        { name: 'prf-only', opts: { usePmi: false, usePrf: true, prfMaxDepth: frozenPrfDepth } },
        { name: 'pmi+prf', opts: { usePmi: true, usePrf: true, pmiMinSupport: frozenPmiMinSupport, prfMaxDepth: frozenPrfDepth } },
      ];

      lines.push(`Frozen params from dev+val: pmiMinSupport=${frozenPmiMinSupport}, prfMaxDepth=${frozenPrfDepth}`);
      const results = new Map<string, Record<number, BenchBudgetReport>>();
      for (const combo of combos) {
        const res = runConfig(combo.name, combo.opts, [1024, 2048], fullSplits);
        for (const budget of [1024, 2048]) {
          expect(res[budget].overall.budgetOverflowRate).toBe(0);
          expect(res[budget].overall.dependencyIntegrityRate).toBe(1);
          lines.push(row(combo.name, budget, res[budget].overall));
          for (const split of fullSplits) {
            const sm = res[budget].bySplit[split];
            if (sm) lines.push(row(`${combo.name}/${split}`, budget, sm));
          }
        }
        results.set(combo.name, res);
      }

      for (const budget of [1024, 2048] as const) {
        lines.push('');
        lines.push(`Category (Full L1+L2 @ ${budget}) | off/off EvidCov% | pmi-only EvidCov% | prf-only EvidCov% | pmi+prf EvidCov%`);
        const baseB = results.get('off/off')![budget];
        for (const cat of TASK_CATEGORIES) {
          const b = baseB.byCategory[cat];
          if (!b || b.count === 0) continue;
          lines.push([
            cat,
            fmt(b.evidenceCoverage),
            fmt(results.get('pmi-only')![budget].byCategory[cat]?.evidenceCoverage ?? null),
            fmt(results.get('prf-only')![budget].byCategory[cat]?.evidenceCoverage ?? null),
            fmt(results.get('pmi+prf')![budget].byCategory[cat]?.evidenceCoverage ?? null),
          ].join(' | '));
        }
      }

      lines.push('');
      lines.push('L3 1000-floor Scale Latency (Budget=2048): Mode | Cold(ms) | WarmP50(ms) | WarmP95(ms) | WarmMean(ms) | Overflow');
      for (const combo of combos) {
        clearAssociativeIndexCache();
        const scale = runScaleBench(
          [1000],
          (g, req) => recall(g, { ...req, engine: 'next', nextOptions: combo.opts }, logger),
          2048,
          combo.name,
        );
        const pt = scale.points[0];
        expect(pt.budgetOverflowCount).toBe(0);
        lines.push([
          combo.name,
          pt.coldRecallMs.toFixed(2),
          pt.warmP50Ms.toFixed(2),
          pt.warmP95Ms.toFixed(2),
          pt.warmMeanMs.toFixed(2),
          pt.budgetOverflowCount,
        ].join(' | '));
      }
    }

    console.log(lines.join('\n'));
  }, 120000);
});

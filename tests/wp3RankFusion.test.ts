import { describe, expect, it } from 'vitest';
import { DevLogger } from '../src/core/devLogger';
import { projectGraph } from '../src/core/ledger';
import {
  allocateGatedSeeds,
  DEFAULT_RRF_K,
  expandEntityChannel,
  fuseEventCandidates,
  getIntentChannelWeights,
} from '../src/core/rankFusion';
import { prepareRecallCandidates, recall, selectRerankCandidates } from '../src/core/recall';
import type {
  ChapterSummaryNode,
  EntityNode,
  EventNode,
  EvidenceSpan,
  FloorDelta,
  GraphEdge,
  ProjectedGraph,
} from '../src/types/graph';
import type { RecallIntent, RecallRequest, TruncationPlan } from '../src/types/recall';
import { createDefaultSettings } from '../src/types/settings';
import { loadDefaultBenchDataset, runMemoGraphBench } from './bench/runner';

const SILENT_LOGGER = new DevLogger({
  debugLogging: false,
  mirrorToConsole: false,
  maxLogEntries: 10,
});

const DEFAULT_BUDGET = {
  ...createDefaultSettings().budget,
  totalTokens: 2048,
};

function mkEntity(id: string, name: string, firstFloor = 0, aliases: string[] = []): EntityNode {
  return {
    id,
    name,
    kind: 'character',
    aliases,
    summary: `${name}的档案`,
    firstFloor,
    lastFloor: firstFloor,
  };
}

function mkEvent(id: string, floorId: number, atom: string, partial: Partial<EventNode> = {}): EventNode {
  return {
    id,
    floorId,
    swipeId: 0,
    modality: 'FACT',
    actorIds: [],
    targetIds: [],
    atom,
    verbatimQuotes: [],
    salience: 0.8,
    ...partial,
  };
}

function mkDelta(chatId: string, floorId: number, partial: Partial<FloorDelta> = {}): FloorDelta {
  return {
    key: `${chatId}::${floorId}::0`,
    chatId,
    floorId,
    swipeId: 0,
    inputHash: `in_${floorId}`,
    proseHash: `pr_${floorId}`,
    mvuHash: '',
    extractedAt: 1000 + floorId,
    status: 'ok',
    upsertEntities: [],
    upsertEvents: [],
    upsertEdges: [],
    invalidateEdgeIds: [],
    resolveLoopIds: [],
    evidenceSpans: [],
    ...partial,
  };
}

function makeIntent(primary: RecallIntent['primary'], overrides: Partial<RecallIntent> = {}): RecallIntent {
  return {
    kinds: [primary],
    primary,
    activeEntityIds: [],
    explicitEntityIds: [],
    confidence: 0.85,
    ...overrides,
  };
}

function buildScenarioGraph(): {
  graph: ProjectedGraph;
  chapters: ChapterSummaryNode[];
  plan: TruncationPlan;
} {
  const chatId = 'wp3-unit-chat';
  const deltas: FloorDelta[] = [
    mkDelta(chatId, 0, {
      upsertEntities: [
        mkEntity('e_shen', '沈砚', 0),
        mkEntity('e_lin', '林墨', 0),
        mkEntity('e_jade', '青玉佩', 0, ['玉佩']),
        mkEntity('e_island', '孤岛密室', 0),
      ],
    }),
    mkDelta(chatId, 1, {
      upsertEvents: [
        mkEvent('ev_jade_hide', 1, '沈砚将青玉佩藏进书房暗格以避开搜查', {
          actorIds: ['e_shen'],
          targetIds: ['e_jade'],
          verbatimQuotes: ['这块青玉佩暂且锁进书房暗格'],
          salience: 0.9,
        }),
      ],
      upsertEdges: [
        {
          id: 'ed_conceal',
          kind: 'CONCEALS',
          fromId: 'e_shen',
          toId: 'ev_jade_hide',
          label: '沈砚对林墨隐瞒青玉佩下落',
          validFromFloor: 1,
          sourceFloor: 1,
          sourceSwipeId: 0,
          weight: 1,
        } satisfies GraphEdge,
      ],
    }),
    mkDelta(chatId, 2, {
      upsertEvents: [
        mkEvent('ev_loop_bell', 2, '林墨与沈砚约定听到子夜铜铃三响便在旧码头汇合', {
          actorIds: ['e_lin', 'e_shen'],
          salience: 0.88,
          openLoop: {
            id: 'lp_bell',
            description: '旧码头子夜汇合之约',
            triggerCondition: '子夜铜铃三响',
            status: 'open',
          },
        }),
      ],
      evidenceSpans: [
        {
          id: 'sp_bell',
          floorId: 2,
          swipeId: 0,
          role: 'assistant',
          speaker: '林墨',
          text: '待到子夜铜铃三响，我必携密匣赴旧码头之约。',
          entityIds: ['e_lin'],
          eventIds: ['ev_loop_bell'],
        } satisfies EvidenceSpan,
      ],
    }),
    // Disconnected island event: no participating characters shared with active anchors and zero edges
    mkDelta(chatId, 3, {
      upsertEvents: [
        mkEvent('ev_disconnected', 3, '孤岛密室中保存着紫金星图残卷与古老机关密码', {
          actorIds: ['e_island'],
          salience: 0.85,
        }),
      ],
    }),
    // Routine filler floors 4..7
    ...Array.from({ length: 4 }, (_, idx) =>
      mkDelta(chatId, 4 + idx, {
        upsertEvents: [
          mkEvent(`ev_filler_${idx}`, 4 + idx, `沈砚在长廊巡视记录日常杂务第${idx + 1}次`, {
            actorIds: ['e_shen'],
            salience: 0.3,
          }),
        ],
      }),
    ),
    // Bridge floor 8
    mkDelta(chatId, 8, {
      upsertEvents: [
        mkEvent('ev_bridge', 8, '林墨推开客栈雕花木门走进大堂坐下', {
          actorIds: ['e_lin'],
          salience: 0.75,
        }),
      ],
    }),
    // Sent floor 9
    mkDelta(chatId, 9, {
      upsertEvents: [
        mkEvent('ev_sent', 9, '林墨端起热茶望向窗外', {
          actorIds: ['e_lin'],
          salience: 0.6,
        }),
      ],
    }),
  ];

  const graph = projectGraph(
    chatId,
    deltas.map(d => ({ floorId: d.floorId, swipeId: 0 })),
    deltas,
  );

  const chapters: ChapterSummaryNode[] = [
    {
      id: 'ch_weak',
      chatId,
      floorStart: 4,
      floorEnd: 7,
      swipeSignature: 'sig_weak',
      sourceDeltaHash: 'hash_weak',
      title: '城郊巡逻记录',
      summary: '沈砚连续几日在长廊巡视并整理杂务账簿。',
      keyEntityIds: ['e_shen'],
      milestoneEventIds: ['ev_filler_0'],
      netStateChanges: [],
      createdAt: 2000,
      status: 'ok',
    },
  ];

  const plan: TruncationPlan = {
    totalFloors: 10,
    sentFloorIds: [0, 9],
    truncatedFloorIds: [1, 2, 3, 4, 5, 6, 7, 8],
    bridgeFloorIds: [8],
    farTruncatedFloorIds: [1, 2, 3, 4, 5, 6, 7],
    hiddenFloorIds: [],
    alwaysKeptFloor0: true,
  };

  return { graph, chapters, plan };
}

describe('WP3 exact RRF formula, normalization & intent-differentiated weights', () => {
  it('computes exact 1-indexed RRF normalized strictly over activeChannels without vector penalty', () => {
    const events = new Map<string, EventNode>([
      ['e1', mkEvent('e1', 1, '事件一')],
      ['e2', mkEvent('e2', 2, '事件二')],
      ['e3', mkEvent('e3', 3, '事件三')],
    ]);
    const intent = makeIntent('fact', { explicitEntityIds: ['ent_a'] });
    const k = 30;

    // Only bm25f and ppr are active; vector has no query (skipped) and must NOT penalize active channels
    const resUniform = fuseEventCandidates({
      intent,
      events,
      channels: {
        bm25f: new Map([['e1', 5.0], ['e2', 3.0]]),
        entity: new Map(),
        concept: new Map(),
        openLoop: new Map(),
        vector: new Map(),
        ppr: new Map([['e2', 0.4], ['e3', 0.2]]),
      },
      channelAvailability: { hasVectorQuery: false },
      fusionMode: 'uniform_rrf',
      rrfK: k,
    });

    expect(resUniform.activeChannels).toEqual(['bm25f', 'ppr']);
    expect(resUniform.skippedChannels).toContainEqual({ channel: 'vector', reason: 'no_vector_query' });
    expect(resUniform.channelWeights.bm25f).toBeCloseTo(0.5, 10);
    expect(resUniform.channelWeights.ppr).toBeCloseTo(0.5, 10);
    expect(resUniform.channelWeights.vector).toBe(0);

    // e2 is rank 2 in bm25f AND rank 1 in ppr => 0.5/(30+2) + 0.5/(30+1)
    const expectedE2 = 0.5 / (k + 2) + 0.5 / (k + 1);
    // e1 is rank 1 in bm25f ONLY (missing in ppr => contributes 0) => 0.5/(30+1)
    const expectedE1 = 0.5 / (k + 1);
    // e3 is rank 2 in ppr ONLY => 0.5/(30+2)
    const expectedE3 = 0.5 / (k + 2);

    expect(resUniform.candidateMap.get('e2')!.fusionScore).toBeCloseTo(expectedE2, 10);
    expect(resUniform.candidateMap.get('e2')!.channelRanks).toEqual({ bm25f: 2, ppr: 1 });
    expect(resUniform.candidateMap.get('e1')!.fusionScore).toBeCloseTo(expectedE1, 10);
    expect(resUniform.candidateMap.get('e1')!.channelRanks).toEqual({ bm25f: 1 });
    expect(resUniform.candidateMap.get('e3')!.fusionScore).toBeCloseTo(expectedE3, 10);
    expect(resUniform.candidateMap.get('e3')!.channelRanks).toEqual({ ppr: 2 });
    expect(resUniform.candidates.map(c => c.eventId)).toEqual(['e2', 'e1', 'e3']);

    // Intent-weighted RRF normalizes strictly over activeChannels (sum = 1)
    const resIntent = fuseEventCandidates({
      intent,
      events,
      channels: {
        bm25f: new Map([['e1', 5.0], ['e2', 3.0]]),
        entity: new Map(),
        concept: new Map(),
        openLoop: new Map(),
        vector: new Map(),
        ppr: new Map([['e2', 0.4], ['e3', 0.2]]),
      },
      channelAvailability: { hasVectorQuery: false },
      fusionMode: 'intent_rrf',
      rrfK: k,
    });
    const wSum = resIntent.activeChannels.reduce((s, ch) => s + resIntent.channelWeights[ch], 0);
    expect(wSum).toBeCloseTo(1, 10);
    expect(resIntent.channelWeights.bm25f).toBeGreaterThan(resIntent.channelWeights.ppr);
    expect(resIntent.candidateMap.get('e1')!.fusionScore).toBeCloseTo(
      resIntent.channelWeights.bm25f / (k + 1),
      10,
    );
  });

  it('produces differentiated weights for prospective, causal/epistemic, fact, and unknown intents', () => {
    const wFact = getIntentChannelWeights(makeIntent('fact'));
    const wCausal = getIntentChannelWeights(makeIntent('causal'));
    const wEpistemic = getIntentChannelWeights(makeIntent('epistemic'));
    const wProspective = getIntentChannelWeights(makeIntent('prospective'));
    const wUnknown = getIntentChannelWeights(makeIntent('unknown'));

    for (const w of [wFact, wCausal, wEpistemic, wProspective, wUnknown]) {
      const sum = Object.values(w).reduce((a, b) => a + b, 0);
      expect(sum).toBeCloseTo(1, 10);
    }

    expect(wProspective.openLoop).toBeGreaterThan(wFact.openLoop * 4);
    expect(wCausal.ppr).toBeGreaterThan(wFact.ppr);
    expect(wEpistemic.ppr).toBeGreaterThan(wFact.ppr);
    expect(wFact.bm25f).toBeGreaterThan(wProspective.bm25f);
    expect(wUnknown.concept).toBeGreaterThan(wFact.concept);
  });
});

describe('WP3 weak-channel gating (V3②), hub-bounded entity expansion & chapter gating', () => {
  it('prevents a single weak chapter (0.01) from hijacking 1.0 seed mass in allocateGatedSeeds', () => {
    const result = allocateGatedSeeds([
      // 1 weak chapter with score 0.01 (legacy gave it full 1.0 mass!)
      { nodeId: 'ch_weak', nodeType: 'chapter', rawLexicalScore: 0.01, lexicalScore: 1.0, vectorScore: 0, hasVector: false },
      // 2 strong events with clear separation
      { nodeId: 'ev_top', nodeType: 'event', rawLexicalScore: 10.0, lexicalScore: 1.0, vectorScore: 0, hasVector: false },
      { nodeId: 'ev_sub', nodeType: 'event', rawLexicalScore: 2.5, lexicalScore: 0.25, vectorScore: 0, hasVector: false },
    ]);

    expect(result.seeds.get('ch_weak') ?? 0).toBe(0);
    expect(result.groupMasses.chapter).toBe(0);
    expect(result.gatedTypes).toContainEqual({ type: 'chapter', reason: 'below_significance' });
    expect(result.groupMasses.event).toBeCloseTo(1.0, 6);
    // Preserves intra-group discrimination: 10.0 gets 4x the mass of 2.5
    expect(result.seeds.get('ev_top')!).toBeCloseTo(0.8, 6);
    expect(result.seeds.get('ev_sub')!).toBeCloseTo(0.2, 6);

    // Even when a chapter barely passes threshold (e.g. 1.4 vs ref 3.5), mass stays scaled down << 1.0
    const borderline = allocateGatedSeeds([
      { nodeId: 'ch_border', nodeType: 'chapter', rawLexicalScore: 1.4, lexicalScore: 1.0, vectorScore: 0, hasVector: false },
      { nodeId: 'ev_top', nodeType: 'event', rawLexicalScore: 10.0, lexicalScore: 1.0, vectorScore: 0, hasVector: false },
    ]);
    expect(borderline.groupMasses.chapter).toBeGreaterThan(0);
    expect(borderline.groupMasses.chapter).toBeLessThan(0.25);
    expect(borderline.groupMasses.event).toBeCloseTo(1.0, 6);
  });

  it('skips channels below minimum significance and bounds high-frequency protagonist expansion', () => {
    const events = new Map<string, EventNode>();
    for (let i = 0; i < 30; i++) {
      events.set(`ev_hub_${i}`, mkEvent(`ev_hub_${i}`, i + 1, `主角日常事件${i}`, {
        actorIds: ['e_protag'],
        salience: 0.4 + (i % 5) * 0.05,
      }));
    }
    events.set('ev_joint', mkEvent('ev_joint', 5, '主角与稀有NPC密谈', {
      actorIds: ['e_protag', 'e_rare'],
      salience: 0.9,
    }));

    const expanded = expandEntityChannel(
      new Map([['e_protag', 1.0], ['e_rare', 1.0]]),
      events,
      { perEntityLimit: 8 },
    );

    // Bounded expansion: never floods all 31 events
    expect(expanded.size).toBeLessThanOrEqual(9);
    // Joint rare+protag event ranks #1 above single-protagonist routine events
    const ranked = [...expanded.entries()].sort((a, b) => b[1] - a[1]);
    expect(ranked[0][0]).toBe('ev_joint');

    // Weak channel gating in fuseEventCandidates
    const fused = fuseEventCandidates({
      intent: makeIntent('fact', { explicitEntityIds: ['e_rare'] }),
      events,
      channels: {
        bm25f: new Map([['ev_joint', 0.2]]), // below significance 0.8
        entity: expanded,
        concept: new Map([['ev_hub_0', 0.1]]), // below significance 0.65
        openLoop: new Map(),
        vector: new Map(),
        ppr: new Map(),
      },
      channelAvailability: { hasVectorQuery: false },
    });
    expect(fused.activeChannels).toEqual(['entity']);
    expect(fused.skippedChannels).toContainEqual({ channel: 'bm25f', reason: 'below_significance' });
    expect(fused.skippedChannels).toContainEqual({ channel: 'concept', reason: 'below_significance' });
    expect(fused.channelWeights.bm25f).toBe(0);
    expect(fused.channelWeights.entity).toBeCloseTo(1.0, 10);
  });
});

describe('WP3 strong direct hit survival (V5①), empty gating, Decision/Rerank & diagnostics', () => {
  it('guarantees strong direct hits survive even when PPR is 0 or graph is disconnected', () => {
    const events = new Map<string, EventNode>([
      ['ev_direct', mkEvent('ev_direct', 1, '孤岛密室紫金星图残卷')],
      ...Array.from({ length: 12 }, (_, i) => [
        `ev_ppr_${i}`,
        mkEvent(`ev_ppr_${i}`, i + 2, `无关扩散事件${i}`),
      ] as [string, EventNode]),
    ]);

    // Disconnected: ev_direct has ZERO PPR while 12 other events have positive PPR
    const ppr = new Map<string, number>();
    for (let i = 0; i < 12; i++) ppr.set(`ev_ppr_${i}`, 0.2 / (i + 1));

    const fused = fuseEventCandidates({
      intent: makeIntent('fact'),
      events,
      channels: {
        bm25f: new Map([['ev_direct', 6.5]]),
        entity: new Map(),
        concept: new Map(),
        openLoop: new Map(),
        vector: new Map(),
        ppr,
      },
      channelAvailability: { hasVectorQuery: false },
      eventPoolSize: 8,
    });

    const directCand = fused.candidateMap.get('ev_direct');
    expect(directCand).toBeDefined();
    expect(directCand!.isStrongDirectHit).toBe(true);
    expect(directCand!.fusionScore).toBeGreaterThan(0);
    expect(directCand!.channelRanks.bm25f).toBe(1);
    expect(directCand!.channelRanks.ppr).toBeUndefined();
    expect(directCand!.fusionReasons).toEqual(expect.arrayContaining(['bm25f#1', 'strong_direct:bm25f']));
    expect(fused.candidates[0].eventId).toBe('ev_direct');

    // End-to-end recall on disconnected island event while anchors sit on another component
    const { graph, chapters, plan } = buildScenarioGraph();
    const snap = recall(
      graph,
      {
        engine: 'next',
        chapters,
        queryText: '紫金星图残卷与古老机关密码在哪里？',
        recentTexts: [],
        truncationPlan: plan,
        activeEntityAnchors: [{ entityId: 'e_shen', weight: 1 }],
        budget: DEFAULT_BUDGET,
      },
      SILENT_LOGGER,
    );
    expect(snap.activatedEventIds).toContain('ev_disconnected');
    const diagSeed = snap.seedScores.find(s => s.nodeId === 'ev_disconnected');
    expect(diagSeed?.fusionScore).toBeGreaterThan(0);
    expect(diagSeed?.channelRanks?.bm25f).toBe(1);
    expect(diagSeed?.fusionReasons?.some(r => r.startsWith('bm25f#'))).toBe(true);
    // Weak irrelevant chapter does not hijack @ARCS
    expect(snap.activatedChapterIds).not.toContain('ch_weak');
  });

  it('suppresses far noise on low_info and unknown queries while preserving @BRIDGE and short continue', () => {
    const { graph, chapters, plan } = buildScenarioGraph();

    // 1. low_info chitchat suppresses far recall but preserves @BRIDGE intact
    const lowInfoSnap = recall(
      graph,
      {
        engine: 'next',
        chapters,
        queryText: '今天天气真不错',
        recentTexts: ['沈砚将青玉佩收好'],
        truncationPlan: plan,
        activeEntityAnchors: [{ entityId: 'e_shen', weight: 1 }],
        budget: DEFAULT_BUDGET,
      },
      SILENT_LOGGER,
    );
    expect(lowInfoSnap.intent?.primary).toBe('low_info');
    expect(lowInfoSnap.bridgeEventIds).toContain('ev_bridge');
    const lowInfoFar = lowInfoSnap.activatedEventIds.filter(id => !lowInfoSnap.bridgeEventIds.includes(id));
    expect(lowInfoFar).toEqual([]);
    expect(lowInfoSnap.activatedChapterIds).toEqual([]);
    expect(lowInfoSnap.decisionSkippedFar).toBe(false);
    // selectRerankCandidates also respects empty gating
    expect(
      selectRerankCandidates(graph, {
        engine: 'next',
        chapters,
        queryText: '今天天气真不错',
        recentTexts: [],
        truncationPlan: plan,
        activeEntityAnchors: [{ entityId: 'e_shen', weight: 1 }],
        budget: DEFAULT_BUDGET,
      }),
    ).toEqual([]);

    // 2. Out-of-story unknown query with zero significant direct hits suppresses far recall
    const unknownSnap = recall(
      graph,
      {
        engine: 'next',
        chapters,
        queryText: '火星殖民地的量子反应堆是谁启动的？',
        recentTexts: ['林墨端起热茶望向窗外'],
        truncationPlan: plan,
        activeEntityAnchors: [{ entityId: 'e_lin', weight: 1 }],
        budget: DEFAULT_BUDGET,
      },
      SILENT_LOGGER,
    );
    expect(unknownSnap.bridgeEventIds).toContain('ev_bridge');
    const unknownFar = unknownSnap.activatedEventIds.filter(id => !unknownSnap.bridgeEventIds.includes(id));
    expect(unknownFar).toEqual([]);

    // 3. Explicit short continue is NOT suppressed and recalls far continuity context
    const continueSnap = recall(
      graph,
      {
        engine: 'next',
        chapters,
        queryText: '继续',
        recentTexts: ['子夜铜铃三响，林墨准备赴旧码头之约'],
        truncationPlan: plan,
        activeEntityAnchors: [{ entityId: 'e_lin', weight: 1 }],
        budget: DEFAULT_BUDGET,
      },
      SILENT_LOGGER,
    );
    expect(continueSnap.intent?.primary).toBe('continue');
    expect(continueSnap.bridgeEventIds).toContain('ev_bridge');
    expect(continueSnap.activatedEventIds).toContain('ev_loop_bell');
  });

  it('preserves Decision, Rerank, protected items, snapshot diagnostics, and legacy path isolation', () => {
    const { graph, chapters, plan } = buildScenarioGraph();

    // Decision explicit selection overrides local low_info suppression
    const decisionSnap = recall(
      graph,
      {
        engine: 'next',
        chapters,
        queryText: '今天天气真不错',
        recentTexts: [],
        truncationPlan: plan,
        decisionResult: {
          skipFarRecall: false,
          selectedEventIds: ['ev_jade_hide'],
          selectedChapterIds: ['ch_weak'],
          triggeredLoopIds: ['ev_loop_bell'],
          rationale: '显式选择关键远期事件与伏笔',
          latencyMs: 12,
        },
        budget: DEFAULT_BUDGET,
      },
      SILENT_LOGGER,
    );
    expect(decisionSnap.usedDecision).toBe(true);
    expect(decisionSnap.decisionSkippedFar).toBe(false);
    expect(decisionSnap.activatedEventIds).toEqual(expect.arrayContaining(['ev_jade_hide', 'ev_loop_bell', 'ev_bridge']));
    expect(decisionSnap.activatedChapterIds).toContain('ch_weak');

    // Rerank + protected open loop bypasses threshold
    const reqForRerank: RecallRequest = {
      engine: 'next',
      chapters,
      queryText: '青玉佩藏在哪里？',
      recentTexts: [],
      truncationPlan: plan,
      activeEntityAnchors: [{ entityId: 'e_shen', weight: 1 }],
      budget: DEFAULT_BUDGET,
    };
    const prepared = prepareRecallCandidates(graph, reqForRerank);
    const rerankInputs = selectRerankCandidates(graph, reqForRerank, prepared);
    expect(rerankInputs.map(c => c.id)).toContain('ev_jade_hide');

    const rerankedSnap = recall(
      graph,
      {
        ...reqForRerank,
        rerankScores: new Map([
          ['ev_jade_hide', 0.95],
          ['ev_loop_bell', 0.01], // below threshold 0.5, but protected open loop for active entity e_shen
          ['ev_filler_0', 0.02], // below threshold and NOT protected
        ]),
        rerankThreshold: 0.5,
      },
      SILENT_LOGGER,
      prepared,
    );
    expect(rerankedSnap.usedRerank).toBe(true);
    expect(rerankedSnap.activatedEventIds).toContain('ev_jade_hide');
    expect(rerankedSnap.activatedEventIds).toContain('ev_loop_bell');
    expect(rerankedSnap.activatedEventIds).not.toContain('ev_filler_0');

    // Diagnostics completeness & 60-item cap
    expect(rerankedSnap.intent).toBeDefined();
    expect(rerankedSnap.activeChannels).toBeDefined();
    expect(rerankedSnap.activeChannels!.length).toBeGreaterThan(0);
    expect(rerankedSnap.skippedChannels).toContainEqual({ channel: 'vector', reason: 'no_vector_query' });
    expect(rerankedSnap.seedScores.length).toBeLessThanOrEqual(60);

    // Legacy path remains strictly unchanged (no WP3 diagnostic fields)
    const legacySnap = recall(
      graph,
      {
        queryText: '青玉佩藏在哪里？',
        recentTexts: [],
        truncationPlan: plan,
        activeEntityAnchors: [{ entityId: 'e_shen', weight: 1 }],
        budget: DEFAULT_BUDGET,
      },
      SILENT_LOGGER,
    );
    expect(legacySnap.intent).toBeUndefined();
    expect(legacySnap.activeChannels).toBeUndefined();
    expect(legacySnap.skippedChannels).toBeUndefined();
    expect(legacySnap.seedScores.every(s => s.fusionScore === undefined && s.channelRanks === undefined)).toBe(true);
  });
});

describe('WP3 A4 Ablation: dev+val rrfK grid & final L1+L2 evaluation', () => {
  it('validates rrfK selection on dev+val and runs final L1+L2 comparison (no-vector & offline-vector)', () => {
    expect(DEFAULT_RRF_K).toBe(10);
    const dataset = loadDefaultBenchDataset();
    const budget = 2048;
    const fmt = (v: number | null | undefined) => (v == null ? 'N/A' : `${(v * 100).toFixed(1)}%`);

    // 1. dev+val grid for k in {10, 30, 60} (no blind-test)
    const gridConfigs = [
      { label: 'legacy_linear', nextOptions: { fusionMode: 'legacy_linear' as const } },
      { label: 'uniform_k10', nextOptions: { fusionMode: 'uniform_rrf' as const, rrfK: 10 } },
      { label: 'uniform_k30', nextOptions: { fusionMode: 'uniform_rrf' as const, rrfK: 30 } },
      { label: 'uniform_k60', nextOptions: { fusionMode: 'uniform_rrf' as const, rrfK: 60 } },
      { label: 'intent_k10', nextOptions: { fusionMode: 'intent_rrf' as const, rrfK: 10 } },
      { label: 'intent_k30', nextOptions: { fusionMode: 'intent_rrf' as const, rrfK: 30 } },
      { label: 'intent_k60', nextOptions: { fusionMode: 'intent_rrf' as const, rrfK: 60 } },
    ];

    const gridLines: string[] = [
      '',
      '=== WP3 A4 Grid Search on dev+val (Budget=2048, no vector) ===',
      '| Mode | R@10 | nDCG@10 | EvidCov | GroupHit | EmptyAcc | Forbid | Fail |',
      '|---|---:|---:|---:|---:|---:|---:|---:|',
    ];
    for (const cfg of gridConfigs) {
      const rep = runMemoGraphBench({
        label: cfg.label,
        stories: dataset.stories,
        probes: dataset.probes,
        splits: ['dev', 'val'],
        budgets: [budget],
        useVector: false,
        bootstrapIterations: 20,
        recallFn: (graph, request) =>
          recall(graph, { ...request, engine: 'next', nextOptions: cfg.nextOptions }, SILENT_LOGGER),
      });
      const b = rep.byBudget[budget];
      expect(b.overall.budgetOverflowRate).toBe(0);
      expect(b.overall.dependencyIntegrityRate).toBe(1);
      gridLines.push(
        `| ${cfg.label} | ${fmt(b.overall.recallAt10)} | ${(b.overall.ndcgAt10 ?? 0).toFixed(3)} | ${fmt(b.overall.evidenceCoverage)} | ${fmt(b.overall.groupHitRate)} | ${fmt(b.overall.emptyRecallAccuracy)} | ${fmt(b.overall.forbiddenRate)} | ${b.overall.failCount} |`,
      );
    }
    console.log(gridLines.join('\n'));

    // 2. Single final evaluation on full L1+L2 (including blind-test) with frozen default k=10
    const finalModes = [
      { label: 'legacy_linear', fusionMode: 'legacy_linear' as const },
      { label: 'uniform_rrf (k=10)', fusionMode: 'uniform_rrf' as const },
      { label: 'intent_rrf (k=10)', fusionMode: 'intent_rrf' as const },
    ];

    for (const useVector of [false, true]) {
      const reports = finalModes.map(m => ({
        ...m,
        report: runMemoGraphBench({
          label: `${m.label}[vec=${useVector}]`,
          stories: dataset.stories,
          probes: dataset.probes,
          splits: ['l1', 'dev', 'val', 'blind-test'],
          budgets: [budget],
          useVector,
          bootstrapIterations: 50,
          recallFn: (graph, request) =>
            recall(
              graph,
              {
                ...request,
                engine: 'next',
                nextOptions: {
                  fusionMode: m.fusionMode,
                  pprMode: 'legacy',
                  pprDamping: 0.85,
                  useMmr: false,
                  useTemporal: false,
                  useEpistemic: false,
                  useProspective: false,
                  useHierarchy: false,
                  budgetMode: 'legacy',
                },
              },
              SILENT_LOGGER,
            ),
        }).byBudget[budget],
      }));

      const lines: string[] = [
        '',
        `=== WP3 A4 Final L1+L2 Evaluation (Budget=2048, useVector=${useVector}, frozen rrfK=${DEFAULT_RRF_K}) ===`,
        '| Mode | R@10 | nDCG@10 | EvidCov | GroupHit | EmptyAcc | Forbid | Ovfl | DepOK | P95(ms) | Fail |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
      ];
      for (const r of reports) {
        const m = r.report.overall;
        expect(m.budgetOverflowRate).toBe(0);
        expect(m.dependencyIntegrityRate).toBe(1);
        lines.push(
          `| ${r.label} | ${fmt(m.recallAt10)} | ${(m.ndcgAt10 ?? 0).toFixed(3)} | ${fmt(m.evidenceCoverage)} | ${fmt(m.groupHitRate)} | ${fmt(m.emptyRecallAccuracy)} | ${fmt(m.forbiddenRate)} | ${fmt(m.budgetOverflowRate)} | ${fmt(m.dependencyIntegrityRate)} | ${m.latencyP95Ms.toFixed(2)} | ${m.failCount} |`,
        );
      }

      // Per-split breakdown for legacy_linear vs intent_rrf
      lines.push('');
      lines.push(`Per-split (useVector=${useVector}):`);
      lines.push('| Split | Mode | R@10 | EvidCov | GroupHit | EmptyAcc | Forbid | Fail |');
      lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
      for (const split of ['l1', 'dev', 'val', 'blind-test'] as const) {
        for (const r of reports) {
          const s = r.report.bySplit[split];
          if (!s) continue;
          lines.push(
            `| ${split} | ${r.label} | ${fmt(s.recallAt10)} | ${fmt(s.evidenceCoverage)} | ${fmt(s.groupHitRate)} | ${fmt(s.emptyRecallAccuracy)} | ${fmt(s.forbiddenRate)} | ${s.failCount} |`,
          );
        }
      }

      // Per-category breakdown for legacy_linear vs intent_rrf
      const lin = reports[0].report;
      const intentRep = reports[2].report;
      lines.push('');
      lines.push(`Key categories legacy_linear -> intent_rrf (useVector=${useVector}):`);
      lines.push('| Category | R@10 (lin->int) | EvidCov (lin->int) | GroupHit (lin->int) | EmptyAcc (lin->int) |');
      lines.push('|---|---|---|---|---|');
      for (const cat of Object.keys(intentRep.byCategory) as Array<keyof typeof intentRep.byCategory>) {
        const ml = lin.byCategory[cat];
        const mi = intentRep.byCategory[cat];
        if (!ml || !mi) continue;
        lines.push(
          `| ${cat} | ${fmt(ml.recallAt10)} -> ${fmt(mi.recallAt10)} | ${fmt(ml.evidenceCoverage)} -> ${fmt(mi.evidenceCoverage)} | ${fmt(ml.groupHitRate)} -> ${fmt(mi.groupHitRate)} | ${fmt(ml.emptyRecallAccuracy)} -> ${fmt(mi.emptyRecallAccuracy)} |`,
        );
      }
      console.log(lines.join('\n'));

      // Core A4 improvement invariants (intent_rrf vs legacy_linear)
      expect(intentRep.overall.evidenceCoverage!).toBeGreaterThan(lin.overall.evidenceCoverage!);
      expect(intentRep.overall.groupHitRate!).toBeGreaterThan(lin.overall.groupHitRate!);
      expect(intentRep.overall.recallAt10!).toBeGreaterThanOrEqual(lin.overall.recallAt10!);
      expect(intentRep.overall.emptyRecallAccuracy!).toBeGreaterThan(lin.overall.emptyRecallAccuracy! + 0.5);
      expect(intentRep.overall.forbiddenRate!).toBeLessThanOrEqual(lin.overall.forbiddenRate!);
    }
  }, 60000);
});

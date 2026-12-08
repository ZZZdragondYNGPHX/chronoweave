import { afterEach, describe, expect, it } from 'vitest';
import { BM25FIndex, DEFAULT_BM25F_OPTIONS } from '../src/core/bm25f';
import { selectEntityContext, selectExtractionContext } from '../src/core/contextSelector';
import { DevLogger } from '../src/core/devLogger';
import { hashText } from '../src/core/hash';
import { projectGraph } from '../src/core/ledger';
import { prepareRecallCandidates, recall } from '../src/core/recall';
import {
  RETRIEVAL_INDEX_VERSION,
  clearRetrievalIndexCache,
  computeRetrievalIndexFingerprint,
  getOrBuildRetrievalIndex,
} from '../src/core/retrievalIndex';
import {
  ENTITY_TOKEN_PREFIX,
  EntityTrie,
  HAN_STOP_WORDS_NEXT,
  NEGATION_CHARS,
  normalizeForIndex,
  tokenizeText,
} from '../src/core/tokenizer';
import {
  createEmptyManualOverrides,
  type EntityNode,
  type EventNode,
  type FloorDelta,
  type GraphEdge,
} from '../src/types/graph';
import type { RecallRequest, TruncationPlan } from '../src/types/recall';

const SILENT_LOGGER = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 10 });

const DEFAULT_BUDGET = {
  totalTokens: 2048,
  bridgeRatio: 0.25,
  graphRatio: 0.55,
  quoteRatio: 0.2,
  bridgeMaxFloors: 2,
};

function makeDelta(chatId: string, floorId: number, swipeId = 0, partial: Partial<FloorDelta> = {}): FloorDelta {
  return {
    key: `${chatId}::${floorId}::${swipeId}`,
    chatId,
    floorId,
    swipeId,
    inputHash: `in_${floorId}_${swipeId}`,
    proseHash: hashText(`prose_${floorId}_${swipeId}`),
    mvuHash: 'mvu_0',
    extractedAt: floorId * 1000,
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

function makeEntity(id: string, name: string, partial: Partial<EntityNode> = {}): EntityNode {
  return {
    id,
    name,
    kind: 'character',
    aliases: [],
    summary: '',
    firstFloor: 0,
    lastFloor: 0,
    ...partial,
  };
}

function makeEvent(id: string, floorId: number, atom: string, partial: Partial<EventNode> = {}): EventNode {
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

afterEach(() => {
  clearRetrievalIndexCache();
});

describe('WP1 tokenizer & EntityTrie', () => {
  it('matches Chinese proper names via longest match and normalizes NFKC without mutating source text', () => {
    const trie = new EntityTrie([
      { id: 'e_shen', name: '沈清砚', aliases: ['沈公子', '清砚'] },
      { id: 'e_lin', name: '林', aliases: ['小林'] },
      { id: 'e_lin_full', name: '林清霜', aliases: ['清霜'] },
    ]);

    const source = '林清霜与沈公子在书房查看ＷＧ－０９４档案';
    const snapshot = source;
    const tokenized = tokenizeText(source, trie);

    // Source string is untouched
    expect(source).toBe(snapshot);
    // Longest match picks "林清霜" rather than single-char "林", and resolves alias "沈公子" -> e_shen
    expect(tokenized.matchedEntityIds).toEqual(expect.arrayContaining(['e_lin_full', 'e_shen']));
    expect(tokenized.matchedEntityIds).not.toContain('e_lin');
    expect(tokenized.tokens).toEqual(
      expect.arrayContaining([
        '林清霜',
        `${ENTITY_TOKEN_PREFIX}e_lin_full`,
        '沈公子',
        `${ENTITY_TOKEN_PREFIX}e_shen`,
        'wg',
        '094',
      ]),
    );
    // Canonical multi-char outranks alias
    const scores = trie.scoreEntities('林清霜和沈公子');
    expect(scores.get('e_lin_full')).toBe(1.0);
    expect(scores.get('e_shen')).toBeLessThan(1.0);
    expect(scores.get('e_shen')).toBeGreaterThan(0.8);
  });

  it('prevents single-char alias false collisions inside compound words and ASCII substrings', () => {
    const trie = new EntityTrie([
      { id: 'e_crow', name: '黑鸦', aliases: ['黑'] },
      { id: 'e_lin', name: '林', aliases: [] },
      { id: 'e_a1', name: '探员甲', aliases: ['ALIAS1'] },
    ]);

    // Single-char alias "黑" must NOT fire inside "黑夜", canonical "林" must NOT fire inside "森林"
    expect(trie.match('黑夜降临，森林静悄悄')).toEqual([]);
    // ASCII alias "ALIAS1" must NOT fire inside "ALIAS10"
    expect(trie.match('编号ALIAS10已归档')).toEqual([]);
    // But "ALIAS1" DOES match mixed Chinese-English boundary "ALIAS1带回密信"
    const mixed = trie.match('ALIAS1带回密信');
    expect(mixed).toHaveLength(1);
    expect(mixed[0].entityId).toBe('e_a1');

    // Standalone single-char alias matches only with hard boundaries and is downweighted vs multi-char
    const standalone = trie.scoreEntities('黑，过来');
    const fullName = trie.scoreEntities('黑鸦，过来');
    expect(standalone.get('e_crow')).toBeGreaterThan(0);
    expect(standalone.get('e_crow')!).toBeLessThan(fullName.get('e_crow')!);

    // Canonical single-char name bounded by start + function word "在" matches with moderate weight
    const linStart = trie.scoreEntities('林在书房等候');
    expect(linStart.get('e_lin')).toBeGreaterThan(0);
    expect(linStart.get('e_lin')!).toBeLessThan(1.0);
  });

  it('preserves negation chars (不/没/无/未/非) and 有 while removing pure function stop words', () => {
    for (const neg of ['不', '没', '无', '未', '非']) {
      expect(NEGATION_CHARS.has(neg)).toBe(true);
      expect(HAN_STOP_WORDS_NEXT.has(neg)).toBe(false);
    }
    expect(HAN_STOP_WORDS_NEXT.has('有')).toBe(false);

    // Pure filler stop words produce empty token list
    expect(tokenizeText('的了是在我你他').tokens).toEqual([]);

    // Negation words & skip-1 negation bigrams are preserved
    const negRes = tokenizeText('他没有拿到密信，未曾签字，并非凶手，毫无痕迹，不愿离开');
    expect(negRes.tokens).toEqual(
      expect.arrayContaining(['没', '有', '没有', '没拿', '未', '未曾', '非', '并非', '无', '毫无', '不', '不愿']),
    );

    // BM25F distinguishes negated vs affirmative statements
    const bm25f = new BM25FIndex([
      { id: 'affirm', fields: { atom: '赵三在书房拿走了密信' } },
      { id: 'negated', fields: { atom: '赵三在书房没有拿走密信' } },
    ]);
    const scores = bm25f.search('赵三没有拿走密信');
    expect(scores.get('negated')!).toBeGreaterThan(scores.get('affirm')!);
  });

  it('handles Chinese-English mixed text and empty/punctuation queries safely', () => {
    expect(normalizeForIndex('ＡＢＣ-123 钥匙')).toBe('abc-123 钥匙');
    const mixed = tokenizeText('Project_X09 在北港Dock-7交接');
    expect(mixed.tokens).toEqual(expect.arrayContaining(['project_x09', '北', '港', '北港', 'dock', '7', '交', '接', '交接']));

    expect(tokenizeText('')).toEqual({ tokens: [], matchedEntityIds: [], entityMatches: [] });
    expect(tokenizeText('   ，。！？...  ')).toEqual({ tokens: [], matchedEntityIds: [], entityMatches: [] });
  });
});

describe('WP1 multi-field inverted BM25F', () => {
  it('maintains true inverted postings, guards empty index/fields, and dampens ubiquitous DF terms', () => {
    // Empty index & empty query safety
    const emptyIdx = new BM25FIndex([]);
    expect(emptyIdx.search('密信').size).toBe(0);

    const docs = [
      { id: 'd_open', fields: { atom: '常规巡逻', openLoop: '潮汐退尽时开启暗门' } },
      { id: 'd_atom', fields: { atom: '潮汐退尽时开启暗门' } },
      { id: 'd_verb', fields: { verbatim: '潮汐退尽时开启暗门的长段旁白背景描述记录补充说明' } },
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `d_bg_${i}`,
        fields: { atom: `日常巡逻记录第${i}次` },
      })),
    ];
    const index = new BM25FIndex(docs);

    expect(index.size).toBe(15);
    expect(index.getAverageFieldLength('causal')).toBe(0); // empty field avgLen === 0 guarded
    expect(index.getPostings('暗门').map(p => `${p.docId}:${p.field}`)).toEqual([
      'd_open:openLoop',
      'd_atom:atom',
      'd_verb:verbatim',
    ]);
    expect(index.search('').size).toBe(0);
    expect(index.search('的了是在').size).toBe(0);

    // High-DF term ("巡逻" appears in 13/15 docs > 35%) gets dampened far below rare term ("暗门" 3/15 docs)
    expect(index.computeIdf('暗门')).toBeGreaterThan(index.computeIdf('巡逻') * 3);

    // Non-uniform field weights rank openLoop (2.5) > atom (2.0) > long verbatim (1.0)
    const hits = index.search('潮汐退尽开启暗门');
    expect(hits.get('d_open')!).toBeGreaterThan(hits.get('d_atom')!);
    expect(hits.get('d_atom')!).toBeGreaterThan(hits.get('d_verb')!);
    for (const val of hits.values()) {
      expect(Number.isFinite(val)).toBe(true);
    }
  });

  it('uses selected default k1=1.5 with per-field weights and supports uniform ablation', () => {
    expect(DEFAULT_BM25F_OPTIONS.k1).toBe(1.5);
    const docs = [
      { id: 'a', fields: { openLoop: '月圆钟鸣' } },
      { id: 'b', fields: { verbatim: '月圆钟鸣' } },
    ];
    const weighted = new BM25FIndex(docs);
    const uniform = new BM25FIndex(docs, undefined, undefined, true);

    expect(weighted.search('月圆钟鸣').get('a')!).toBeGreaterThan(weighted.search('月圆钟鸣').get('b')!);
    expect(uniform.search('月圆钟鸣').get('a')!).toBeCloseTo(uniform.search('月圆钟鸣').get('b')!, 6);
  });
});

describe('WP1 RetrievalIndex cache, fingerprinting & V2 openLoop.triggerCondition recall', () => {
  it('reuses cached index O(1) and invalidates on swipe switch, edit, manual override, scope, and weight change', () => {
    const chatId = 'wp1-cache-chat';
    const d0s0 = makeDelta(chatId, 0, 0, {
      upsertEntities: [makeEntity('e1', '沈清砚', { aliases: ['沈公子'], summary: '档案员' })],
      upsertEvents: [
        makeEvent('ev0', 0, '沈清砚锁好铜匣', {
          actorIds: ['e1'],
          verbatimQuotes: ['“铜匣钥匙只有一把。”'],
          openLoop: { id: 'lp0', description: '等待开启铜匣', triggerCondition: '月圆钟鸣时', status: 'open' },
        }),
      ],
    });
    const d0s1 = makeDelta(chatId, 0, 1, {
      upsertEntities: [makeEntity('e1', '沈清砚', { aliases: ['沈公子'], summary: '档案员' })],
      upsertEvents: [
        makeEvent('ev0_alt', 0, '沈清砚将铜匣扔进深潭', { actorIds: ['e1'] }),
      ],
    });

    const graphS0 = projectGraph(chatId, [{ floorId: 0, swipeId: 0 }], [d0s0, d0s1]);
    const idx1 = getOrBuildRetrievalIndex(graphS0, { allowedFloors: [0] });
    const idx2 = getOrBuildRetrievalIndex(graphS0, { allowedFloors: [0] });
    expect(idx1.version).toBe(RETRIEVAL_INDEX_VERSION);
    expect(idx2).toBe(idx1); // O(1) cache hit

    // Scope change invalidates
    const idxScope = getOrBuildRetrievalIndex(graphS0, { allowedFloors: [0, 1] });
    expect(idxScope).not.toBe(idx1);
    expect(idxScope.fingerprint).not.toBe(idx1.fingerprint);

    // Weight config change invalidates
    const idxUniform = getOrBuildRetrievalIndex(graphS0, { allowedFloors: [0], useUniformWeights: true });
    expect(idxUniform).not.toBe(idx1);

    // In-place edit on same ProjectedGraph invalidates via content fingerprint
    const fpBeforeEdit = computeRetrievalIndexFingerprint(graphS0, { allowedFloors: [0] });
    graphS0.events.get('ev0')!.openLoop!.triggerCondition = '冬至初雪时';
    const idxAfterEdit = getOrBuildRetrievalIndex(graphS0, { allowedFloors: [0] });
    expect(idxAfterEdit).not.toBe(idx1);
    expect(idxAfterEdit.fingerprint).not.toBe(fpBeforeEdit);
    expect(idxAfterEdit.searchBm25f('冬至初雪').get('ev0')).toBeGreaterThan(0);

    // Swipe switch produces different fingerprint & index
    const graphS1 = projectGraph(chatId, [{ floorId: 0, swipeId: 1 }], [d0s0, d0s1]);
    const idxS1 = getOrBuildRetrievalIndex(graphS1, { allowedFloors: [0] });
    expect(idxS1.fingerprint).not.toBe(idx1.fingerprint);
    expect(idxS1.searchBm25f('深潭').get('ev0_alt')).toBeGreaterThan(0);
    expect(idxS1.searchBm25f('月圆钟鸣').has('ev0')).toBe(false);

    // Manual override (patch / merge / delete) changes fingerprint & reflects updated content
    const overrides = createEmptyManualOverrides();
    overrides.entityPatches.e1 = { aliases: ['沈先生'] };
    const graphPatched = projectGraph(chatId, [{ floorId: 0, swipeId: 0 }], [d0s0, d0s1], overrides);
    const idxPatched = getOrBuildRetrievalIndex(graphPatched, { allowedFloors: [0] });
    expect(idxPatched.fingerprint).not.toBe(idx1.fingerprint);
    expect(idxPatched.matchEntities('沈先生').get('e1')).toBeGreaterThan(0);

    const overridesDeleted = createEmptyManualOverrides();
    overridesDeleted.deletedEventIds.push('ev0');
    const graphDeleted = projectGraph(chatId, [{ floorId: 0, swipeId: 0 }], [d0s0, d0s1], overridesDeleted);
    const idxDeleted = getOrBuildRetrievalIndex(graphDeleted, { allowedFloors: [0] });
    expect(idxDeleted.fingerprint).not.toBe(idx1.fingerprint);
    expect(idxDeleted.searchBm25f('铜匣').has('ev0')).toBe(false);
  });

  it('recalls events directly by openLoop.triggerCondition in engine="next", preserves verbatimQuotes, and prevents entity scale contamination', () => {
    const chatId = 'wp1-v2-recall';
    const exactQuote = '“ＡＢＣ：见此铜牌如见本人！”';
    const deltas: FloorDelta[] = [
      makeDelta(chatId, 0, 0, {
        upsertEntities: [
          makeEntity('e_hero', '顾云舟', { aliases: ['云舟'], summary: '守灯人' }),
          makeEntity('e_npc', '白老', { aliases: ['老白'], summary: '铁匠' }),
        ],
        upsertEvents: [
          makeEvent('ev_loop', 0, '顾云舟在北塔留下密约', {
            actorIds: ['e_hero'],
            verbatimQuotes: [exactQuote],
            openLoop: {
              id: 'lp_tide',
              description: '启动海底暗闸',
              triggerCondition: '农历十五大退潮露礁石时',
              status: 'open',
            },
          }),
        ],
      }),
      makeDelta(chatId, 1, 0, {
        upsertEvents: [
          makeEvent('ev_noise', 1, '白老在铁匠铺打磨铁器', {
            actorIds: ['e_npc'],
          }),
        ],
      }),
      makeDelta(chatId, 2, 0, {
        upsertEvents: [makeEvent('ev_bridge', 2, '众人整装待发', { actorIds: ['e_hero'] })],
      }),
      makeDelta(chatId, 3, 0, {
        upsertEvents: [makeEvent('ev_sent', 3, '当前对话回合', { actorIds: ['e_hero'] })],
      }),
    ];

    const graph = projectGraph(
      chatId,
      [0, 1, 2, 3].map(floorId => ({ floorId, swipeId: 0 })),
      deltas,
    );
    const plan: TruncationPlan = {
      totalFloors: 4,
      sentFloorIds: [3],
      truncatedFloorIds: [0, 1, 2],
      bridgeFloorIds: [2],
      farTruncatedFloorIds: [0, 1],
      hiddenFloorIds: [],
      alwaysKeptFloor0: false,
    };

    const baseReq: RecallRequest = {
      queryText: '顾云舟抬头望向海面，农历十五大退潮露礁石时到了。',
      recentTexts: [],
      truncationPlan: plan,
      budget: DEFAULT_BUDGET,
    };

    // Legacy M0 misses openLoop.triggerCondition on direct lexical match
    const legacyPrep = prepareRecallCandidates(graph, { ...baseReq, engine: 'legacy' });
    const nextPrep = prepareRecallCandidates(graph, { ...baseReq, engine: 'next' });

    const legacyLoopSeed = legacyPrep.seedScores.find(s => s.nodeId === 'ev_loop')!;
    const nextLoopSeed = nextPrep.seedScores.find(s => s.nodeId === 'ev_loop')!;
    const nextHeroSeed = nextPrep.seedScores.find(s => s.nodeId === 'e_hero')!;

    expect(nextLoopSeed.lexicalScore).toBeGreaterThan(legacyLoopSeed.lexicalScore);
    // Per-node-type normalization: strong entity match (<=1) does NOT suppress top event lexicalScore (=1)
    expect(nextHeroSeed.lexicalScore).toBeLessThanOrEqual(1);
    expect(nextLoopSeed.lexicalScore).toBeCloseTo(1, 5);

    const nextSnap = recall(graph, { ...baseReq, engine: 'next' }, SILENT_LOGGER, nextPrep);
    expect(nextSnap.activatedEventIds).toContain('ev_loop');
    // Verbatim quote must remain completely untouched (fullwidth "ＡＢＣ" preserved, never lowercased/NFKC-mutated)
    expect(graph.events.get('ev_loop')!.verbatimQuotes).toEqual([exactQuote]);
    expect(nextSnap.wireText).toContain(exactQuote);
  });

  it('handles legacy archive nodes missing optional fields without errors', () => {
    const chatId = 'wp1-legacy-compat';
    const d0 = makeDelta(chatId, 0, 0, {
      upsertEntities: [
        { id: 'e_old', name: '旧档案人物', kind: 'character', aliases: [], summary: '', firstFloor: 0, lastFloor: 0 },
      ],
      upsertEvents: [
        {
          id: 'ev_old',
          floorId: 0,
          swipeId: 0,
          modality: 'FACT',
          actorIds: ['e_old'],
          targetIds: [],
          atom: '旧档案记录铜铃失踪',
          verbatimQuotes: [],
          salience: 0.5,
        },
      ],
    });
    const graph = projectGraph(chatId, [{ floorId: 0, swipeId: 0 }], [d0]);
    const idx = getOrBuildRetrievalIndex(graph, { allowedFloors: [0] });
    expect(idx.searchBm25f('铜铃失踪').get('ev_old')).toBeGreaterThan(0);
    expect(idx.matchEntities('旧档案人物').get('e_old')).toBe(1);
  });
});

describe('WP1 contextSelector V2/V7 fix & strict < floorId isolation', () => {
  it('retrieves distant events via openLoop.triggerCondition and strictly isolates < floorId with zero future leakage', () => {
    const chatId = 'wp1-context-isolation';
    const deltas: FloorDelta[] = [];

    // Floor 0: distant open loop whose triggerCondition matches floor 20 query
    deltas.push(
      makeDelta(chatId, 0, 0, {
        upsertEntities: [
          makeEntity('e_past', '旧友', { firstFloor: 0, lastFloor: 0 }),
        ],
        upsertEvents: [
          makeEvent('ev_past_trigger', 0, '旧友在山亭立下誓约', {
            actorIds: ['e_past'],
            openLoop: {
              id: 'lp_past',
              description: '交付玄铁令',
              triggerCondition: '霜降鼓响三声之时',
              status: 'open',
            },
          }),
          makeEvent('ev_past_distant_resolved', 0, '旧友讲述山亭往事', {
            actorIds: ['e_past'],
            openLoop: {
              id: 'lp_done',
              description: '已完成的约定',
              triggerCondition: '紫藤花开暗格开启',
              status: 'resolved',
              resolvedAtFloor: 5,
            },
          }),
        ],
      }),
    );

    // Floors 1..19: filler
    for (let f = 1; f < 20; f++) {
      deltas.push(
        makeDelta(chatId, f, 0, {
          upsertEvents: [makeEvent(`ev_mid_${f}`, f, `普通日常第${f}天`, { actorIds: ['e_past'] })],
        }),
      );
    }

    // Floors 20 and 25 (current & future relative to floorId=20): MUST NOT leak!
    const futureEdge: GraphEdge = {
      id: 'edge_future',
      kind: 'STATE',
      fromId: 'e_future',
      toId: 'ev_future',
      label: '未来状态',
      validFromFloor: 20,
      sourceFloor: 20,
      sourceSwipeId: 0,
      weight: 1,
    };
    deltas.push(
      makeDelta(chatId, 20, 0, {
        upsertEntities: [makeEntity('e_future', '未来人物', { firstFloor: 20, lastFloor: 20 })],
        upsertEvents: [
          makeEvent('ev_future', 20, '未来人物在霜降鼓响三声之时与紫藤花开暗格开启现身', {
            actorIds: ['e_future'],
            openLoop: {
              id: 'lp_future',
              description: '未来伏笔',
              triggerCondition: '霜降鼓响三声之时',
              status: 'open',
            },
          }),
        ],
        upsertEdges: [futureEdge],
      }),
      makeDelta(chatId, 25, 0, {
        upsertEntities: [makeEntity('e_far_future', '远未来人', { firstFloor: 25, lastFloor: 25 })],
        upsertEvents: [makeEvent('ev_far_future', 25, '远未来事件霜降鼓响三声之时', { actorIds: ['e_far_future'] })],
      }),
    );

    const graph = projectGraph(
      chatId,
      deltas.map(d => ({ floorId: d.floorId, swipeId: 0 })),
      deltas,
    );

    const ctx = selectExtractionContext(graph, {
      floorId: 20,
      cleanedProse: '未来人物听见霜降鼓响三声之时，又见紫藤花开暗格开启。',
      previousProse: ['山风渐起'],
      pairedUserMessage: undefined,
    });

    // Strict `< floorId` isolation: zero future entities, events, or edges may leak
    expect(ctx.entities.every(e => e.firstFloor < 20)).toBe(true);
    expect(ctx.entities.map(e => e.id)).not.toContain('e_future');
    expect(ctx.entities.map(e => e.id)).not.toContain('e_far_future');

    expect(ctx.events.every(e => e.floorId < 20)).toBe(true);
    expect(ctx.events.map(e => e.id)).not.toContain('ev_future');
    expect(ctx.events.map(e => e.id)).not.toContain('ev_far_future');

    expect(ctx.edges.every(e => e.sourceFloor < 20)).toBe(true);
    expect(ctx.edges.map(e => e.id)).not.toContain('edge_future');

    // Past events matching triggerCondition (both open loop and distant resolved event) ARE surfaced
    expect(ctx.events.map(e => e.id)).toContain('ev_past_trigger');
    expect(ctx.events.map(e => e.id)).toContain('ev_past_distant_resolved');

    // Direct selectEntityContext with maxFloorExclusive also enforces strict < floorId
    const entCtx = selectEntityContext(graph, ['未来人物 旧友'], { maxFloorExclusive: 20 });
    expect(entCtx.entities.map(e => e.id)).toContain('e_past');
    expect(entCtx.entities.map(e => e.id)).not.toContain('e_future');
  });
});

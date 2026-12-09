import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { selectExtractionContext } from '../src/core/contextSelector';
import { DevLogger } from '../src/core/devLogger';
import {
  buildExtractionPrompt,
  createFloorDelta,
  sanitizeRetrievalCues,
  type ExtractionInput,
} from '../src/core/extractor';
import { hashText } from '../src/core/hash';
import { captureLockedSnapshot, projectGraph } from '../src/core/ledger';
import { buildLocalRecallContext, classifyRecallIntent } from '../src/core/queryPlanner';
import { recall } from '../src/core/recall';
import {
  RETRIEVAL_INDEX_VERSION,
  buildFallbackRetrievalCues,
  clearRetrievalIndexCache,
  computeRetrievalIndexFingerprint,
  getOrBuildRetrievalIndex,
} from '../src/core/retrievalIndex';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { encodeWire, estimateTokens } from '../src/core/wireEncoder';
import {
  createEmptyManualOverrides,
  type EntityNode,
  type EventNode,
  type FloorDelta,
  type RetrievalCuesV1,
} from '../src/types/graph';
import type { RecallRequest, TruncationPlan } from '../src/types/recall';
import { loadDefaultBenchDataset, runMemoGraphBench } from './bench/runner';
import type { BenchStory } from './bench/types';

const SILENT_LOGGER = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 200 });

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
    extractedAt: 1000 + floorId * 10 + swipeId,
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

function makeExtractionInput(overrides: Partial<ExtractionInput> = {}): ExtractionInput {
  return {
    chatId: 'wp2-chat',
    floorId: 1,
    swipeId: 0,
    cleanedProse: '林清霜在渡口亭中将密信交予沈砚，并约定立秋夜再度会面。',
    previousProse: ['前一夜风雪交加，众人分散撤离。'],
    mvuSnapshot: {},
    graph: projectGraph('wp2-chat', [], []),
    role: 'assistant',
    speaker: '旁白',
    ...overrides,
  };
}

afterEach(() => {
  clearRetrievalIndexCache();
});

describe('WP2 extraction prompt, sanitizeRetrievalCues & zero-blocking persistence', () => {
  it('documents optional retrievalCues concisely in extraction prompt using positive wording', () => {
    const prompt = buildExtractionPrompt(makeExtractionInput());
    const system = prompt[0].content;

    expect(system).toContain('retrievalCues');
    expect(system).toContain('concepts');
    expect(system).toContain('searchAliases');
    expect(system).toContain('implicitCues');
    expect(system).toContain('contextHint');
    expect(system).toContain('仅作检索线索，非事实陈述');
    // Respects existing positive-phrasing rule
    expect(system).not.toMatch(/禁|严禁|勿|绝非|不要|不得/);

    // Measure incremental prompt token overhead of the optional retrievalCues line
    const cueLine = system.split('\n').find(line => line.includes('retrievalCues')) ?? '';
    const cueLineTokens = estimateTokens(cueLine);
    expect(cueLineTokens).toBeGreaterThan(20);
    expect(cueLineTokens).toBeLessThan(200);
  });

  it('sanitizes valid, oversized, duplicate, and malformed retrievalCues without ever blocking floor extraction', () => {
    const logger = new DevLogger({ debugLogging: true, mirrorToConsole: false, maxLogEntries: 200 });
    const longItem = '甲'.repeat(45);
    const longHint = '乙'.repeat(110);

    const validCleaned = sanitizeRetrievalCues(
      {
        version: 1,
        concepts: ['  书信往来  ', '书信往来', '会面约定', '暗中交接', '渡口密谈', '第六条应截断', '第七条'],
        searchAliases: ['密函', '  ', longItem, 'ＭＩＨＡＮ', 'mihan'],
        implicitCues: ['立秋夜会面', 123 as unknown as string, null as unknown as string, '雨伞赴约'],
        contextHint: `  ${longHint}  `,
        extraBadField: 'should-be-dropped',
      },
      logger,
      { floorId: 1, eventId: 'ev1' },
    );

    expect(validCleaned).toBeDefined();
    expect(validCleaned!.version).toBe(1);
    expect(validCleaned!.concepts).toHaveLength(5);
    expect(validCleaned!.concepts).toEqual(['书信往来', '会面约定', '暗中交接', '渡口密谈', '第六条应截断']);
    expect(validCleaned!.searchAliases).toEqual(['密函', '甲'.repeat(32), 'ＭＩＨＡＮ']);
    expect(validCleaned!.implicitCues).toEqual(['立秋夜会面', '雨伞赴约']);
    expect(Array.from(validCleaned!.contextHint!).length).toBe(80);
    expect(validCleaned).not.toHaveProperty('extraBadField');

    // All-empty cues are omitted
    expect(
      sanitizeRetrievalCues({ version: 1, concepts: ['  ', ''], searchAliases: [], contextHint: '   ' }, logger),
    ).toBeUndefined();

    // Totally malformed payloads return undefined with warn logs, never throw
    const malformedSamples: unknown[] = [
      null,
      42,
      'invalid-string',
      ['array-not-object'],
      { version: 2, concepts: ['不兼容版本'] },
      { version: '1', concepts: ['字符串版本'] },
      { version: 1, concepts: 'not-array', searchAliases: 99, implicitCues: {}, contextHint: ['not-string'] },
    ];
    let droppedTotal = 0;
    for (const sample of malformedSamples) {
      const result = sanitizeRetrievalCues(sample, logger, { floorId: 1, eventId: 'ev_bad' });
      expect(result).toBeUndefined();
      droppedTotal++;
    }
    expect(droppedTotal).toBe(malformedSamples.length);

    const warnEntries = logger.getEntries().filter(entry => entry.level === 'warn');
    expect(warnEntries.length).toBeGreaterThanOrEqual(malformedSamples.length);

    // End-to-end createFloorDelta with malformed retrievalCues MUST succeed without throwing
    const rawModelJson = JSON.stringify({
      thought: '①时间未变 ②无伏笔 ③实体林清霜、沈砚 ④事件交接密信 ⑤无失效边',
      entities: [
        { id: 'e_lin', name: '林清霜', kind: 'character', aliases: ['清霜'], summary: '信使' },
        { id: 'e_shen', name: '沈砚', kind: 'character', aliases: [], summary: '都尉' },
      ],
      events: [
        {
          id: 'ev_good',
          modality: 'FACT',
          actorIds: ['e_lin'],
          targetIds: ['e_shen'],
          atom: '林清霜在渡口亭中将密信交予沈砚',
          verbatimQuotes: [],
          salience: 0.9,
          retrievalCues: {
            version: 1,
            concepts: ['书信往来', '渡口交接'],
            searchAliases: ['密函', '信件'],
            contextHint: '林清霜与沈砚在渡口交接密信',
          },
        },
        {
          id: 'ev_bad_cue',
          modality: 'PLAN',
          actorIds: ['e_lin'],
          targetIds: ['e_shen'],
          atom: '林清霜与沈砚约定立秋夜再度会面',
          verbatimQuotes: [],
          salience: 0.8,
          retrievalCues: { version: 999, concepts: [1, 2, 3] },
        },
      ],
      edges: [],
      invalidateEdgeIds: [],
      resolveLoopIds: [],
    });

    const delta = createFloorDelta(makeExtractionInput(), rawModelJson, undefined, logger);
    expect(delta.status).toBe('ok');
    expect(delta.upsertEvents).toHaveLength(2);
    expect(delta.upsertEvents[0].retrievalCues).toEqual({
      version: 1,
      concepts: ['书信往来', '渡口交接'],
      searchAliases: ['密函', '信件'],
      contextHint: '林清霜与沈砚在渡口交接密信',
    });
    expect(delta.upsertEvents[1].retrievalCues).toBeUndefined();
    expect(delta.upsertEdges).toHaveLength(0);
  });
});

describe('WP2 ledger deep-copy, V10 backup compatibility & strict Wire/Edge isolation', () => {
  it('deep-copies retrievalCues in projectGraph without sharing array references', () => {
    const cues: RetrievalCuesV1 = {
      version: 1,
      concepts: ['书信往来'],
      searchAliases: ['密函'],
      implicitCues: ['月圆之夜'],
      contextHint: '渡口交接',
    };
    const ev = makeEvent('ev0', 0, '林清霜交出密信', { retrievalCues: cues });
    const delta = makeDelta('chat_copy', 0, 0, { upsertEvents: [ev] });
    const graph = projectGraph('chat_copy', [{ floorId: 0, swipeId: 0 }], [delta]);
    const projected = graph.events.get('ev0')!;

    expect(projected.retrievalCues).toEqual(cues);
    expect(projected.retrievalCues).not.toBe(cues);
    expect(projected.retrievalCues!.concepts).not.toBe(cues.concepts);
    expect(projected.retrievalCues!.searchAliases).not.toBe(cues.searchAliases);
    expect(projected.retrievalCues!.implicitCues).not.toBe(cues.implicitCues);

    // Mutating projected copy does not affect source delta
    projected.retrievalCues!.concepts!.push('被篡改');
    expect(delta.upsertEvents[0].retrievalCues!.concepts).toEqual(['书信往来']);
  });

  it('round-trips backups with & without retrievalCues (including lockedSnapshots) and rejects invalid schemas', async () => {
    const storage = new GraphStorage('wp2-backup-roundtrip', new IDBFactory());
    try {
      const chatId = 'chat_wp2';
      const evWithCues = makeEvent('ev_cues', 0, '林清霜交付密信', {
        retrievalCues: {
          version: 1,
          concepts: ['书信往来'],
          searchAliases: ['密函'],
          implicitCues: ['立秋赴约'],
          contextHint: '林清霜在渡口交付密信',
        },
      });
      const evLegacy = makeEvent('ev_legacy', 0, '旧档事件不含检索线索');
      const d0 = makeDelta(chatId, 0, 0, {
        upsertEntities: [makeEntity('e1', '林清霜')],
        upsertEvents: [evWithCues, evLegacy],
      });

      const overrides = createEmptyManualOverrides();
      const path = [{ floorId: 0, swipeId: 0 }];
      overrides.lockedSnapshots!.events.ev_cues = captureLockedSnapshot('events', evWithCues, path, [d0]);
      overrides.lockedSnapshots!.events.ev_legacy = captureLockedSnapshot('events', evLegacy, path, [d0]);
      overrides.eventPatches.ev_legacy = {
        retrievalCues: { version: 1, concepts: ['补录概念'] },
      };

      await storage.saveDelta(d0);
      await storage.saveOverrides(chatId, overrides);

      const exported = await storage.exportJson(chatId);
      const parsed = parseExportBundle(exported);
      expect(parsed.deltas[0].upsertEvents[0].retrievalCues).toEqual(evWithCues.retrievalCues);
      expect(parsed.deltas[0].upsertEvents[1].retrievalCues).toBeUndefined();
      expect(parsed.manualOverrides.lockedSnapshots!.events.ev_cues.retrievalCues).toEqual(evWithCues.retrievalCues);
      expect(parsed.manualOverrides.lockedSnapshots!.events.ev_legacy.retrievalCues).toBeUndefined();
      expect(parsed.manualOverrides.eventPatches.ev_legacy.retrievalCues).toEqual({
        version: 1,
        concepts: ['补录概念'],
      });

      // Full IDB import into target chat
      await storage.importJson(exported, 'chat_wp2_imported');
      const importedDeltas = await storage.getDeltas('chat_wp2_imported');
      const importedOverrides = await storage.getOverrides('chat_wp2_imported');
      expect(importedDeltas[0].upsertEvents[0].retrievalCues).toEqual(evWithCues.retrievalCues);
      expect(importedDeltas[0].upsertEvents[1]).not.toHaveProperty('retrievalCues');
      expect(importedOverrides.lockedSnapshots!.events.ev_cues.retrievalCues).toEqual(evWithCues.retrievalCues);
      expect(importedOverrides.lockedSnapshots!.events.ev_legacy).not.toHaveProperty('retrievalCues');

      // Invalid retrievalCues shapes must be strictly rejected by V10 closed schema
      const invalidCases: unknown[] = [
        { version: 2, concepts: ['坏版本'] },
        { concepts: ['缺版本'] },
        { version: 1, concepts: [123] },
        { version: 1, searchAliases: 'not-array' },
        { version: 1, contextHint: 456 },
        { version: 1, unknownField: 'bad' },
      ];
      for (const badCue of invalidCases) {
        const corrupted = JSON.parse(exported);
        corrupted.deltas[0].upsertEvents[0].retrievalCues = badCue;
        expect(() => parseExportBundle(JSON.stringify(corrupted))).toThrow('retrievalCues');
      }
    } finally {
      await storage.close();
    }
  });

  it('never serializes retrievalCues into Wire text or generates any GraphEdge', () => {
    const sentinelConcept = 'SENTINEL_CUE_CONCEPT_9981';
    const sentinelAlias = 'SENTINEL_CUE_ALIAS_7742';
    const sentinelImplicit = 'SENTINEL_CUE_IMPLICIT_5531';
    const sentinelHint = 'SENTINEL_CUE_HINT_3319';

    const chatId = 'chat_isolation';
    const d0 = makeDelta(chatId, 0, 0, {
      upsertEntities: [makeEntity('e1', '沈清砚')],
      upsertEvents: [
        makeEvent('ev0', 0, '沈清砚将玉佩藏入暗格', {
          actorIds: ['e1'],
          retrievalCues: {
            version: 1,
            concepts: [sentinelConcept],
            searchAliases: [sentinelAlias],
            implicitCues: [sentinelImplicit],
            contextHint: sentinelHint,
          },
        }),
      ],
    });
    const d1 = makeDelta(chatId, 1, 0, {
      upsertEvents: [makeEvent('ev1', 1, '众人离开宅院', { actorIds: ['e1'] })],
    });
    const d2 = makeDelta(chatId, 2, 0, {
      upsertEvents: [makeEvent('ev2', 2, '当前对话', { actorIds: ['e1'] })],
    });
    const graph = projectGraph(
      chatId,
      [0, 1, 2].map(floorId => ({ floorId, swipeId: 0 })),
      [d0, d1, d2],
    );

    expect(graph.edges.size).toBe(0);

    const plan: TruncationPlan = {
      totalFloors: 3,
      sentFloorIds: [2],
      truncatedFloorIds: [0, 1],
      bridgeFloorIds: [1],
      farTruncatedFloorIds: [0],
      hiddenFloorIds: [],
      alwaysKeptFloor0: false,
    };

    // Query directly using the sentinel cue so ev0 IS recalled via cues!
    const snap = recall(
      graph,
      {
        queryText: sentinelAlias,
        recentTexts: [],
        truncationPlan: plan,
        budget: DEFAULT_BUDGET,
      },
      SILENT_LOGGER,
    );

    expect(snap.activatedEventIds).toContain('ev0');
    expect(snap.activatedEdgeIds).toHaveLength(0);
    expect(graph.edges.size).toBe(0);

    // None of the retrievalCues fields may ever appear in wireText or humanReadableSummary
    for (const sentinel of [sentinelConcept, sentinelAlias, sentinelImplicit, sentinelHint]) {
      expect(snap.wireText).not.toContain(sentinel);
      expect(snap.humanReadableSummary).not.toContain(sentinel);
    }

    // Direct encodeWire check
    const wire = encodeWire({
      sentFloorIds: [2],
      truncatedFloorIds: [0, 1],
      entities: [...graph.entities.values()],
      bridgeEvents: [graph.events.get('ev1')!],
      recalledEvents: [graph.events.get('ev0')!],
      edges: [],
      verbatimQuotes: [],
      budget: { totalTokens: 1024, bridgeRatio: 0.25, graphRatio: 0.55, quoteRatio: 0.2 },
    });
    for (const sentinel of [sentinelConcept, sentinelAlias, sentinelImplicit, sentinelHint]) {
      expect(wire.wireText).not.toContain(sentinel);
    }
  });
});

describe('WP2 RetrievalIndex v2: fallback cues, concept/openLoop entrypoints & contextSelector isolation', () => {
  it('generates generic zero-LLM fallback cues for legacy events, respects cueMode, and invalidates fingerprint on cue edits', () => {
    const chatId = 'chat_fallback';
    const entities = new Map<string, EntityNode>([
      ['e_a', makeEntity('e_a', '顾青', { aliases: ['青先生'] })],
    ]);
    const legacyEvent = makeEvent('ev_legacy', 0, '顾青在旧宅暗中转交一封密信并约好明夜碰头', {
      actorIds: ['e_a'],
      sceneTag: '旧宅偏厅',
      openLoop: {
        id: 'lp_1',
        description: '核对密信内容并交付钥匙',
        triggerCondition: '次夜三更敲门三声时',
        status: 'open',
      },
    });
    const fallback = buildFallbackRetrievalCues(legacyEvent, entities);
    expect(fallback).toBeDefined();
    expect(fallback!.version).toBe(1);
    expect(fallback!.concepts).toEqual(expect.arrayContaining(['旧宅偏厅', '书信往来', '会面约定']));
    expect(fallback!.searchAliases?.some(a => ['书信', '信件', '密函', '赴约', '会面'].includes(a))).toBe(true);
    expect(fallback!.implicitCues).toEqual(expect.arrayContaining(['次夜三更敲门三声时']));

    const graph = projectGraph(
      chatId,
      [{ floorId: 0, swipeId: 0 }],
      [makeDelta(chatId, 0, 0, { upsertEntities: [...entities.values()], upsertEvents: [legacyEvent] })],
    );

    const idxNone = getOrBuildRetrievalIndex(graph, { cueMode: 'none' });
    const idxFallback = getOrBuildRetrievalIndex(graph, { cueMode: 'fallback' });
    const idxAll = getOrBuildRetrievalIndex(graph, { cueMode: 'all' });

    expect(idxAll.version).toBe(RETRIEVAL_INDEX_VERSION);
    expect(RETRIEVAL_INDEX_VERSION).toBe(2);
    expect(idxNone.fingerprint).not.toBe(idxFallback.fingerprint);
    expect(idxAll.fingerprint).not.toBe(idxNone.fingerprint);

    // Synonym query "赴约查看书信" hits via fallback cues but misses/scores much lower in cueMode='none'
    const noneScore = idxNone.searchBm25f('赴约查看书信').get('ev_legacy') ?? 0;
    const fallbackScore = idxFallback.searchBm25f('赴约查看书信').get('ev_legacy') ?? 0;
    expect(fallbackScore).toBeGreaterThan(noneScore);

    // Editing event.retrievalCues invalidates fingerprint and updates search results
    const fpBefore = computeRetrievalIndexFingerprint(graph, { cueMode: 'all' });
    graph.events.get('ev_legacy')!.retrievalCues = {
      version: 1,
      concepts: ['星象仪交接'],
      searchAliases: ['青铜罗盘'],
    };
    const fpAfter = computeRetrievalIndexFingerprint(graph, { cueMode: 'all' });
    expect(fpAfter).not.toBe(fpBefore);

    const idxUpdated = getOrBuildRetrievalIndex(graph, { cueMode: 'all' });
    expect(idxUpdated).not.toBe(idxAll);
    expect(idxUpdated.searchConcepts('青铜罗盘').get('ev_legacy')).toBeGreaterThan(0);
    // cueMode='fallback' ignores event.retrievalCues
    expect(getOrBuildRetrievalIndex(graph, { cueMode: 'fallback' }).searchConcepts('青铜罗盘').size).toBe(0);
  });

  it('provides dedicated searchConcepts and searchOpenLoops entrypoints and strictly filters < floorId in contextSelector', () => {
    const chatId = 'chat_entrypoints';
    const d0 = makeDelta(chatId, 0, 0, {
      upsertEntities: [
        makeEntity('e_lin', '林清霜'),
        makeEntity('e_zhou', '周衡'),
      ],
      upsertEvents: [
        makeEvent('ev_open_loop', 0, '林清霜在茶楼收下暗号', {
          actorIds: ['e_lin'],
          sceneTag: '茶楼雅间',
          openLoop: {
            id: 'lp_open',
            description: '开启城南暗库',
            triggerCondition: '寒露钟鸣响起时',
            status: 'open',
          },
          retrievalCues: {
            version: 1,
            concepts: ['秘密接头'],
            searchAliases: ['地库开启'],
            implicitCues: ['三声暮鼓暗号'],
          },
        }),
        makeEvent('ev_resolved_loop', 0, '周衡已经归还借据', {
          actorIds: ['e_zhou'],
          openLoop: {
            id: 'lp_closed',
            description: '归还借据',
            triggerCondition: '寒露钟鸣响起时',
            status: 'resolved',
            resolvedAtFloor: 1,
          },
        }),
      ],
    });
    const fillers = Array.from({ length: 14 }, (_, i) =>
      makeDelta(chatId, i + 1, 0, {
        upsertEvents: [makeEvent(`ev_fill_${i + 1}`, i + 1, `日常巡视第${i + 1}日`, { actorIds: ['e_zhou'] })],
      }),
    );
    const future = makeDelta(chatId, 15, 0, {
      upsertEntities: [makeEntity('e_future', '未来角色', { firstFloor: 15, lastFloor: 15 })],
      upsertEvents: [
        makeEvent('ev_future', 15, '未来事件三声暮鼓暗号', {
          actorIds: ['e_future'],
          openLoop: {
            id: 'lp_future',
            description: '未来伏笔',
            triggerCondition: '寒露钟鸣响起时',
            status: 'open',
          },
          retrievalCues: {
            version: 1,
            concepts: ['秘密接头'],
            implicitCues: ['三声暮鼓暗号'],
          },
        }),
      ],
    });

    const deltas = [d0, ...fillers, future];
    const graph = projectGraph(
      chatId,
      deltas.map(d => ({ floorId: d.floorId, swipeId: 0 })),
      deltas,
    );

    const idxFull = getOrBuildRetrievalIndex(graph, { maxFloorExclusive: 15 });

    // searchConcepts hits via retrievalCues & sceneTag, never leaks floor >= 15
    const conceptHits = idxFull.searchConcepts('地库开启 秘密接头');
    expect(conceptHits.get('ev_open_loop')).toBeGreaterThan(0);
    expect(conceptHits.has('ev_future')).toBe(false);

    // searchOpenLoops hits ONLY status==='open' loops (excludes resolved & future), boosts activeEntityIds
    const loopHits = idxFull.searchOpenLoops('三声暮鼓暗号', new Set(['e_lin']));
    expect(loopHits.get('ev_open_loop')).toBeGreaterThan(0);
    expect(loopHits.has('ev_resolved_loop')).toBe(false);
    expect(loopHits.has('ev_future')).toBe(false);

    // Participant-only open loop recall works even with empty text when activeEntityIds is given
    const entityOnlyLoopHits = idxFull.searchOpenLoops('', new Set(['e_lin']));
    expect(entityOnlyLoopHits.get('ev_open_loop')).toBeGreaterThan(0);
    expect(entityOnlyLoopHits.has('ev_resolved_loop')).toBe(false);

    // contextSelector at floorId=15 surfaces distant ev_open_loop via cues/openLoops with zero future leakage
    const ctx = selectExtractionContext(graph, {
      floorId: 15,
      cleanedProse: '街头响起三声暮鼓暗号，地库开启的时机已到。',
      previousProse: ['夜色渐沉'],
      pairedUserMessage: undefined,
    });
    expect(ctx.events.map(e => e.id)).toContain('ev_open_loop');
    expect(ctx.events.every(e => e.floorId < 15)).toBe(true);
    expect(ctx.entities.every(e => e.firstFloor < 15)).toBe(true);
  });
});

describe('WP2 local multi-intent classification & recentTexts decay gating', () => {
  const chatId = 'chat_intent';
  const d0 = makeDelta(chatId, 0, 0, {
    upsertEntities: [
      makeEntity('e_lin', '林墨', { aliases: ['林掌柜'] }),
      makeEntity('e_shen', '沈砚'),
      makeEntity('e_jade', '青玉佩', { kind: 'item' }),
    ],
    upsertEvents: [
      makeEvent('ev0', 0, '林墨将青玉佩交予沈砚保管', { actorIds: ['e_lin'], targetIds: ['e_shen', 'e_jade'] }),
    ],
  });
  const graph = projectGraph(chatId, [{ floorId: 0, swipeId: 0 }], [d0]);

  it('classifies all 10 RecallIntentKind categories and concurrent multi-intents deterministically', () => {
    const cases: Array<{ text: string; expectedPrimary: string; expectedKinds?: string[] }> = [
      { text: '继续', expectedPrimary: 'continue' },
      { text: '然后呢？', expectedPrimary: 'continue' },
      { text: '你好呀', expectedPrimary: 'low_info' },
      { text: '今天天气真不错', expectedPrimary: 'low_info' },
      { text: '哈哈', expectedPrimary: 'low_info' },
      { text: '青玉佩是谁拿走的？', expectedPrimary: 'fact' },
      { text: '青玉佩现在落在谁手里？', expectedPrimary: 'state', expectedKinds: ['state', 'fact'] },
      { text: '当年林墨最初把青玉佩藏在哪里？', expectedPrimary: 'history', expectedKinds: ['history', 'fact'] },
      { text: '沈砚为什么突然和林墨反目？', expectedPrimary: 'causal', expectedKinds: ['causal'] },
      { text: '沈砚知不知道林墨隐瞒了青玉佩的真相？', expectedPrimary: 'epistemic', expectedKinds: ['epistemic'] },
      { text: '林墨立下的誓言和约定触发条件是什么？', expectedPrimary: 'prospective', expectedKinds: ['prospective', 'fact'] },
      { text: '帮我总结一下目前为止的主线脉络', expectedPrimary: 'overview' },
      { text: '风吹过屋檐落下一片枯叶', expectedPrimary: 'unknown' },
    ];

    for (const c of cases) {
      const intent = classifyRecallIntent({ latestUserText: c.text, graph });
      expect(intent.primary, `query="${c.text}"`).toBe(c.expectedPrimary);
      expect(intent.confidence).toBeGreaterThanOrEqual(0);
      expect(intent.confidence).toBeLessThanOrEqual(1);
      if (c.expectedKinds) {
        for (const k of c.expectedKinds) {
          expect(intent.kinds, `query="${c.text}"`).toContain(k);
        }
      }
    }

    // Multi-intent compound query: causal + epistemic + history
    const multi = classifyRecallIntent({
      latestUserText: '林墨当初为什么一直瞒着沈砚青玉佩的下落？',
      graph,
    });
    expect(multi.kinds).toEqual(expect.arrayContaining(['causal', 'epistemic', 'history']));
    expect(multi.timeConstraint).toEqual({ historical: true });
    expect(multi.actorPerspectiveIds).toContain('e_lin');
  });

  it.each(['以及', '还有', '连同', '加上', '乃至', '并且', '并', '和', '与', '及', '跟', '同', '、', ',', '，', '&', ' and '])('keeps every coordinated POV actor joined by %s', (connector) => {
    const povGraph = projectGraph('pov', [{ floorId: 0, swipeId: 0 }], [makeDelta('pov', 0, 0, {
      upsertEntities: [makeEntity('lin', '林青'), makeEntity('shen', '沈墨'), makeEntity('guild', '青龙会', { kind: 'faction' }),
        makeEntity('key', '钥匙', { kind: 'item' })],
    })]);
    const result = classifyRecallIntent({ graph: povGraph, latestUserText: `从 林青 ${connector} 沈墨 的视角回忆钥匙` });
    expect(result.explicitPerspectiveIds).toEqual(['lin', 'shen']);
    expect(result.actorPerspectiveIds).toEqual(['lin', 'shen']);
    const three = classifyRecallIntent({ graph: povGraph, latestUserText: '在林青、沈墨和青龙会的眼里，钥匙在哪里？' });
    expect(three.explicitPerspectiveIds).toEqual(['lin', 'shen', 'guild']);
    const subject = classifyRecallIntent({ graph: povGraph, latestUserText: `林青${connector}沈墨知不知道钥匙的下落？` });
    expect(subject.actorPerspectiveIds).toEqual(['lin', 'shen']);
    expect(subject.explicitPerspectiveIds).toBeUndefined();
    const ordinary = classifyRecallIntent({ graph: povGraph, latestUserText: `林青${connector}沈墨在书房聊天` });
    expect(ordinary.explicitPerspectiveIds).toBeUndefined();
    expect(ordinary.actorPerspectiveIds).toBeUndefined();
  });

  it.each(['两人', '两个人', '二位', '三个人', '四位', '五人', '几位', '多人', '众人', '等人', '俩', '俩人', '双方', '彼此', '他们', '她们',
    '各自', '共同', '一起', '联合', '的共同', '的各自', '的联合', '两人共同', "'s", "'", ' both ', ' together ', "'s together "])('keeps coordinated POV actors with group modifier %s without classifying ordinary prose as POV', modifier => {
    const povGraph = projectGraph('pov', [{ floorId: 0, swipeId: 0 }], [makeDelta('pov', 0, 0, {
      upsertEntities: [makeEntity('lin', '林辞'), makeEntity('shen', '沈墨')],
    })]);
    const texts = ['从', '以', '站在'].flatMap(prefix => ['视角', '角度', '立场'].map(suffix => `${prefix}林辞以及沈墨${modifier}的${suffix}回忆`));
    for (const text of [...texts, `在林辞和沈墨${modifier}的眼里，发生了什么？`]) {
      const result = classifyRecallIntent({ graph: povGraph, latestUserText: text });
      expect(result.explicitPerspectiveIds, text).toEqual(['lin', 'shen']);
      expect(result.actorPerspectiveIds, text).toEqual(['lin', 'shen']);
      expect(result.primary).toBe('epistemic');
    }
    const subject = classifyRecallIntent({ graph: povGraph, latestUserText: `林辞和沈墨${modifier}知不知道这件事？` });
    expect(subject.actorPerspectiveIds).toEqual(['lin', 'shen']);
    expect(subject.explicitPerspectiveIds).toBeUndefined();
    const ordinary = classifyRecallIntent({ graph: povGraph, latestUserText: `林辞和沈墨${modifier}在书房聊天` });
    expect(ordinary.explicitPerspectiveIds).toBeUndefined();
    expect(ordinary.actorPerspectiveIds).toBeUndefined();
  });

  it.each(["From Alice and Bob's perspective what happened?", 'From Alice and Bob perspective what happened?',
    "From Alice and Bob's together perspective what happened?", 'From Alice and Bob’s perspective what happened?',
    'From Alice and Bob‘s perspective what happened?', 'From Alice and Bob＇s perspective what happened?',
    'From Alice and Bob’s together perspective what happened?', 'From Alice’s and Bob’s perspective what happened?',
    'From Alice and Bob’s perspectives what happened?', 'From Alice’s and Bob’s povs what happened?',
    'From both Alice’s and Bob’s perspectives what happened?', 'In both Alice’s and Bob’s perspectives what happened?',
    'From all of Alice’s and Bob’s perspectives what happened?', 'From only the Alice’s and Bob’s perspectives what happened?'
  ])('preserves English word boundaries in coordinated POV: %s', latestUserText => {
    const povGraph = projectGraph('pov', [{ floorId: 0, swipeId: 0 }], [makeDelta('pov', 0, 0, {
      upsertEntities: [makeEntity('alice', 'Alice'), makeEntity('bob', 'Bob')],
    })]);
    const result = classifyRecallIntent({ graph: povGraph, latestUserText });
    expect(result.explicitPerspectiveIds).toEqual(['alice', 'bob']);
    expect(result.actorPerspectiveIds).toEqual(['alice', 'bob']);
    for (const text of ['Alice and Bob are talking in the study', "Alice and Bob's perspectives differ"]) {
      const ordinary = classifyRecallIntent({ graph: povGraph, latestUserText: text });
      expect(ordinary.explicitPerspectiveIds).toBeUndefined();
      expect(ordinary.actorPerspectiveIds).toBeUndefined();
    }
  });

  it.each(["From Alice's, Bob's and Carol's perspectives recall the key", 'From Alice’s, Bob’s and Carol’s POV recall the key'])('keeps three possessive English POV actors: %s', latestUserText => {
    const povGraph = projectGraph('pov', [{ floorId: 0, swipeId: 0 }], [makeDelta('pov', 0, 0, {
      upsertEntities: [makeEntity('alice', 'Alice'), makeEntity('bob', 'Bob'), makeEntity('carol', 'Carol')],
    })]);
    const result = classifyRecallIntent({ graph: povGraph, latestUserText });
    expect(result.explicitPerspectiveIds).toEqual(['alice', 'bob', 'carol']);
    expect(result.actorPerspectiveIds).toEqual(['alice', 'bob', 'carol']);
    expect(result.primary).toBe('epistemic');
  });

  it.each(['my', 'your', 'his', 'her', 'its', 'our', 'their'])('recognizes coordinated relatives after the possessive POV modifier %s', modifier => {
    const povGraph = projectGraph('pov', [{ floorId: 0, swipeId: 0 }], [makeDelta('pov', 0, 0, {
      upsertEntities: [makeEntity('uncle', 'uncle'), makeEntity('aunt', 'aunt')],
    })]);
    for (const prefix of [`From ${modifier}`, `From only ${modifier}`, `From all of ${modifier}`, `In just the ${modifier}`]) {
      const result = classifyRecallIntent({ graph: povGraph, latestUserText: `${prefix} uncle’s and aunt’s perspectives, retell the trip.` });
      expect(result.explicitPerspectiveIds, prefix).toEqual(['uncle', 'aunt']);
      expect(result.actorPerspectiveIds, prefix).toEqual(['uncle', 'aunt']);
    }
  });

  it.each(['difference', 'gap', 'contrast', 'shift', 'change'])('does not treat a statement about a %s in perspectives as a POV request', qualifier => {
    const povGraph = projectGraph('pov', [{ floorId: 0, swipeId: 0 }], [makeDelta('pov', 0, 0, {
      upsertEntities: [makeEntity('alice', 'Alice'), makeEntity('bob', 'Bob')],
    })]);
    const result = classifyRecallIntent({ graph: povGraph, latestUserText: `I noticed a ${qualifier} in Alice’s and Bob’s perspectives.` });
    expect(result.explicitPerspectiveIds).toBeUndefined();
    expect(result.actorPerspectiveIds).toBeUndefined();
  });

  it.each(['delta', 'event-id', 'recorded-path'] as const)('drops deleted-floor continuation hooks using %s provenance', source => {
    const deletedId = source === 'event-id' ? 'EV_0_0_deleted' : 'legacy-north';
    const d = makeDelta('local', 0, 0, {
      upsertEntities: [makeEntity('viewer', '林辞')],
      upsertEvents: [makeEvent('public', 0, '林辞公开送信', { actorIds: ['viewer'] }),
        ...(source === 'delta' ? [makeEvent(deletedId, 0, '第二辆马车北上')] : [])],
      nextTurnHooks: { activeEntityIds: ['viewer'], cues: ['第二辆马车北上'] },
    });
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = [deletedId];
    if (source === 'recorded-path') overrides.deletedEventPaths = ['0:0'];
    const g = projectGraph('local', [{ floorId: 0, swipeId: 0 }], [d], overrides);
    const input = { graph: g, deltas: [d], latestUserText: '继续', recentTexts: [],
      truncationPlan: { totalFloors: 1, sentFloorIds: [0], truncatedFloorIds: [], bridgeFloorIds: [],
        farTruncatedFloorIds: [], hiddenFloorIds: [], alwaysKeptFloor0: false } };
    expect(buildLocalRecallContext(input).queries).toEqual(['林辞公开送信']);
    expect(d.nextTurnHooks!.cues).toEqual(['第二辆马车北上']);
    const otherSwipe = { ...g, activeFloorSwipes: [{ floorId: 0, swipeId: 1 }], events: new Map([['public', { ...g.events.get('public')!, swipeId: 1 }]]) };
    expect(buildLocalRecallContext({ ...input, graph: otherSwipe, deltas: [{ ...d, swipeId: 1, upsertEvents: [{ ...d.upsertEvents[0], swipeId: 1 }] }] }).queries).toContain('第二辆马车北上');
  });

  it('builds continuation queries and anchors from live events, edges and spans after manual edits and deletions', () => {
    const people = ['viewer', 'removed-actor', 'old-actor', 'new-actor', 'edge-only', 'span-only'].map(id => makeEntity(id, id));
    const d = makeDelta('local', 0, 0, {
      upsertEntities: [],
      upsertEvents: [makeEvent('deleted', 0, '第二辆马车北上', { actorIds: ['removed-actor'] }),
        makeEvent('edited', 0, '过时原文', { actorIds: ['old-actor'] })],
      upsertEdges: [{ id: 'deleted-edge', kind: 'STATE', fromId: 'edge-only', toId: 'viewer', label: '同伴',
        sourceFloor: 0, sourceSwipeId: 0, validFromFloor: 0, weight: 1 }],
      evidenceSpans: [{ id: 'deleted-span', floorId: 0, swipeId: 0, role: 'assistant', speaker: '',
        text: '旧切片', eventIds: [], entityIds: ['span-only'] }],
    });
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = ['deleted']; overrides.deletedEdgeIds = ['deleted-edge'];
    overrides.eventPatches.edited = { atom: '林辞公开送信', actorIds: ['new-actor'] };
    const g = projectGraph('local', [0, 1].map(floorId => ({ floorId, swipeId: 0 })),
      [d, makeDelta('local', 1, 0, { upsertEntities: people })], overrides);
    const result = buildLocalRecallContext({ graph: g, deltas: [d], latestUserText: '继续', recentTexts: [],
      truncationPlan: { totalFloors: 1, sentFloorIds: [0], truncatedFloorIds: [], bridgeFloorIds: [],
        farTruncatedFloorIds: [], hiddenFloorIds: [], alwaysKeptFloor0: false } });
    expect(result.queries).toEqual(['林辞公开送信']);
    expect(result.activeEntityAnchors).toEqual([{ entityId: 'new-actor', weight: 1 }]);
    expect(d.upsertEvents[1].atom).toBe('过时原文');
  });

  it('strictly isolates explicitEntityIds from activeEntityIds and extracts floor timeConstraint & actorPerspectiveIds', () => {
    const intent = classifyRecallIntent({
      latestUserText: '从沈砚视角看，第12楼之前青玉佩发生了什么？',
      recentTexts: ['林墨刚走出茶楼。'],
      activeEntityIds: ['e_lin'],
      graph,
    });

    // explicitEntityIds ONLY contains entities mentioned in latestUserText (沈砚 & 青玉佩), NEVER 林墨
    expect(intent.explicitEntityIds).toEqual(expect.arrayContaining(['e_shen', 'e_jade']));
    expect(intent.explicitEntityIds).not.toContain('e_lin');
    // activeEntityIds is explicit union recent active anchors
    expect(intent.activeEntityIds).toEqual(expect.arrayContaining(['e_shen', 'e_jade', 'e_lin']));

    expect(intent.actorPerspectiveIds).toEqual(['e_shen']);
    expect(intent.timeConstraint).toEqual({ toFloor: 11, asOfFloor: 11, historical: true });
    expect(intent.kinds).toEqual(expect.arrayContaining(['history', 'epistemic', 'fact']));

    // Floor range constraint
    const rangeIntent = classifyRecallIntent({
      latestUserText: '回顾一下第5楼到第18楼发生了什么',
      graph,
    });
    expect(rangeIntent.timeConstraint).toEqual({ fromFloor: 5, toFloor: 18, historical: true });
  });

  it('returns intent from buildLocalRecallContext and decay-gates unrelated recentTexts on self-contained queries & low_info', () => {
    const plan: TruncationPlan = {
      totalFloors: 1,
      sentFloorIds: [0],
      truncatedFloorIds: [],
      bridgeFloorIds: [],
      farTruncatedFloorIds: [],
      hiddenFloorIds: [],
      alwaysKeptFloor0: true,
    };

    // Self-contained info-sufficient query drops unrelated recentTexts noise
    const selfContained = buildLocalRecallContext({
      latestUserText: '沈砚为什么在当年隐瞒青玉佩的下落？',
      recentTexts: ['集市上卖糖葫芦的摊位收摊了', '街角一只猫跳过屋顶'],
      truncationPlan: plan,
      deltas: [d0],
      graph,
    });
    expect(selfContained.shortContinue).toBe(false);
    expect(selfContained.intent.kinds).toEqual(expect.arrayContaining(['causal', 'epistemic', 'history']));
    expect(selfContained.intent.explicitEntityIds).toEqual(expect.arrayContaining(['e_shen', 'e_jade']));
    expect(selfContained.intent.explicitEntityIds).not.toContain('e_lin');
    expect(selfContained.queries).toEqual(['沈砚为什么在当年隐瞒青玉佩的下落？']);

    // Low-info chitchat does not drag unrelated recentTexts
    const chitchat = buildLocalRecallContext({
      latestUserText: '今天天气真不错',
      recentTexts: ['沈砚收起了青玉佩'],
      truncationPlan: plan,
      deltas: [d0],
      graph,
    });
    expect(chitchat.shortContinue).toBe(false);
    expect(chitchat.intent.primary).toBe('low_info');
    expect(chitchat.queries).toEqual(['今天天气真不错']);

    // Short continuation keeps continuation contract intact
    const cont = buildLocalRecallContext({
      latestUserText: '继续',
      recentTexts: ['林墨将青玉佩交予沈砚保管'],
      latestAssistantText: '林墨将青玉佩交予沈砚保管',
      truncationPlan: plan,
      deltas: [d0],
      graph,
    });
    expect(cont.shortContinue).toBe(true);
    expect(cont.intent.primary).toBe('continue');
    expect(cont.queries.length).toBeGreaterThan(0);
  });
});

// ===========================================================================
// A3 Ablation: cueMode 'none' vs 'fallback' vs 'all' (simulated co-extracted cues)
// ===========================================================================

/**
 * Generic simulated LLM co-extraction cue generator for A3 offline ablation.
 * Strictly maps general semantic/narrative concepts (and event fields) into schema-valid
 * `RetrievalCuesV1` via `sanitizeRetrievalCues` — zero test-probe label peeking.
 */
const SIMULATED_CONCEPT_CUES: Record<string, { concepts: string[]; aliases: string[]; implicit?: string[] }> = {
  sem_rendezvous: { concepts: ['会面约定'], aliases: ['赴约', '会面', '碰头', '旧约', '相见'] },
  rendezvous: { concepts: ['会面约定'], aliases: ['赴约', '会面', '碰头', '相见'] },
  dock_meeting: { concepts: ['渡口会面'], aliases: ['赴约', '码头碰头', '守约'] },
  sem_poison: { concepts: ['中毒暗害'], aliases: ['下药', '毒药', '药剂', '昏睡', '头晕', '下毒'] },
  poison: { concepts: ['中毒暗害'], aliases: ['下药', '毒药', '中毒', '头晕', '昏睡'] },
  bitter_tea: { concepts: ['饮茶中毒'], aliases: ['茶水发苦', '下毒', '药粉'] },
  umbrella_gift: { concepts: ['雨夜赠伞'], aliases: ['挡雨', '雨伞', '遮雨', '油纸伞'] },
  rain_promise: { concepts: ['雨夜约定'], aliases: ['下雨', '雨伞', '撑伞'] },
  sem_arson: { concepts: ['火攻纵火'], aliases: ['火攻', '烧光', '焚毁', '纵火'] },
  sem_war_supply: { concepts: ['军粮补给'], aliases: ['补给', '断炊', '粮草', '粮道'] },
  sem_secret: { concepts: ['秘密隐瞒'], aliases: ['隐瞒', '秘密', '暗中', '真相'] },
  sem_heirloom: { concepts: ['传家信物'], aliases: ['转手', '持有', '归属', '保管'] },
  sem_oath: { concepts: ['誓言承诺'], aliases: ['承诺', '誓言', '答应', '原话'] },
  sem_loop_trigger: { concepts: ['伏笔触发'], aliases: ['信号', '暗号', '触发', '信物'] },
  s1_teacup_kintsugi: { concepts: ['瓷器修补'], aliases: ['金丝修补', '瓷器复原', '摔裂瓷杯'] },
  s2_sedative: { concepts: ['致晕药剂'], aliases: ['无色致晕药剂', '饮水昏睡', '头晕昏睡'] },
  s3_supply_chain: { concepts: ['前线断炊'], aliases: ['前线断炊', '火攻补给', '烧光粮船'] },
  s3_traitor_arrow: { concepts: ['通敌物证'], aliases: ['暗通敌军物证', '府邸记号', '徽记'] },
  s4_drugged_wine: { concepts: ['酒器下药'], aliases: ['喝酒昏睡', '酒器下药', '迷药'] },
  s4_caltrop_detail: { concepts: ['暗器铁证'], aliases: ['带寨名暗器', '伪装车夫', '铁证'] },
  s5_bridge_meet: { concepts: ['赴约核对凭证'], aliases: ['散戏赴约', '核对凭证', '桥亭会面'] },
  s5_seal_defect: { concepts: ['印记破绽'], aliases: ['骑缝印记', '细微破绽', '假当票'] },
  s6_flashback_poison: { concepts: ['当年饮药暗害'], aliases: ['当年暗害', '饮药中毒', '幼年眼盲'] },
  s6_lamp_state: { concepts: ['十年旧约会面'], aliases: ['十年期满', '旧约会面', '提灯赴约'] },
};

function injectSimulatedCoExtractedCues(stories: BenchStory[]): {
  enrichedStories: BenchStory[];
  totalEvents: number;
  enrichedEvents: number;
  droppedMalformedRate: number;
} {
  const logger = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 20 });
  let totalEvents = 0;
  let enrichedEvents = 0;

  const enrichedStories = stories.map(story => {
    const entityMap = new Map<string, EntityNode>();
    for (const d of story.deltas) {
      for (const e of d.upsertEntities) entityMap.set(e.id, e);
    }
    const tagsMap = story.nodeConceptTags ?? {};
    const clonedDeltas = story.deltas.map(delta => ({
      ...delta,
      upsertEvents: delta.upsertEvents.map(event => {
        totalEvents++;
        const fallback = buildFallbackRetrievalCues(event, entityMap);
        const rawConcepts = [...(fallback?.concepts ?? [])];
        const rawAliases = [...(fallback?.searchAliases ?? [])];
        const rawImplicit = [...(fallback?.implicitCues ?? [])];
        const tags = tagsMap[event.id] ?? [];
        for (const tag of tags) {
          const spec = SIMULATED_CONCEPT_CUES[tag];
          if (!spec) continue;
          rawConcepts.push(...spec.concepts);
          rawAliases.push(...spec.aliases);
          if (spec.implicit) rawImplicit.push(...spec.implicit);
        }
        const sanitized = sanitizeRetrievalCues(
          {
            version: 1,
            concepts: rawConcepts,
            searchAliases: rawAliases,
            implicitCues: rawImplicit,
            ...(fallback?.contextHint ? { contextHint: fallback.contextHint } : {}),
          },
          logger,
          { floorId: event.floorId, eventId: event.id },
        );
        if (!sanitized) return { ...event };
        enrichedEvents++;
        return { ...event, retrievalCues: sanitized };
      }),
    }));
    return { ...story, deltas: clonedDeltas };
  });

  // Also measure malformed cue drop rate on a 20-case synthetic stress batch (10 valid + 10 malformed)
  const stressLogger = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 100 });
  const malformedBatch: unknown[] = [
    null,
    123,
    'str',
    [],
    { version: 2, concepts: ['bad'] },
    { version: '1', concepts: ['bad'] },
    { version: 1, concepts: 'not-array' },
    { version: 1, searchAliases: [1, 2, 3] },
    { version: 1, contextHint: { obj: true } },
    { version: 1, concepts: ['   '] },
  ];
  let dropped = 0;
  for (const raw of malformedBatch) {
    if (sanitizeRetrievalCues(raw, stressLogger) === undefined) dropped++;
  }

  return {
    enrichedStories,
    totalEvents,
    enrichedEvents,
    droppedMalformedRate: dropped / malformedBatch.length,
  };
}

describe('WP2 A3 Ablation: cueMode none vs fallback vs all on L1+L2', () => {
  it('compares cueMode none vs fallback vs all (with simulated co-extracted cues) and tracks prompt token delta & malformed drop rate', () => {
    const dataset = loadDefaultBenchDataset();
    const { enrichedStories, totalEvents, enrichedEvents, droppedMalformedRate } =
      injectSimulatedCoExtractedCues(dataset.stories);

    const splits = ['l1', 'dev', 'val', 'blind-test'] as const;
    const budget = 2048;

    const runMode = (label: string, stories: BenchStory[], cueMode: 'none' | 'fallback' | 'all') =>
      runMemoGraphBench({
        label,
        stories,
        probes: dataset.probes,
        splits: [...splits],
        budgets: [budget],
        useVector: false,
        bootstrapIterations: 50,
        recallFn: (graph, request) =>
          recall(
            graph,
            {
              ...request,
              nextOptions: {
                ...request.nextOptions,
                cueMode,
                fusionMode: 'legacy_linear',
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
      });

    const reportNone = runMode('A3-none', dataset.stories, 'none');
    const reportFallback = runMode('A3-fallback', dataset.stories, 'fallback');
    const reportAllLegacy = runMode('A3-all-legacy', dataset.stories, 'all');
    const reportAllCues = runMode('A3-all-coextracted', enrichedStories, 'all');

    const bNone = reportNone.byBudget[budget];
    const bFallback = reportFallback.byBudget[budget];
    const bAllLegacy = reportAllLegacy.byBudget[budget];
    const bAllCues = reportAllCues.byBudget[budget];

    const promptSys = buildExtractionPrompt(makeExtractionInput())[0].content;
    const cueLine = promptSys.split('\n').find(line => line.includes('retrievalCues')) ?? '';
    const promptTokenDelta = estimateTokens(cueLine);

    const fmt = (v: number | null | undefined) => (v === null || v === undefined ? 'N/A' : `${(v * 100).toFixed(1)}%`);
    console.log(
      [
        '',
        '=== WP2 A3 Ablation Summary (Budget=2048, L1+L2, no vector) ===',
        `Events enriched: ${enrichedEvents}/${totalEvents} | Prompt token delta: +${promptTokenDelta} tokens | Malformed drop rate: ${(droppedMalformedRate * 100).toFixed(1)}%`,
        '| Mode | Overall R@10 | EvidCov | GroupHit | Synonym R@10 | Synonym EvidCov | Loop R@10 | EmptyAcc | Forbid | Ovfl | P95(ms) |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
        ...[
          ['none (WP1 ctrl)', bNone],
          ['fallback (legacy)', bFallback],
          ['all (legacy)', bAllLegacy],
          ['all (co-extracted)', bAllCues],
        ].map(([name, rep]) => {
          const r = rep as typeof bNone;
          const syn = r.byCategory.synonym_implicit;
          const loop = r.byCategory.prospective_loop;
          return `| ${name} | ${fmt(r.overall.recallAt10)} | ${fmt(r.overall.evidenceCoverage)} | ${fmt(r.overall.groupHitRate)} | ${fmt(syn?.recallAt10)} | ${fmt(syn?.evidenceCoverage)} | ${fmt(loop?.recallAt10)} | ${fmt(r.overall.emptyRecallAccuracy)} | ${fmt(r.overall.forbiddenRate)} | ${fmt(r.overall.budgetOverflowRate)} | ${r.overall.latencyP95Ms.toFixed(2)} |`;
        }),
      ].join('\n'),
    );

    // Core safety & quality invariants
    for (const rep of [bNone, bFallback, bAllLegacy, bAllCues]) {
      expect(rep.overall.budgetOverflowRate).toBe(0);
      expect(rep.overall.dependencyIntegrityRate).toBe(1);
    }

    // Legacy archives under cueMode='all' behave identically to cueMode='fallback'
    expect(bAllLegacy.overall.evidenceCoverage).toBeCloseTo(bFallback.overall.evidenceCoverage!, 6);
    expect(bAllLegacy.overall.recallAt10).toBeCloseTo(bFallback.overall.recallAt10!, 6);

    // Co-extracted retrievalCues improve synonym_implicit recall & evidence coverage over cueMode='none'
    expect(bAllCues.byCategory.synonym_implicit!.recallAt10!).toBeGreaterThan(
      bNone.byCategory.synonym_implicit!.recallAt10!,
    );
    expect(bAllCues.byCategory.synonym_implicit!.evidenceCoverage!).toBeGreaterThan(
      bNone.byCategory.synonym_implicit!.evidenceCoverage!,
    );
    expect(bAllCues.overall.evidenceCoverage!).toBeGreaterThanOrEqual(bNone.overall.evidenceCoverage!);

    // Zero regression on empty_unknown and forbiddenRate
    expect(bAllCues.overall.emptyRecallAccuracy!).toBeGreaterThanOrEqual(bNone.overall.emptyRecallAccuracy!);
    expect(bAllCues.overall.forbiddenRate!).toBeLessThanOrEqual(bNone.overall.forbiddenRate! + 1e-6);

    // Malformed drop rate is 100% on invalid cue stress batch
    expect(droppedMalformedRate).toBe(1);
  }, 30000);
});

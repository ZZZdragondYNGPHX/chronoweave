import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BM25FIndex } from '../src/core/bm25f';
import { DevLogger } from '../src/core/devLogger';
import { hashText } from '../src/core/hash';
import { projectGraph } from '../src/core/ledger';
import { applyMemoryMode, detectMemoryMode, MEMORY_MODE_DESCRIPTORS } from '../src/core/memoryMode';
import * as ppr from '../src/core/ppr';
import { prepareRecallCandidates, recall, selectRerankCandidates } from '../src/core/recall';
import { selectDecisionCandidates } from '../src/core/recallDecider';
import { clearRetrievalIndexCache } from '../src/core/retrievalIndex';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { estimateTokens } from '../src/core/wireEncoder';
import { EmbeddingClient, LlmClient, RerankClient } from '../src/core/llmClient';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type ChatMessage, type StContext } from '../src/st/hostBridge';
import type { EntityNode, EventNode, FloorDelta } from '../src/types/graph';
import { createEmptyManualOverrides } from '../src/types/graph';
import type { RecallDecisionResult, RecallRequest, RecallSnapshot } from '../src/types/recall';
import {
  createDefaultEmbeddingPreset,
  createDefaultLlmPreset,
  createDefaultRerankPreset,
  createDefaultSettings,
  type MemoGraphSettings,
} from '../src/types/settings';
import { buildL1Fixture } from './bench/fixtures/l1Deterministic';
import { buildL2Fixture } from './bench/fixtures/l2SyntheticStories';
import {
  formatBenchReport,
  formatScaleBenchReport,
  runMemoGraphBench,
  runScaleBench,
} from './bench/runner';
import { TASK_CATEGORIES, TASK_CATEGORY_LABELS, type BenchRecallContext, type BenchReport } from './bench/types';

const SILENT_LOGGER = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 20 });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEntity(id: string, name: string, floorId = 0, aliases: string[] = []): EntityNode {
  return {
    id,
    name,
    kind: 'character',
    aliases,
    summary: `${name}的核心背景`,
    firstFloor: floorId,
    lastFloor: floorId,
  };
}

function makeEvent(
  id: string,
  floorId: number,
  atom: string,
  extra: Partial<EventNode> = {},
): EventNode {
  return {
    id,
    floorId,
    swipeId: 0,
    modality: 'FACT',
    actorIds: ['e_lin'],
    targetIds: [],
    atom,
    verbatimQuotes: [],
    salience: 0.85,
    ...extra,
  };
}

function makeDelta(
  chatId: string,
  floorId: number,
  prose: string,
  overrides: Partial<FloorDelta> = {},
): FloorDelta {
  const swipeId = overrides.swipeId ?? 0;
  return {
    key: `${chatId}::${floorId}::${swipeId}`,
    chatId,
    floorId,
    swipeId,
    inputHash: `in-${floorId}-${swipeId}`,
    proseHash: hashText(prose),
    mvuHash: '',
    extractedAt: 1000 + floorId,
    status: 'ok',
    upsertEntities: [],
    upsertEvents: [],
    upsertEdges: [],
    evidenceSpans: [],
    invalidateEdgeIds: [],
    resolveLoopIds: [],
    ...overrides,
  };
}

async function createRuntimeHarness(options: {
  chatId?: string;
  messages?: ChatMessage[];
  deltas?: FloorDelta[];
  savedSettings?: Partial<MemoGraphSettings>;
} = {}) {
  const rawChatId = options.chatId ?? 'wp8-room';
  const accountChatId = `default::chat::${rawChatId}`;
  const messages: ChatMessage[] = options.messages ?? [
    { mes: '开场设定：林辞在古董店保管银钥匙。', is_user: false, name: '旁白', swipe_id: 0 },
    { mes: '林辞把青铜密函锁进了书房暗格，约定三日后在老码头会面。', is_user: false, name: '林辞', swipe_id: 0 },
    { mes: '赵三以为密函还在茶楼账房里。', is_user: false, name: '赵三', swipe_id: 0 },
    { mes: '次日清晨街市平稳无事。', is_user: false, name: '旁白', swipe_id: 0 },
    { mes: '林辞来到老码头，准备查验银钥匙与密函。', is_user: true, name: '用户', swipe_id: 0 },
  ];

  const baseSettings = createDefaultSettings();
  baseSettings.developer.mirrorToConsole = false;
  baseSettings.truncation.mode = 'interceptor';
  baseSettings.truncation.keepRecentFloors = 1;
  baseSettings.truncation.alwaysKeepFloor0 = false;
  baseSettings.budget.bridgeMaxFloors = 1;
  const memographSettings = options.savedSettings
    ? ({ ...baseSettings, ...options.savedSettings } as Partial<MemoGraphSettings>)
    : baseSettings;

  const events = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = {
    chatId: rawChatId,
    chat: messages,
    extensionSettings: { memograph: memographSettings as MemoGraphSettings },
    setExtensionPrompt: vi.fn(),
    saveSettingsDebounced: vi.fn(),
    chatMetadata: {},
    eventSource: {
      on: (name, fn) => { events.set(name, fn); },
      off: (name) => { events.delete(name); },
    },
  };
  vi.stubGlobal('SillyTavern', { getContext: () => context });

  const storage = new GraphStorage(`wp8-db-${Math.random().toString(36).slice(2)}`, new IDBFactory());
  if (options.deltas?.length) {
    await storage.saveDeltas(options.deltas);
  }
  const host = new HostBridge();
  const controller = new MemoGraphRuntimeController(host, storage);
  await controller.ready;

  return {
    rawChatId,
    chatId: accountChatId,
    context,
    events,
    host,
    storage,
    controller,
    finish: async () => {
      controller.dispose();
      await storage.close();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearRetrievalIndexCache();
});

describe('WP8 runtime integration, caching, compatibility, and degradation', () => {
  it('defaults to Next engine, normalizes legacy settings missing retrieval.engine, and preserves engine across memory modes', async () => {
    const legacySaved = createDefaultSettings() as unknown as Record<string, unknown>;
    const legacyRetrieval = { ...(legacySaved.retrieval as Record<string, unknown>) };
    delete legacyRetrieval.engine;
    legacySaved.retrieval = legacyRetrieval;

    const f = await createRuntimeHarness({ savedSettings: legacySaved as Partial<MemoGraphSettings> });
    try {
      expect(f.controller.getState().settings.retrieval.engine).toBe('next');
      expect(MEMORY_MODE_DESCRIPTORS.find((d) => d.id === 'fast_local')?.summary).toContain('BM25F');

      // Switch to legacy fallback and confirm applyMemoryMode preserves retrieval.engine
      await f.controller.updateSettings((s) => ({ ...s, retrieval: { ...s.retrieval, engine: 'legacy' } }));
      expect(f.controller.getState().settings.retrieval.engine).toBe('legacy');
      const applied = applyMemoryMode(f.controller.getState().settings, 'fast_local');
      expect(applied.settings.retrieval.engine).toBe('legacy');
      expect(detectMemoryMode(applied.settings)).toBe('fast_local');
    } finally {
      await f.finish();
    }
  });

  it('reuses historical projection & retrieval index cache on warm recalls and invalidates on edit, swipe, override, and chat switch', async () => {
    const chatId = 'default::chat::wp8-cache';
    const d0 = makeDelta(chatId, 0, '开场设定：林辞在古董店保管银钥匙。', {
      upsertEntities: [makeEntity('e_lin', '林辞', 0, ['林老板'])],
      upsertEvents: [
        makeEvent('ev_key', 0, '林辞在古董店保管银钥匙', {
          retrievalCues: { version: 1, concepts: ['物品交接'], searchAliases: ['银钥'] },
        }),
      ],
    });
    const d1 = makeDelta(chatId, 1, '林辞把青铜密函锁进了书房暗格，约定三日后在老码头会面。', {
      upsertEvents: [
        makeEvent('ev_letter', 1, '林辞把青铜密函锁进书房暗格并约定三日后老码头会面', {
          openLoop: { id: 'lp_dock', description: '老码头会面', triggerCondition: '抵达老码头赴约', status: 'open' },
        }),
      ],
    });
    const d1Swipe1 = makeDelta(chatId, 1, '分支二：林辞把密函烧毁在庭院火盆。', {
      swipeId: 1,
      upsertEvents: [makeEvent('ev_burn', 1, '林辞把密函烧毁在庭院火盆', { swipeId: 1 })],
    });
    const d2 = makeDelta(chatId, 2, '赵三以为密函还在茶楼账房里。', {
      upsertEntities: [makeEntity('e_zhao', '赵三', 2)],
      upsertEvents: [makeEvent('ev_zhao', 2, '赵三误以为密函仍在茶楼账房', { actorIds: ['e_zhao'] })],
    });
    const d3 = makeDelta(chatId, 3, '次日清晨街市平稳无事。', {
      upsertEvents: [makeEvent('ev_calm', 3, '次日清晨街市平稳无事')],
    });

    const f = await createRuntimeHarness({ chatId: 'wp8-cache', deltas: [d0, d1, d1Swipe1, d2, d3] });
    try {
      // Cold recall (Next engine)
      const cold = (await f.controller.runRecallPreview('林辞把青铜密函藏在哪里？'))!;
      expect(cold.diagnostics?.engine).toBe('next');
      expect(cold.diagnostics?.indexCacheHit).toBe(false);
      expect(cold.diagnostics?.totalMs).toBeGreaterThanOrEqual(0);
      expect(cold.intent?.primary).toBe('state');
      expect(cold.intent?.kinds).toContain('fact');
      expect(cold.activeChannels).toContain('bm25f');
      expect(cold.activatedEventIds).toContain('ev_letter');
      expect(cold.wireText).toContain('青铜密函');

      // Warm consecutive recall -> hits cached historical ProjectedGraph AND RetrievalIndex WeakMap
      const warm = (await f.controller.runRecallPreview('老码头赴约的约定是什么？'))!;
      expect(warm.diagnostics?.engine).toBe('next');
      expect(warm.diagnostics?.indexCacheHit).toBe(true);
      expect(warm.activatedEventIds).toContain('ev_letter');

      // generateInterceptor also hits warm cache and injects memory without mutating host.chat
      const originalSnapshot = structuredClone(f.context.chat!);
      const sendCopy = structuredClone(f.context.chat!);
      await f.controller.generateInterceptor(sendCopy);
      const genSnap = f.controller.getState().lastRecall!;
      expect(genSnap.diagnostics?.engine).toBe('next');
      expect(genSnap.diagnostics?.indexCacheHit).toBe(true);
      expect(genSnap.wireText).toContain('银钥匙');
      expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', genSnap.wireText, 1, 1, false, 0);
      expect(sendCopy.length).toBeLessThan(originalSnapshot.length);
      expect(f.context.chat).toEqual(originalSnapshot);

      // Manual override invalidates historical graph cache
      await f.controller.applyManualOverride({
        type: 'patch_event',
        eventId: 'ev_key',
        patch: { atom: '林辞在古董店保管黄金怀表' },
      });
      const afterOverride = (await f.controller.runRecallPreview('林辞保管的黄金怀表'))!;
      expect(afterOverride.diagnostics?.indexCacheHit).toBe(false);
      expect(afterOverride.wireText).toContain('黄金怀表');

      // Swipe switch invalidates cache and isolates old swipe facts
      f.context.chat![1].mes = '分支二：林辞把密函烧毁在庭院火盆。';
      f.context.chat![1].swipe_id = 1;
      const afterSwipe = (await f.controller.runRecallPreview('密函在庭院火盆怎么了？'))!;
      expect(afterSwipe.diagnostics?.indexCacheHit).toBe(false);
      expect(afterSwipe.wireText).toContain('烧毁在庭院火盆');
      expect(afterSwipe.wireText).not.toContain('书房暗格');

      // Chat switch clears historical graph cache
      f.context.chatId = 'wp8-other-room';
      f.events.get('CHAT_CHANGED')?.();
      expect((f.controller as unknown as { historicalGraphCache: Map<string, unknown> }).historicalGraphCache.size).toBe(0);
    } finally {
      await f.finish();
    }
  });

  it('executes zero outbound network requests during recall when all optional models are disabled', async () => {
    const chatId = 'default::chat::wp8-zero-net';
    const d0 = makeDelta(chatId, 0, '开场设定：林辞在古董店保管银钥匙。', {
      upsertEntities: [makeEntity('e_lin', '林辞', 0)],
      upsertEvents: [makeEvent('ev_key', 0, '林辞在古董店保管银钥匙')],
    });
    const f = await createRuntimeHarness({ chatId: 'wp8-zero-net', deltas: [d0] });
    try {
      const fetchSpy = vi.fn(() => {
        throw new Error('Forbidden network call during local recall');
      });
      vi.stubGlobal('fetch', fetchSpy);

      const snap = (await f.controller.runRecallPreview('林辞的银钥匙在哪？'))!;
      expect(snap.diagnostics?.engine).toBe('next');
      expect(snap.wireText).toContain('银钥匙');
      expect(snap.usedEmbedding).toBe(false);
      expect(snap.usedQueryRewrite).toBe(false);
      expect(snap.usedRerank).toBe(false);
      expect(snap.usedDecision).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await f.finish();
    }
  });

  it('scores Next BM25F and directed PPR once through Rerank + budget contraction and degrades cleanly on embedding storage UnknownError', async () => {
    const chatId = 'default::chat::wp8-next-invariants';
    const deltas = [
      makeDelta(chatId, 0, '开场设定：林辞在古董店保管银钥匙。', {
        upsertEntities: [makeEntity('e_lin', '林辞', 0)],
        upsertEvents: [makeEvent('ev_key', 0, '林辞在古董店保管银钥匙')],
      }),
      makeDelta(chatId, 1, '林辞把青铜密函锁进了书房暗格，约定三日后在老码头会面。', {
        upsertEvents: [makeEvent('ev_letter', 1, '林辞把青铜密函锁进书房暗格')],
      }),
      makeDelta(chatId, 2, '赵三以为密函还在茶楼账房里。', {
        upsertEvents: [makeEvent('ev_zhao', 2, '赵三以为密函还在茶楼账房')],
      }),
      makeDelta(chatId, 3, '次日清晨街市平稳无事。', {
        upsertEvents: [makeEvent('ev_calm', 3, '次日清晨街市平稳无事')],
      }),
    ];
    const f = await createRuntimeHarness({ chatId: 'wp8-next-invariants', deltas });
    try {
      const rerankPreset = createDefaultRerankPreset();
      await f.controller.updateSettings((s) => ({
        ...s,
        rerankPresets: [rerankPreset],
        activeRerankPresetId: rerankPreset.id,
        budget: { ...s.budget, totalTokens: 600, bridgeMaxFloors: 1 },
      }));

      const rerankSpy = vi.spyOn(RerankClient.prototype, 'rerank').mockImplementation(
        async (_preset, _query, docs) => docs.map((_, index) => ({ index, relevanceScore: 0.9 })),
      );
      const countSpy = vi.spyOn(f.host, 'countTokens')
        .mockImplementation(async (text) => estimateTokens(text))
        .mockResolvedValueOnce(1200)
        .mockResolvedValueOnce(1200);
      const directedPprSpy = vi.spyOn(ppr, 'directedPersonalizedPageRank');
      const bm25fSearchSpy = vi.spyOn(BM25FIndex.prototype, 'search');

      const snap = (await f.controller.runRecallPreview('林辞的银钥匙与青铜密函'))!;
      expect(snap.diagnostics?.engine).toBe('next');
      expect(snap.usedRerank).toBe(true);
      expect(rerankSpy).toHaveBeenCalledOnce();
      expect(directedPprSpy).toHaveBeenCalledOnce();
      expect(countSpy.mock.calls.length).toBeGreaterThan(1);
      expect(snap.tokenUsage.totalUsed).toBeLessThanOrEqual(600);
      const bm25CallsForSinglePrep = bm25fSearchSpy.mock.calls.length;
      expect(bm25CallsForSinglePrep).toBeGreaterThan(0);

      // Embedding storage UnknownError degrades gracefully under default Next engine
      const embPreset = createDefaultEmbeddingPreset();
      await f.controller.updateSettings((s) => ({
        ...s,
        activeRerankPresetId: null,
        embeddingPresets: [embPreset],
        activeEmbeddingPresetId: embPreset.id,
      }));
      directedPprSpy.mockClear();
      const vectorsSpy = vi.spyOn(f.storage, 'getEmbeddingsForChat')
        .mockRejectedValueOnce(new DOMException('vectors unavailable', 'UnknownError'));
      const embedSpy = vi.spyOn(f.controller['embeddings'], 'embed');
      const copy = structuredClone(f.context.chat!);
      await expect(f.controller.generateInterceptor(copy)).resolves.toBeUndefined();
      expect(vectorsSpy).toHaveBeenCalledOnce();
      expect(embedSpy).not.toHaveBeenCalled();
      expect(directedPprSpy).toHaveBeenCalledOnce();
      const degraded = f.controller.getState().lastRecall!;
      expect(degraded.diagnostics?.engine).toBe('next');
      expect(degraded.usedEmbedding).toBe(false);
      expect(degraded.wireText).toContain('银钥匙');
    } finally {
      await f.finish();
    }
  });

  it('degrades independently when Query Rewrite, Embedding, Rerank, or Decision fail', async () => {
    const chatId = 'default::chat::wp8-degrade';
    const d0 = makeDelta(chatId, 0, '开场设定：林辞在古董店保管银钥匙。', {
      upsertEntities: [{ ...makeEntity('e_lin', '林辞', 0), embedding: [1, 0] }],
      upsertEvents: [{ ...makeEvent('ev_key', 0, '林辞在古董店保管银钥匙'), embedding: [1, 0] }],
    });
    const f = await createRuntimeHarness({ chatId: 'wp8-degrade', deltas: [d0] });
    try {
      const llm = createDefaultLlmPreset('llm-1');
      const emb = createDefaultEmbeddingPreset('emb-1');
      const rerank = createDefaultRerankPreset('rerank-1');
      await f.controller.updateSettings((s) => ({
        ...s,
        llmPresets: [llm],
        activeExtractPresetId: llm.id,
        embeddingPresets: [emb],
        activeEmbeddingPresetId: emb.id,
        rerankPresets: [rerank],
        activeRerankPresetId: rerank.id,
        retrieval: {
          ...s.retrieval,
          engine: 'next',
          queryRewriteEnabled: true,
          decisionEnabled: true,
        },
      }));

      // All 4 optional remote models reject independently
      vi.spyOn(LlmClient.prototype, 'complete').mockRejectedValue(new Error('LLM timeout'));
      vi.spyOn(EmbeddingClient.prototype, 'embed').mockRejectedValue(new Error('Embed 503'));
      vi.spyOn(RerankClient.prototype, 'rerank').mockRejectedValue(new Error('Rerank 502'));

      const snap = (await f.controller.runRecallPreview('林辞的银钥匙'))!;
      expect(snap.diagnostics?.engine).toBe('next');
      expect(snap.usedQueryRewrite).toBe(false);
      expect(snap.usedEmbedding).toBe(false);
      expect(snap.usedRerank).toBe(false);
      expect(snap.usedDecision).toBe(false);
      expect(snap.activatedEventIds).toContain('ev_key');
      expect(snap.wireText).toContain('银钥匙');
      expect(f.controller.getState().toasts.some((t) => t.message.includes('Query 重写不可用'))).toBe(true);
      expect(f.controller.getState().toasts.some((t) => t.message.includes('Embedding 不可用'))).toBe(true);
      expect(f.controller.getState().toasts.some((t) => t.message.includes('Rerank 不可用'))).toBe(true);
      expect(f.controller.getState().toasts.some((t) => t.message.includes('Recall Decision 不可用'))).toBe(true);
    } finally {
      await f.finish();
    }
  });

  it('protects lastRecall against stale concurrent recall requests and supports engine=legacy fallback switch', async () => {
    const chatId = 'default::chat::wp8-race';
    const d0 = makeDelta(chatId, 0, '开场设定：林辞在古董店保管银钥匙。', {
      upsertEntities: [makeEntity('e_lin', '林辞', 0)],
      upsertEvents: [makeEvent('ev_key', 0, '林辞在古董店保管银钥匙')],
    });
    const d1 = makeDelta(chatId, 1, '林辞把青铜密函锁进了书房暗格，约定三日后在老码头会面。', {
      upsertEvents: [makeEvent('ev_letter', 1, '林辞把青铜密函锁进书房暗格')],
    });
    const f = await createRuntimeHarness({ chatId: 'wp8-race', deltas: [d0, d1] });
    try {
      const llm = createDefaultLlmPreset('llm-race');
      await f.controller.updateSettings((s) => ({
        ...s,
        llmPresets: [llm],
        activeExtractPresetId: llm.id,
        retrieval: { ...s.retrieval, engine: 'next', queryRewriteEnabled: true },
      }));

      const firstGate = deferred<string>();
      const completeSpy = vi.spyOn(f.controller['llm'], 'complete')
        .mockImplementationOnce(async () => firstGate.promise)
        .mockImplementationOnce(async () => '{"queries":["青铜密函"],"entityIds":[],"loopIds":[]}');

      const slowReq = f.controller.runRecallPreview('银钥匙');
      await vi.waitFor(() => expect(completeSpy).toHaveBeenCalledTimes(1));

      // Second preview cancels the first preview lane
      const fastResult = (await f.controller.runRecallPreview('青铜密函'))!;
      expect(fastResult.wireText).toContain('青铜密函');

      // Late resolution of first request must not pollute lastRecall
      firstGate.resolve('{"queries":["银钥匙"],"entityIds":[],"loopIds":[]}');
      expect(await slowReq).toBeNull();
      expect(f.controller.getState().lastRecall?.id).toBe(fastResult.id);

      // Legacy fallback switch works cleanly
      await f.controller.updateSettings((s) => ({
        ...s,
        retrieval: { ...s.retrieval, engine: 'legacy', queryRewriteEnabled: false },
      }));
      const legacySnap = (await f.controller.runRecallPreview('林辞 银钥匙'))!;
      expect(legacySnap.diagnostics?.engine).toBe('legacy');
      expect(legacySnap.wireText).toContain('银钥匙');
    } finally {
      await f.finish();
    }
  });

  it('round-trips legacy (without retrievalCues) and next (with retrievalCues) backups without upgrading IDB v2 and enforces snapshot caps', async () => {
    const dbName = `wp8-storage-${Math.random().toString(36).slice(2)}`;
    const storage = new GraphStorage(dbName, new IDBFactory());
    try {
      // 1. Legacy bundle without retrievalCues imports & projects cleanly
      const legacyBundle = JSON.stringify({
        version: 1,
        exportedAt: 1700000000000,
        chatId: 'legacy-chat',
        deltas: [
          makeDelta('legacy-chat', 0, '旧档正文', {
            upsertEntities: [makeEntity('e1', '顾明', 0)],
            upsertEvents: [makeEvent('ev_old', 0, '顾明藏起青铜符印', { actorIds: ['e1'] })],
          }),
        ],
        manualOverrides: createEmptyManualOverrides(),
      });
      expect(parseExportBundle(legacyBundle).deltas[0].upsertEvents[0].retrievalCues).toBeUndefined();
      await storage.importJson(legacyBundle, 'target-legacy');
      const legacyDeltas = await storage.getDeltas('target-legacy');
      expect(legacyDeltas).toHaveLength(1);
      expect(legacyDeltas[0].upsertEvents[0].atom).toBe('顾明藏起青铜符印');

      // Verify IDB schema stays at version 2 (no v3 migration required)
      const db = await (storage as unknown as { open: () => Promise<IDBDatabase> }).open();
      expect(db.version).toBe(2);

      // 2. Next bundle WITH retrievalCues (including lockedSnapshots) round-trips intact
      const cuesEvent = makeEvent('ev_new', 0, '沈辞在书房留下暗号', {
        actorIds: ['e2'],
        retrievalCues: {
          version: 1,
          concepts: ['信物暗号'],
          searchAliases: ['密语'],
          implicitCues: ['书房暗格'],
          contextHint: '沈辞留下的联络暗号',
        },
      });
      await storage.saveDelta(makeDelta('next-chat', 0, '新档正文', {
        upsertEntities: [makeEntity('e2', '沈辞', 0)],
        upsertEvents: [cuesEvent],
      }));
      const exported = await storage.exportJson('next-chat');
      const parsed = parseExportBundle(exported);
      expect(parsed.deltas[0].upsertEvents[0].retrievalCues).toEqual(cuesEvent.retrievalCues);
      await storage.importJson(exported, 'reimported-next');
      const reimported = await storage.getDeltas('reimported-next');
      expect(reimported[0].upsertEvents[0].retrievalCues).toEqual(cuesEvent.retrievalCues);

      // 3. Snapshot limits: <=3 recalls per chat, seedScores <= 60, excludedItems <= 30
      const bigEvents: EventNode[] = [];
      const bigDeltas: FloorDelta[] = [];
      for (let i = 0; i < 80; i++) {
        const ev = makeEvent(`ev_${i}`, i, `第${i}楼关于银钥匙的记录`, { actorIds: ['e_lin'] });
        bigEvents.push(ev);
        bigDeltas.push(makeDelta('cap-chat', i, `第${i}楼正文`, {
          upsertEntities: i === 0 ? [makeEntity('e_lin', '林辞', 0)] : [],
          upsertEvents: [ev],
        }));
      }
      const bigGraph = projectGraph(
        'cap-chat',
        Array.from({ length: 80 }, (_, floorId) => ({ floorId, swipeId: 0 })),
        bigDeltas,
      );
      for (let k = 0; k < 5; k++) {
        const snap = recall(bigGraph, {
          engine: 'next',
          nextOptions: { asOfFloor: 10, usePmi: false, usePrf: false },
          queryText: `第10楼之前的银钥匙记录 ${k}`,
          recentTexts: [],
          truncationPlan: {
            totalFloors: 80,
            sentFloorIds: [79],
            truncatedFloorIds: Array.from({ length: 79 }, (_, i) => i),
            bridgeFloorIds: [78],
            farTruncatedFloorIds: Array.from({ length: 78 }, (_, i) => i),
            hiddenFloorIds: [],
            alwaysKeptFloor0: false,
          },
          budget: { totalTokens: 1024, bridgeRatio: 0.25, graphRatio: 0.55, quoteRatio: 0.2, bridgeMaxFloors: 1 },
        }, SILENT_LOGGER);
        expect(snap.seedScores.length).toBeLessThanOrEqual(60);
        expect((snap.excludedItems ?? []).length).toBeLessThanOrEqual(30);
        await storage.saveRecall({ ...snap, id: `snap_${k}`, timestamp: 1000 + k });
      }
      const persistedRecalls = await (storage as unknown as {
        readAll: <T>(store: string, chatId: string) => Promise<T[]>;
      }).readAll<RecallSnapshot>('recalls', 'cap-chat');
      expect(persistedRecalls).toHaveLength(3);
      expect(persistedRecalls.every((r) => r.seedScores.length <= 60)).toBe(true);
      expect(persistedRecalls.every((r) => (r.excludedItems ?? []).length <= 30)).toBe(true);
    } finally {
      await storage.close();
    }
  });
});

// =============================================================================
// WP8_BENCH=1: Full A10 / A11 Blind Evaluation + A1–A9 Matrix + L3 Scale Bench
// =============================================================================

function charBigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const chars = Array.from(clean);
  const grams = new Set<string>();
  for (let i = 0; i < chars.length; i++) {
    grams.add(chars[i]);
    if (i + 1 < chars.length) grams.add(chars[i] + chars[i + 1]);
  }
  return grams;
}

function bigramOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const g of a) if (b.has(g)) hits++;
  return hits / Math.min(a.size, b.size);
}

function cosine(a?: ArrayLike<number>, b?: ArrayLike<number>): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/**
 * Deterministic, label-free simulated Rerank for A11 vs M0-Full controlled comparison.
 * Strictly reads query text, candidate document text, and offline embeddings (never gold labels).
 */
function simulateDeterministicRerank(
  context: BenchRecallContext,
  docs: ReadonlyArray<{ id: string; text: string }>,
): Map<string, number> {
  const queryText = [context.probe.query, ...context.probe.recentTexts.slice(-1)].join(' ');
  const qGrams = charBigrams(queryText);
  const qVec = context.request.queryEmbedding;
  const nodeVecs = context.request.nodeEmbeddings;
  const scores = new Map<string, number>();

  for (const doc of docs) {
    const lex = bigramOverlap(qGrams, charBigrams(doc.text));
    const sem = qVec && nodeVecs?.get(doc.id) ? Math.max(0, cosine(qVec, nodeVecs.get(doc.id))) : 0;
    const combined = qVec && nodeVecs?.get(doc.id) ? 0.55 * sem + 0.45 * lex : lex;
    scores.set(doc.id, Number(Math.min(1, Math.max(0, combined)).toFixed(4)));
  }
  return scores;
}

/**
 * Deterministic, label-free simulated Decision judge for A11 vs M0-Full controlled comparison.
 * Operates strictly on `selectDecisionCandidates(..., maxCandidates=30)` with equal call budget
 * for both M0-Full and A11; never accesses `probe.requiredEventIds` or gold labels.
 */
function simulateDeterministicDecision(
  context: BenchRecallContext,
  request: RecallRequest,
  prepared: ReturnType<typeof prepareRecallCandidates>,
): RecallDecisionResult {
  const pool = selectDecisionCandidates(context.graph, request, prepared, 30);
  const queryText = context.probe.query;
  const qGrams = charBigrams(queryText);
  const qVec = request.queryEmbedding;
  const nodeVecs = request.nodeEmbeddings;

  const scoredEvents = pool.events.map((ev) => {
    const text = `${ev.atom} ${ev.actors.join(' ')} ${ev.openLoop?.description ?? ''} ${ev.openLoop?.triggerCondition ?? ''} ${ev.epistemicHint ?? ''}`;
    const lex = bigramOverlap(qGrams, charBigrams(text));
    const sem = qVec && nodeVecs?.get(ev.id) ? Math.max(0, cosine(qVec, nodeVecs.get(ev.id))) : 0;
    const rerank = request.rerankScores?.get(ev.id) ?? 0;
    const loopMatch = ev.openLoop
      ? bigramOverlap(qGrams, charBigrams(`${ev.openLoop.triggerCondition} ${ev.openLoop.description}`))
      : 0;
    const total = (qVec && nodeVecs?.get(ev.id) ? 0.42 * sem : 0) + 0.38 * lex + 0.2 * rerank + 0.25 * loopMatch;
    return { ev, total, loopMatch };
  }).sort((a, b) => b.total - a.total || a.ev.id.localeCompare(b.ev.id));

  const scoredChapters = pool.chapters.map((ch) => {
    const text = `${ch.title} ${ch.summary} ${ch.netStateChanges.join(' ')}`;
    const lex = bigramOverlap(qGrams, charBigrams(text));
    const sem = qVec && nodeVecs?.get(ch.id) ? Math.max(0, cosine(qVec, nodeVecs.get(ch.id))) : 0;
    const total = (qVec && nodeVecs?.get(ch.id) ? 0.5 * sem : 0) + 0.5 * lex;
    return { ch, total };
  }).sort((a, b) => b.total - a.total || a.ch.id.localeCompare(b.ch.id));

  const minEventThreshold = 0.22;
  const selectedEventIds = scoredEvents
    .filter((item) => item.total >= minEventThreshold)
    .slice(0, 8)
    .map((item) => item.ev.id);
  const triggeredLoopIds = scoredEvents
    .filter((item) => item.ev.openLoop && item.loopMatch >= 0.22)
    .slice(0, 3)
    .map((item) => item.ev.id);
  const selectedChapterIds = scoredChapters
    .filter((item) => item.total >= 0.26)
    .slice(0, 2)
    .map((item) => item.ch.id);

  const skipFarRecall = selectedEventIds.length === 0 && selectedChapterIds.length === 0 && triggeredLoopIds.length === 0;
  return {
    skipFarRecall,
    selectedEventIds,
    selectedChapterIds,
    triggeredLoopIds,
    rationale: skipFarRecall ? '无显著相关远期候选，跳过远期注入' : `精选 ${selectedEventIds.length} 事件 / ${selectedChapterIds.length} 章节`,
    latencyMs: 0,
  };
}

function makeFullPipelineRunner(
  engine: 'legacy' | 'next',
  options: { useRerank: boolean; useDecision: boolean; usePerspective?: boolean },
) {
  return (graph: Parameters<typeof recall>[0], request: RecallRequest, context: BenchRecallContext) => {
    const enriched: RecallRequest = {
      ...request,
      engine,
      ...(engine === 'next'
        ? {
            nextOptions: {
              usePmi: false,
              usePrf: false,
              ...(options.usePerspective
                ? { perspective: context.probe.perspective, asOfFloor: context.probe.asOfFloor }
                : {}),
            },
          }
        : {}),
    };
    const prepared = prepareRecallCandidates(graph, enriched);
    let rerankScores: Map<string, number> | undefined;
    let rerankThreshold: number | undefined;
    if (options.useRerank && request.truncationPlan.farTruncatedFloorIds.length > 0) {
      const docs = selectRerankCandidates(graph, enriched, prepared);
      if (docs.length > 0) {
        rerankScores = simulateDeterministicRerank(context, docs);
        rerankThreshold = 0.15;
      }
    }
    let decisionResult: RecallDecisionResult | undefined;
    if (options.useDecision && request.truncationPlan.farTruncatedFloorIds.length > 0) {
      decisionResult = simulateDeterministicDecision(
        context,
        { ...enriched, rerankScores, rerankThreshold },
        prepared,
      );
    }
    return recall(
      graph,
      {
        ...enriched,
        rerankScores,
        rerankThreshold,
        decisionResult,
        decisionAllowSkipRecall: options.useDecision,
      },
      SILENT_LOGGER,
      prepared,
    );
  };
}

function pairedStoryBootstrapDeltaCI(
  baseline: BenchReport,
  candidate: BenchReport,
  budget: number,
  splitFilter?: 'blind-test',
  iterations = 600,
  seed = 20260408,
): { deltaMean: number; lower: number; upper: number; nStories: number; uncertain: boolean } {
  const baseProbes = baseline.byBudget[budget].probes.filter(
    (p) => p.evidenceCoverage !== null && (!splitFilter || p.split === splitFilter),
  );
  const candMap = new Map(
    candidate.byBudget[budget].probes.map((p) => [p.caseId, p.evidenceCoverage]),
  );

  const byStory = new Map<string, number[]>();
  for (const bp of baseProbes) {
    const cv = candMap.get(bp.caseId);
    if (cv === null || cv === undefined) continue;
    const list = byStory.get(bp.storyId) ?? [];
    list.push(cv - bp.evidenceCoverage!);
    byStory.set(bp.storyId, list);
  }
  const stories = [...byStory.keys()].sort();
  const nStories = stories.length;
  const allDiffs = [...byStory.values()].flat();
  const deltaMean = allDiffs.length ? allDiffs.reduce((s, v) => s + v, 0) / allDiffs.length : 0;

  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    let cnt = 0;
    for (let j = 0; j < nStories; j++) {
      const diffs = byStory.get(stories[Math.floor(rand() * nStories)])!;
      for (const d of diffs) {
        sum += d;
        cnt++;
      }
    }
    samples.push(cnt > 0 ? sum / cnt : 0);
  }
  samples.sort((a, b) => a - b);
  const lower = samples[Math.floor(0.025 * (samples.length - 1))] ?? deltaMean;
  const upper = samples[Math.floor(0.975 * (samples.length - 1))] ?? deltaMean;
  return {
    deltaMean,
    lower,
    upper,
    nStories,
    uncertain: nStories < 3 || (lower <= 0 && upper >= 0),
  };
}

const RUN_WP8_BENCH = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.WP8_BENCH === '1';

describe.skipIf(!RUN_WP8_BENCH)('WP8_BENCH: A10 / A11 Blind Evaluation, A1–A9 Matrix, and L3 Scale Paired Benchmark', () => {
  it('runs complete M0 vs A1–A11 evaluation across 512/1024/2048/4096 budgets and paired L3 scale benchmark', () => {
    const l1 = buildL1Fixture();
    const l2 = buildL2Fixture();
    const stories = [...l1.stories, ...l2.stories];
    const probes = [...l1.probes, ...l2.probes];
    const allBudgets = [512, 1024, 2048, 4096];

    // 1. M0 baseline (legacy, no vector)
    const m0 = runMemoGraphBench({
      label: 'M0 (Legacy No-Vector)',
      stories,
      probes,
      budgets: allBudgets,
      useVector: false,
      recallFn: (graph, request) => recall(graph, { ...request, engine: 'legacy' }, SILENT_LOGGER),
    });

    // 2. A10: Full Next No-Vector (all retained WP1-WP7 components, PMI/PRF off, perspective + asOfFloor wired)
    const a10 = runMemoGraphBench({
      label: 'A10 (Next No-Vector)',
      stories,
      probes,
      budgets: allBudgets,
      useVector: false,
      recallFn: (graph, request, ctx) =>
        recall(
          graph,
          {
            ...request,
            engine: 'next',
            nextOptions: {
              usePmi: false,
              usePrf: false,
              perspective: ctx.probe.perspective,
              asOfFloor: ctx.probe.asOfFloor,
            },
          },
          SILENT_LOGGER,
        ),
    });

    // 3. M0-E & A10-E (offline vector only)
    const m0E = runMemoGraphBench({
      label: 'M0-E (Legacy + Vector)',
      stories,
      probes,
      budgets: allBudgets,
      useVector: true,
      recallFn: (graph, request) => recall(graph, { ...request, engine: 'legacy' }, SILENT_LOGGER),
    });

    const a10E = runMemoGraphBench({
      label: 'Next + Vector',
      stories,
      probes,
      budgets: allBudgets,
      useVector: true,
      recallFn: makeFullPipelineRunner('next', { useRerank: false, useDecision: false, usePerspective: true }),
    });

    // 4. Component-wise marginal ablation on top of Next + Vector
    const nextVecRerank = runMemoGraphBench({
      label: 'Next + Vector + Rerank',
      stories,
      probes,
      budgets: [2048],
      useVector: true,
      recallFn: makeFullPipelineRunner('next', { useRerank: true, useDecision: false, usePerspective: true }),
    });

    const m0VecRerank = runMemoGraphBench({
      label: 'M0 + Vector + Rerank',
      stories,
      probes,
      budgets: [2048],
      useVector: true,
      recallFn: makeFullPipelineRunner('legacy', { useRerank: true, useDecision: false }),
    });

    // 5. M0-Full vs A11 (Vector + Rerank + Decision, identical budgets & deterministic judges)
    const m0Full = runMemoGraphBench({
      label: 'M0-Full (Legacy + Vec + Rerank + Decision)',
      stories,
      probes,
      budgets: allBudgets,
      useVector: true,
      recallFn: makeFullPipelineRunner('legacy', { useRerank: true, useDecision: true }),
    });

    const a11 = runMemoGraphBench({
      label: 'A11 (Next + Vec + Rerank + Decision)',
      stories,
      probes,
      budgets: allBudgets,
      useVector: true,
      recallFn: makeFullPipelineRunner('next', { useRerank: true, useDecision: true, usePerspective: true }),
    });

    // 6. Full A1–A9 step-by-step ablation at Budget=2048 & 1024 on exact same HEAD
    const ablateConfigs: Array<{ id: string; desc: string; runner: (g: Parameters<typeof recall>[0], r: RecallRequest, c: BenchRecallContext) => RecallSnapshot }> = [
      {
        id: 'A1',
        desc: 'WP1 Tokenizer + Uniform BM25F (legacy fusion/PPR/wire)',
        runner: (g, r) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            useUniformWeights: true, useEntityChannel: false, cueMode: 'none',
            fusionMode: 'legacy_linear', pprMode: 'legacy', useMmr: false,
            useTemporal: false, useEpistemic: false, useProspective: false,
            useHierarchy: false, budgetMode: 'legacy', usePmi: false, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A2',
        desc: 'WP1 Weighted BM25F + Entity Channel',
        runner: (g, r) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            useUniformWeights: false, useEntityChannel: true, cueMode: 'none',
            fusionMode: 'legacy_linear', pprMode: 'legacy', useMmr: false,
            useTemporal: false, useEpistemic: false, useProspective: false,
            useHierarchy: false, budgetMode: 'legacy', usePmi: false, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A3',
        desc: 'WP2 + Retrieval Cues & Local Intent',
        runner: (g, r) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            cueMode: 'all', fusionMode: 'legacy_linear', pprMode: 'legacy', useMmr: false,
            useTemporal: false, useEpistemic: false, useProspective: false,
            useHierarchy: false, budgetMode: 'legacy', usePmi: false, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A4',
        desc: 'WP3 + Multi-Channel Union & Intent RRF',
        runner: (g, r) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            cueMode: 'all', fusionMode: 'intent_rrf', pprMode: 'legacy', useMmr: false,
            useTemporal: false, useEpistemic: false, useProspective: false,
            useHierarchy: false, budgetMode: 'legacy', usePmi: false, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A5',
        desc: 'WP4 + Directed Relation-Aware PPR',
        runner: (g, r) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            cueMode: 'all', fusionMode: 'intent_rrf', pprMode: 'relation', useMmr: false,
            useTemporal: false, useEpistemic: false, useProspective: false,
            useHierarchy: false, budgetMode: 'legacy', usePmi: false, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A6',
        desc: 'WP4 + Graph-Aware MMR',
        runner: (g, r) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            cueMode: 'all', fusionMode: 'intent_rrf', pprMode: 'relation', useMmr: true,
            useTemporal: false, useEpistemic: false, useProspective: false,
            useHierarchy: false, budgetMode: 'legacy', usePmi: false, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A7-PMI',
        desc: 'WP5 Exp: +PPMI (Default OFF)',
        runner: (g, r) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            cueMode: 'all', fusionMode: 'intent_rrf', pprMode: 'relation', useMmr: true,
            useTemporal: false, useEpistemic: false, useProspective: false,
            useHierarchy: false, budgetMode: 'legacy', usePmi: true, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A7-PRF',
        desc: 'WP5 Exp: +Bounded PRF (Default OFF)',
        runner: (g, r) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            cueMode: 'all', fusionMode: 'intent_rrf', pprMode: 'relation', useMmr: true,
            useTemporal: false, useEpistemic: false, useProspective: false,
            useHierarchy: false, budgetMode: 'legacy', usePmi: false, usePrf: true,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A8',
        desc: 'WP6 + Bi-Temporal, POV Epistemic, Prospective',
        runner: (g, r, c) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            cueMode: 'all', fusionMode: 'intent_rrf', pprMode: 'relation', useMmr: true,
            useTemporal: true, useEpistemic: true, useProspective: true,
            perspective: c.probe.perspective, asOfFloor: c.probe.asOfFloor,
            useHierarchy: false, budgetMode: 'legacy', usePmi: false, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
      {
        id: 'A9',
        desc: 'WP7 + Hierarchy Drill-Down & Marginal Budget',
        runner: (g, r, c) => recall(g, {
          ...r,
          engine: 'next',
          nextOptions: {
            cueMode: 'all', fusionMode: 'intent_rrf', pprMode: 'relation', useMmr: true,
            useTemporal: true, useEpistemic: true, useProspective: true,
            perspective: c.probe.perspective, asOfFloor: c.probe.asOfFloor,
            useHierarchy: true, budgetMode: 'marginal', usePmi: false, usePrf: false,
          },
        }, SILENT_LOGGER),
      },
    ];

    const ablationSummaryLines: string[] = [];
    ablationSummaryLines.push('| Variant | Description | All-2048 R@10 | All-2048 EvidCov | All-2048 GroupHit | All-2048 EmptyAcc | All-2048 Forbid | All-2048 Redund | Blind-2048 EvidCov | Blind-2048 GroupHit | Blind-2048 Forbid | All-1024 EvidCov | P95(ms) |');
    ablationSummaryLines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');

    const fmtPct = (v: number | null | undefined) => (v === null || v === undefined ? 'N/A' : `${(v * 100).toFixed(1)}%`);
    const pushRow = (id: string, desc: string, r: BenchReport) => {
      const b2048 = r.byBudget[2048];
      const b1024 = r.byBudget[1024];
      const o = b2048.overall;
      const blind = b2048.bySplit['blind-test'];
      ablationSummaryLines.push(
        `| ${id} | ${desc} | ${fmtPct(o.recallAt10)} | ${fmtPct(o.evidenceCoverage)} | ${fmtPct(o.groupHitRate)} | ${fmtPct(o.emptyRecallAccuracy)} | ${fmtPct(o.forbiddenRate)} | ${fmtPct(o.redundantRatio)} | ${fmtPct(blind?.evidenceCoverage)} | ${fmtPct(blind?.groupHitRate)} | ${fmtPct(blind?.forbiddenRate)} | ${fmtPct(b1024?.overall.evidenceCoverage)} | ${o.latencyP95Ms.toFixed(2)} |`,
      );
    };

    pushRow('M0', 'Baseline Legacy (No-Vector)', m0);
    for (const cfg of ablateConfigs) {
      const rep = runMemoGraphBench({
        label: cfg.id,
        stories,
        probes,
        budgets: [1024, 2048],
        useVector: false,
        recallFn: cfg.runner,
      });
      pushRow(cfg.id, cfg.desc, rep);
    }
    pushRow('A10', 'Full Next No-Vector (Default)', a10);
    pushRow('M0-E', 'Legacy + Offline Vector', m0E);
    pushRow('A10-E', 'Next + Offline Vector', a10E);
    pushRow('M0+V+R', 'Legacy + Vector + Sim-Rerank', m0VecRerank);
    pushRow('Next+V+R', 'Next + Vector + Sim-Rerank', nextVecRerank);
    pushRow('M0-Full', 'Legacy + Vector + Sim-Rerank + Sim-Decision', m0Full);
    pushRow('A11', 'Next + Vector + Sim-Rerank + Sim-Decision', a11);

    // 7. Paired Bootstrap 95% CI for A10 vs M0 and A11 vs M0-Full
    const a10AllCi = pairedStoryBootstrapDeltaCI(m0, a10, 2048);
    const a10BlindCi = pairedStoryBootstrapDeltaCI(m0, a10, 2048, 'blind-test');
    const a11AllCi = pairedStoryBootstrapDeltaCI(m0Full, a11, 2048);
    const a11BlindCi = pairedStoryBootstrapDeltaCI(m0Full, a11, 2048, 'blind-test');

    // 8. Paired L3 Scale Benchmark (100 / 500 / 1000 / 3000 floors)
    clearRetrievalIndexCache();
    const scaleM0 = runScaleBench(
      [100, 500, 1000, 3000],
      (g, r) => recall(g, { ...r, engine: 'legacy' }, SILENT_LOGGER),
      2048,
      'M0 (Legacy)',
    );
    clearRetrievalIndexCache();
    const scaleNext = runScaleBench(
      [100, 500, 1000, 3000],
      (g, r) => recall(g, { ...r, engine: 'next', nextOptions: { usePmi: false, usePrf: false } }, SILENT_LOGGER),
      2048,
      'A10 (Next)',
    );

    // Print structured report for final-report.md transcription
    console.info('\n=== WP8 ABLATION MATRIX (M0 vs A1–A11) ===\n' + ablationSummaryLines.join('\n'));
    console.info('\n=== M0 FULL REPORT ===\n' + formatBenchReport(m0));
    console.info('\n=== A10 FULL REPORT ===\n' + formatBenchReport(a10));
    console.info('\n=== M0-FULL REPORT ===\n' + formatBenchReport(m0Full));
    console.info('\n=== A11 FULL REPORT ===\n' + formatBenchReport(a11));
    console.info('\n=== PAIRED BOOTSTRAP DELTA CIs (Budget=2048) ===');
    console.info(`A10 - M0 (All):        ${(a10AllCi.deltaMean * 100).toFixed(2)}pp 95%CI [${(a10AllCi.lower * 100).toFixed(2)}pp, ${(a10AllCi.upper * 100).toFixed(2)}pp] nStories=${a10AllCi.nStories} uncertain=${a10AllCi.uncertain}`);
    console.info(`A10 - M0 (blind-test): ${(a10BlindCi.deltaMean * 100).toFixed(2)}pp 95%CI [${(a10BlindCi.lower * 100).toFixed(2)}pp, ${(a10BlindCi.upper * 100).toFixed(2)}pp] nStories=${a10BlindCi.nStories} uncertain=${a10BlindCi.uncertain}`);
    console.info(`A11 - M0-Full (All):   ${(a11AllCi.deltaMean * 100).toFixed(2)}pp 95%CI [${(a11AllCi.lower * 100).toFixed(2)}pp, ${(a11AllCi.upper * 100).toFixed(2)}pp] nStories=${a11AllCi.nStories} uncertain=${a11AllCi.uncertain}`);
    console.info(`A11 - M0-Full (blind): ${(a11BlindCi.deltaMean * 100).toFixed(2)}pp 95%CI [${(a11BlindCi.lower * 100).toFixed(2)}pp, ${(a11BlindCi.upper * 100).toFixed(2)}pp] nStories=${a11BlindCi.nStories} uncertain=${a11BlindCi.uncertain}`);

    console.info('\n=== A10 vs M0 12-CATEGORY BUCKET COMPARISON (Budget=2048) ===');
    for (const cat of TASK_CATEGORIES) {
      const m = m0.byBudget[2048].byCategory[cat];
      const n = a10.byBudget[2048].byCategory[cat];
      console.info(
        `${cat} (${TASK_CATEGORY_LABELS[cat]}): EvidCov ${fmtPct(m?.evidenceCoverage)} -> ${fmtPct(n?.evidenceCoverage)} | GroupHit ${fmtPct(m?.groupHitRate)} -> ${fmtPct(n?.groupHitRate)} | EmptyAcc ${fmtPct(m?.emptyRecallAccuracy)} -> ${fmtPct(n?.emptyRecallAccuracy)} | Forbid ${fmtPct(m?.forbiddenRate)} -> ${fmtPct(n?.forbiddenRate)}`,
      );
    }

    console.info('\n=== A10 ALL FAILURES (Budget=2048) ===');
    for (const fail of a10.byBudget[2048].failures) {
      console.info(`- ${fail.caseId} [${fail.split}/${fail.category}]: ${fail.reasons.join(', ')}`);
    }

    console.info('\n=== L3 PAIRED SCALE REPORT ===\n' + formatScaleBenchReport(scaleM0) + '\n\n' + formatScaleBenchReport(scaleNext));

    // Hard acceptance assertions (benchmark-and-baseline.md Section 6)
    for (const b of allBudgets) {
      expect(a10.byBudget[b].overall.budgetOverflowRate).toBe(0);
      expect(a10.byBudget[b].overall.dependencyIntegrityRate).toBe(1);
      expect(a11.byBudget[b].overall.budgetOverflowRate).toBe(0);
      expect(a11.byBudget[b].overall.dependencyIntegrityRate).toBe(1);
    }

    // A10 vs M0 blind-test EvidenceCoverage lift >= +5pp
    const m0BlindCov = m0.byBudget[2048].bySplit['blind-test']!.evidenceCoverage!;
    const a10BlindCov = a10.byBudget[2048].bySplit['blind-test']!.evidenceCoverage!;
    expect(a10BlindCov - m0BlindCov).toBeGreaterThanOrEqual(0.05);

    // Zero key-bucket degradation > 2pp on A10 vs M0 at Budget=2048
    for (const cat of ['exact_fact', 'temporal_state', 'epistemic_belief', 'prospective_loop', 'multihop_causal'] as const) {
      const base = m0.byBudget[2048].byCategory[cat]?.evidenceCoverage;
      const next = a10.byBudget[2048].byCategory[cat]?.evidenceCoverage;
      if (base !== null && base !== undefined && next !== null && next !== undefined) {
        expect(next - base, `Key bucket ${cat} must not degrade >2pp`).toBeGreaterThanOrEqual(-0.02);
      }
    }

    // L3 scale: zero budget overflow, and Next warm P95 <= 1.25x M0 at 1000 & 3000 floors
    for (let i = 0; i < scaleNext.points.length; i++) {
      expect(scaleNext.points[i].budgetOverflowCount).toBe(0);
      if (scaleNext.points[i].floors >= 1000) {
        expect(scaleNext.points[i].warmP95Ms).toBeLessThanOrEqual(scaleM0.points[i].warmP95Ms * 1.25);
      }
    }
  }, 120_000);
});

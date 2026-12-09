import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashChatId } from '../src/core/hash';
import { MemoryFileTransport, manifestServerPath, parseManifest, type ChatMetaPayload } from '../src/core/localFileStore';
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

  const storage = new GraphStorage();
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
  it.each([
    { query: '从林辞的视角回忆约定', learnsOnSentFloor: false, allowedLoops: ['public-loop', 'later-loop'] },
    { query: '从林辞和沈墨的视角回忆约定', learnsOnSentFloor: false, allowedLoops: [] },
    { query: '从林辞的视角截至第1楼的约定', learnsOnSentFloor: true, allowedLoops: ['public-loop'] },
    { query: '截至第1楼的约定', learnsOnSentFloor: false, allowedLoops: ['public-loop'] },
    { query: '第2楼到第3楼的约定', learnsOnSentFloor: false, allowedLoops: ['secret-loop', 'later-loop'] },
  ])('crops Query Rewrite inputs before its first LLM request: $query', async ({ query, learnsOnSentFloor, allowedLoops }) => {
    const rawChatId = 'wp8-planner-privacy', chatId = `default::chat::${rawChatId}`;
    const messages = Array.from({ length: 5 }, (_, i) => ({ mes: `历史记录${i}`, is_user: i === 4, name: i === 4 ? '用户' : '旁白', swipe_id: 0 }));
    const loop = (id: string, floor: number, actor: string, description: string, triggerCondition: string) =>
      makeEvent(id, floor, `事件${id}`, { actorIds: [actor], openLoop: { id: `lp-${id}`, description, triggerCondition, status: 'open' } });
    const deltas = [
      makeDelta(chatId, 0, messages[0].mes, { upsertEntities: [makeEntity('e_lin', '林辞'), makeEntity('e_shen', '沈墨')] }),
      makeDelta(chatId, 1, messages[1].mes, { upsertEvents: [loop('public-loop', 1, 'e_lin', '公开约定', '抵达灯会')] }),
      makeDelta(chatId, 2, messages[2].mes, { upsertEvents: [loop('secret-loop', 2, 'e_shen', '私密伏笔紫砂', '密码松柏九七')],
        upsertEdges: [{ id: 'unaware', kind: 'UNAWARE_OF', fromId: 'e_lin', toId: 'secret-loop', label: '不知情',
          sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2, weight: 1 }] }),
      makeDelta(chatId, 3, messages[3].mes, { upsertEntities: [makeEntity('future', '未来实体', 3)],
        upsertEvents: [loop('later-loop', 3, 'e_lin', '后续伏笔', '雨夜抵达')] }),
      makeDelta(chatId, 4, messages[4].mes, learnsOnSentFloor ? {
        invalidateEdgeIds: [{ edgeId: 'unaware', invalidAtFloor: 4 }],
        upsertEdges: [{ id: 'learn', kind: 'KNOWS', fromId: 'e_lin', toId: 'secret-loop', label: '得知',
          sourceFloor: 4, sourceSwipeId: 0, validFromFloor: 4, weight: 1 }],
      } : {}),
    ];
    const f = await createRuntimeHarness({ chatId: rawChatId, messages, deltas });
    try {
      const preset = createDefaultLlmPreset();
      await f.controller.updateSettings(s => ({ ...s, llmPresets: [preset], activeExtractPresetId: preset.id,
        retrieval: { ...s.retrieval, queryRewriteEnabled: true } }));
      const complete = vi.spyOn(f.controller['llm'], 'complete').mockResolvedValue('{"queries":["约定"],"entityIds":[],"loopIds":[]}');
      const snapshot = await f.controller.runRecallPreview(query);
      expect(snapshot).not.toBeNull();
      expect(complete).toHaveBeenCalledOnce();
      const body = JSON.parse(complete.mock.calls[0][1][1].content);
      expect(body.openLoops.map((item: { eventId: string }) => item.eventId).sort()).toEqual([...allowedLoops].sort());
      if (!allowedLoops.includes('secret-loop')) {
        expect(complete.mock.calls[0][1][1].content).not.toContain('私密伏笔紫砂');
        expect(complete.mock.calls[0][1][1].content).not.toContain('密码松柏九七');
      }
      if (query.includes('第1楼')) expect(body.entityRegistry.map((item: { id: string }) => item.id)).not.toContain('future');
      expect(f.controller.getState().projectedGraph!.events.size).toBe(3);
    } finally { await f.finish(); }
  });

  it('uses sent-floor knowledge and resolved loop status in Query Rewrite without reopening historical loops', async () => {
    const rawChatId = 'wp8-planner-authority', chatId = `default::chat::${rawChatId}`;
    const messages = Array.from({ length: 4 }, (_, i) => ({ mes: `记录${i}`, is_user: i === 3, name: '旁白', swipe_id: 0 }));
    const deltas = [
      makeDelta(chatId, 0, messages[0].mes, { upsertEntities: [makeEntity('e_lin', '林辞'), makeEntity('keeper', '沈墨')] }),
      makeDelta(chatId, 1, messages[1].mes, { upsertEvents: [makeEvent('resolved', 1, '旧约定', {
        openLoop: { id: 'lp-resolved', description: '已兑现的约定', triggerCondition: '日出赴约', status: 'open' },
      })] }),
      makeDelta(chatId, 2, messages[2].mes, { upsertEvents: [makeEvent('learned', 2, '已获准的秘密', { actorIds: ['keeper'],
        openLoop: { id: 'lp-learned', description: '已经知情的伏笔', triggerCondition: '午夜暗号', status: 'open' } })],
        upsertEdges: [{ id: 'unaware', fromId: 'e_lin', toId: 'learned', kind: 'UNAWARE_OF', label: '', sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2, weight: 1 }] }),
      makeDelta(chatId, 3, messages[3].mes, {
        resolveLoopIds: [{ eventId: 'resolved', status: 'resolved', resolvedAtFloor: 3 }],
        invalidateEdgeIds: [{ edgeId: 'unaware', invalidAtFloor: 3 }],
        upsertEdges: [{ id: 'knows', fromId: 'e_lin', toId: 'learned', kind: 'KNOWS', label: '', sourceFloor: 3, sourceSwipeId: 0, validFromFloor: 3, weight: 1 }],
      }),
    ];
    const f = await createRuntimeHarness({ chatId: rawChatId, messages, deltas });
    try {
      const preset = createDefaultLlmPreset();
      await f.controller.updateSettings(s => ({ ...s, llmPresets: [preset], activeExtractPresetId: preset.id,
        retrieval: { ...s.retrieval, queryRewriteEnabled: true }, budget: { ...s.budget, bridgeMaxFloors: 0 } }));
      const complete = vi.spyOn(f.controller['llm'], 'complete').mockResolvedValue('{"queries":["约定伏笔"],"entityIds":[],"loopIds":[]}');
      await f.controller.runRecallPreview('从林辞的视角回忆伏笔');
      const body = JSON.parse(complete.mock.calls[0][1][1].content);
      expect(body.openLoops.map((item: { eventId: string }) => item.eventId)).toEqual(['learned']);
    } finally { await f.finish(); }
  });

  it.each(['countTokens', 'beforeSave', 'saveRecall'] as const)('returns a frozen preview without overwriting lastRecall or IndexedDB after refresh during %s', async (pauseAt) => {
    const rawChatId = 'wp8-stale-preview', chatId = `default::chat::${rawChatId}`;
    const messages = Array.from({ length: 4 }, (_, i) => ({ mes: `历史消息${i}`, is_user: i === 3, name: '旁白', swipe_id: 0 }));
    const old = makeDelta(chatId, 1, messages[1].mes, { upsertEntities: [makeEntity('e_lin', '林辞')],
      upsertEvents: [makeEvent('letter', 1, '旧密函藏在书房')] });
    const f = await createRuntimeHarness({ chatId: rawChatId, messages, deltas: [old] });
    const entered = deferred<void>(), gate = deferred<void>();
    try {
      const previous = (await f.controller.runRecallPreview('密函'))!;
      const rollback = vi.spyOn(f.storage, 'rollbackRecall');
      const saveRecall = f.storage.saveRecall.bind(f.storage);
      const save = vi.spyOn(f.storage, 'saveRecall');
      if (pauseAt === 'countTokens') vi.spyOn(f.host, 'countTokens').mockImplementationOnce(async () => { entered.resolve(); await gate.promise; return 1; });
      else {
        save.mockImplementationOnce(async (...args) => {
          if (pauseAt === 'beforeSave') { entered.resolve(); await gate.promise; }
          const result = await saveRecall(...args);
          entered.resolve(); await gate.promise;
          return result;
        });
      }
      const pending = f.controller.runRecallPreview('旧密函');
      await entered.promise;
      await f.storage.saveDelta({ ...old, extractedAt: old.extractedAt + 100, upsertEvents: [makeEvent('letter', 1, '新密函藏在码头')] });
      await f.controller['refresh']();
      gate.resolve();
      const frozen = (await pending)!;
      expect(frozen.wireText).toContain('旧密函');
      if (pauseAt === 'countTokens') expect(save).not.toHaveBeenCalled();
      else if (pauseAt === 'saveRecall') expect(rollback).toHaveBeenCalledWith(frozen.id, expect.any(Array));
      else expect(rollback).not.toHaveBeenCalled();
      expect(f.controller.getState().lastRecall!.id).toBe(previous.id);
      expect((await f.storage.getLatestRecall(chatId))!.id).toBe(previous.id);
    } finally { gate.resolve(); await f.finish(); }
  });

  it.each([
    { mode: 'interceptor', source: 'extraction' }, { mode: 'regex', source: 'extraction' },
    { mode: 'interceptor', source: 'external refresh' }, { mode: 'regex', source: 'external refresh' },
  ] as const)('retries generation after $source before mutating $mode chatCopy', async ({ mode, source }) => {
    const rawChatId = 'wp8-generation-race', chatId = `default::chat::${rawChatId}`;
    const messages: ChatMessage[] = Array.from({ length: 4 }, (_, i) => ({ mes: i === 3 ? '密函在哪里' : `完整原文${i}`, is_user: i === 3, name: '旁白', swipe_id: 0 }));
    const old = makeDelta(chatId, 1, messages[1].mes, { upsertEntities: [makeEntity('e_lin', '林辞')], upsertEvents: [makeEvent('letter', 1, '旧密函藏在书房')] });
    const f = await createRuntimeHarness({ chatId: rawChatId, messages, deltas: [old] });
    const entered = deferred<void>(), gate = deferred<void>();
    try {
      const preset = createDefaultLlmPreset();
      await f.controller.updateSettings(s => ({ ...s, llmPresets: [preset], activeExtractPresetId: preset.id,
        truncation: { ...s.truncation, mode }, budget: { ...s.budget, bridgeMaxFloors: 0 } }));
      const updated = { ...old, extractedAt: 9999, upsertEvents: [makeEvent('letter', 1, '新密函藏在码头')] };
      vi.spyOn(f.controller['extractor'], 'extract').mockResolvedValue(updated);
      vi.spyOn(f.host, 'countTokens').mockImplementationOnce(async () => { entered.resolve(); await gate.promise; return 1; });
      const save = vi.spyOn(f.storage, 'saveRecall');
      const original = structuredClone(messages), copy = structuredClone(messages);
      copy[1].extra = { file: { name: '密函附件' }, display_text: '完整附件文本' };
      const untouched = structuredClone(copy);
      const pending = f.controller.generateInterceptor(copy);
      await entered.promise;
      expect(copy).toEqual(untouched);
      if (source === 'extraction') await f.controller.reextractFloor(1);
      else { await f.storage.saveDelta(updated); await f.controller['refresh'](); }
      expect(copy).toEqual(untouched);
      gate.resolve();
      await pending;
      const snapshot = f.controller.getState().lastRecall!;
      expect(snapshot.wireText).toContain('新密函');
      expect(snapshot.wireText).not.toContain('旧密函');
      expect(save).toHaveBeenCalledOnce();
      expect((await f.storage.getLatestRecall(chatId))!.id).toBe(snapshot.id);
      expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', snapshot.wireText, 1, 1, false, 0);
      if (mode === 'interceptor') expect(copy.length).toBeLessThan(untouched.length);
      else {
        expect(copy[1].mes).toBe('');
        expect(copy[1].extra).not.toHaveProperty('file');
        expect(copy[1].extra).not.toHaveProperty('display_text');
      }
      expect(messages).toEqual(original);
    } finally { gate.resolve(); await f.finish(); }
  });

  it('bounds generation retries at three and retains full history when every external refresh invalidates recall', async () => {
    const rawChatId = 'wp8-generation-bound', chatId = `default::chat::${rawChatId}`;
    const messages = Array.from({ length: 4 }, (_, i) => ({ mes: i === 3 ? '密函' : `完整原文${i}`, is_user: i === 3, name: '旁白', swipe_id: 0 }));
    const old = makeDelta(chatId, 1, messages[1].mes, { upsertEntities: [makeEntity('e_lin', '林辞')], upsertEvents: [makeEvent('letter', 1, '密函版本0')] });
    const f = await createRuntimeHarness({ chatId: rawChatId, messages, deltas: [old] });
    try {
      let version = 0;
      const count = vi.spyOn(f.host, 'countTokens').mockImplementation(async () => {
        version++;
        await f.storage.saveDelta({ ...old, extractedAt: 9999 + version, upsertEvents: [makeEvent('letter', 1, `密函版本${version}`)] });
        await f.controller['refresh']();
        return 1;
      });
      const copy = structuredClone(messages), untouched = structuredClone(copy);
      await f.controller.generateInterceptor(copy);
      expect(count).toHaveBeenCalledTimes(3);
      expect(copy).toEqual(untouched);
      expect(f.controller.getState().lastRecall).toBeNull();
      expect(await f.storage.getLatestRecall(chatId)).toBeNull();
      expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', '', 1, 1, false, 0);
    } finally { await f.finish(); }
  });

  it.each([undefined, 'legacy', 'next'])('normalizes saved retrieval.engine=%s away and applies memory modes', async (savedEngine) => {
    const saved = createDefaultSettings();
    expect(saved.retrieval).not.toHaveProperty('engine');
    if (savedEngine !== undefined) Object.assign(saved.retrieval, { engine: savedEngine });

    const f = await createRuntimeHarness({ savedSettings: saved });
    try {
      expect(f.controller.getState().settings.retrieval).not.toHaveProperty('engine');
      expect(MEMORY_MODE_DESCRIPTORS.find((d) => d.id === 'fast_local')?.summary).toContain('BM25F');
      const applied = applyMemoryMode(f.controller.getState().settings, 'fast_local');
      expect(applied.settings.retrieval).not.toHaveProperty('engine');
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
      // Cold recall
      const cold = (await f.controller.runRecallPreview('林辞把青铜密函藏在哪里？'))!;
      expect(cold.diagnostics?.indexCacheHit).toBe(false);
      expect(cold.diagnostics?.totalMs).toBeGreaterThanOrEqual(0);
      expect(cold.intent?.primary).toBe('state');
      expect(cold.intent?.kinds).toContain('fact');
      expect(cold.activeChannels).toContain('bm25f');
      expect(cold.activatedEventIds).toContain('ev_letter');
      expect(cold.wireText).toContain('青铜密函');

      // Warm consecutive recall -> hits cached historical ProjectedGraph AND RetrievalIndex WeakMap
      const warm = (await f.controller.runRecallPreview('老码头赴约的约定是什么？'))!;
      expect(warm.diagnostics?.indexCacheHit).toBe(true);
      expect(warm.activatedEventIds).toContain('ev_letter');

      // generateInterceptor also hits warm cache and injects memory without mutating host.chat
      const originalSnapshot = structuredClone(f.context.chat!);
      const sendCopy = structuredClone(f.context.chat!);
      await f.controller.generateInterceptor(sendCopy);
      const genSnap = f.controller.getState().lastRecall!;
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
      expect(snap.usedRerank).toBe(true);
      expect(rerankSpy).toHaveBeenCalledOnce();
      expect(directedPprSpy).toHaveBeenCalledOnce();
      expect(countSpy.mock.calls.length).toBeGreaterThan(1);
      expect(snap.tokenUsage.totalUsed).toBeLessThanOrEqual(600);
      const bm25CallsForSinglePrep = bm25fSearchSpy.mock.calls.length;
      expect(bm25CallsForSinglePrep).toBeGreaterThan(0);

      // Embedding storage UnknownError degrades gracefully under the unified pipeline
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
          queryRewriteEnabled: true,
          decisionEnabled: true,
        },
      }));

      // All 4 optional remote models reject independently
      vi.spyOn(LlmClient.prototype, 'complete').mockRejectedValue(new Error('LLM timeout'));
      vi.spyOn(EmbeddingClient.prototype, 'embed').mockRejectedValue(new Error('Embed 503'));
      vi.spyOn(RerankClient.prototype, 'rerank').mockRejectedValue(new Error('Rerank 502'));

      const snap = (await f.controller.runRecallPreview('林辞的银钥匙'))!;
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

  it('protects lastRecall against stale concurrent recall requests', async () => {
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
        retrieval: { ...s.retrieval, queryRewriteEnabled: true },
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
    } finally {
      await f.finish();
    }
  });

  it('round-trips legacy (without retrievalCues) and next (with retrievalCues) backups with manifest v2 and enforces snapshot caps', async () => {
    const transport = new MemoryFileTransport();
    const storage = new GraphStorage({ transport });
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

      // Verify manifest schema stays at version 2
      const manifestBytes = transport.files.get(manifestServerPath(hashChatId('target-legacy')));
      expect(manifestBytes).toBeDefined();
      expect(parseManifest(manifestBytes!, 'target-legacy').version).toBe(2);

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
      const capManifest = parseManifest(
        transport.files.get(manifestServerPath(hashChatId('cap-chat')))!,
        'cap-chat',
      );
      const capMeta = JSON.parse(new TextDecoder().decode(transport.files.get(capManifest.metaFile!)!)) as ChatMetaPayload;
      const persistedRecalls: RecallSnapshot[] = capMeta.recalls;
      expect(persistedRecalls).toHaveLength(3);
      expect(persistedRecalls.every((r) => r.seedScores.length <= 60)).toBe(true);
      expect(persistedRecalls.every((r) => (r.excludedItems ?? []).length <= 30)).toBe(true);
    } finally {
      await storage.close();
    }
  });
});


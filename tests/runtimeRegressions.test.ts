import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { Extractor, createFloorDelta } from '../src/core/extractor';
import { EmbeddingClient, LlmClient } from '../src/core/llmClient';
import { createDefaultSettings, createDefaultLlmPreset, createDefaultEmbeddingPreset, createDefaultRerankPreset, MANAGED_TRUNCATION_REGEX_ID } from '../src/types/settings';
import { createEmptyManualOverrides, type ChapterSummaryNode, type FloorDelta } from '../src/types/graph';
import { devLogger } from '../src/core/devLogger';
import { MvuObserver } from '../src/st/mvuObserver';
import { recall } from '../src/core/recall';
import { createChapterSummary } from '../src/core/chapterCompactor';
import { hashInput, hashJson, hashPairedUser, hashText } from '../src/core/hash';
import { rankOpenLoops } from '../src/core/contextSelector';
import { encodeWire } from '../src/core/wireEncoder';
import { filterByPerspective } from '../src/core/epistemic';
import { buildLocalRecallContext } from '../src/core/queryPlanner';

const model = (atom = '林保管铜钥匙', summary = '旧摘要') => JSON.stringify({ entities: [{ id: 'lin', name: '林', kind: 'character', aliases: [], summary }], events: [{ id: 'ev', modality: 'FACT', atom, actorIds: ['lin'], targetIds: [], verbatimQuotes: [], salience: 1, openLoop: { description: '交还钥匙', triggerCondition: '见面', status: 'open' } }], edges: [] });
const empty = '{"entities":[],"events":[],"edges":[]}';
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(success => { resolve = success; }); return { promise, resolve }; }
function setup(count = 3, legacyDeveloper = false, factory = new IDBFactory()) {
  const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false;
  settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false;
  settings.llmPresets = [createDefaultLlmPreset()]; settings.activeExtractPresetId = settings.llmPresets[0].id;
  if (legacyDeveloper) delete (settings as Partial<typeof settings>).developer;
  const events = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = { currentUser: { handle: 'alice' }, chatId: 'room', chat: Array.from({ length: count }, (_, id) => ({ mes: `第${id}楼：林保管铜钥匙`, variables: { x: 1 } })), extensionSettings: { memograph: settings }, setExtensionPrompt: vi.fn(), saveSettingsDebounced: vi.fn(), chatMetadata: {}, eventSource: { on: (name, fn) => { events.set(name, fn); }, off: name => { events.delete(name); } } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const host = new HostBridge(), storage = new GraphStorage('runtime-regressions', factory);
  const extractor = new Extractor(); extractor.extract = vi.fn(async input => createFloorDelta(input, model()));
  const embeddings = new EmbeddingClient();
  const controller = new MemoGraphRuntimeController(host, storage, { extractor, embeddings });
  return { controller, host, storage, extractor, embeddings, context, settings, events, finish: async () => { controller.dispose(); await storage.close(); } };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('round 8 shifted deletions and published recall regressions', () => {
  it.each(['modern', 'legacy'] as const)('blocks shifted opening prose before extraction and frees reused event coordinates (%s)', async mode => {
    const f = setup(4);
    try {
      f.context.chat![1].mes = '林保管铜钥匙。北上密约。';
      f.context.chat![2].mes = '林公开送信。';
      f.context.chat![3].mes = '回忆公开送信'; f.context.chat![3].is_user = true;
      await f.controller.ready; await f.controller.extractFloor(1);
      const original = (await f.storage.getDeltas(f.host.chatId!))[0], deleted = original.upsertEvents[0];
      if (mode === 'modern') await f.controller.applyManualOverride({ type: 'delete_event', eventId: deleted.id });
      else {
        const overrides = createEmptyManualOverrides(); overrides.deletedEventIds = [deleted.id];
        overrides.eventPatches[deleted.id] = { causalNotes: '人工秘密原因' };
        await f.storage.saveOverrides(f.host.chatId!, overrides); await f.controller['refresh']();
      }
      f.context.chat!.splice(0, 1); f.events.get('MESSAGE_DELETED')!(f.context.chat!.length);
      await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(3));
      const overrides = await f.storage.getOverrides(f.host.chatId!);
      expect(overrides.deletedEventIds).not.toContain(deleted.id);
      expect(overrides.deletedEventRedactions).toHaveLength(1);
      expect(overrides.deletedEventRedactions![0]).toMatchObject({ atom: deleted.atom, proseHash: original.proseHash });
      expect(overrides.deletedEventRedactions![0]).not.toHaveProperty('floorId');
      expect(overrides.deletedEventRedactions![0]).not.toHaveProperty('swipeId');
      expect(overrides.deletedEventRedactions![0]).not.toHaveProperty('eventId');
      expect(f.controller['overrides']).toEqual(overrides);
      // Extraction reuses the old event coordinate, but the message now at f1 is unrelated.
      await f.controller.reextractFloor(1);
      expect((await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 1)!.upsertEvents[0].id).toBe(deleted.id);
      expect(f.controller.getState().projectedGraph!.events.has(deleted.id)).toBe(true);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, alwaysKeepFloor0: true },
        retrieval: { ...s.retrieval, queryRewriteEnabled: true, decisionEnabled: false }, budget: { ...s.budget, bridgeMaxFloors: 0 } }));
      const complete = vi.spyOn(f.controller['llm'], 'complete').mockResolvedValue('{"queries":["公开送信"],"entityIds":[],"loopIds":[]}');
      await f.controller.runRecallPreview('回忆公开送信');
      expect(complete).toHaveBeenCalledOnce();
      expect(JSON.stringify(complete.mock.calls)).not.toMatch(/北上密约|林保管铜钥匙/);
      const after = await f.storage.getOverrides(f.host.chatId!);
      expect(after.deletedEventPaths ?? []).not.toContain('1:0');
      expect(after.deletedEventRedactions).toEqual(overrides.deletedEventRedactions);
    } finally { await f.finish(); }
  });

  it('does not reconstruct deletion paths or empty-hash redactions from invalid extraction history', async () => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const [invalid] = await f.storage.getDeltas(f.host.chatId!);
      const overrides = createEmptyManualOverrides(); overrides.deletedEventIds = [invalid.upsertEvents[0].id];
      invalid.proseHash = ''; invalid.status = 'stale_edit';
      await f.storage.saveDelta(invalid); await f.storage.saveOverrides(f.host.chatId!, overrides);
      f.host.chat[0].mes = '新移入坐标的公开事实';
      await f.controller['refresh'](); await f.controller.reextractFloor(0);
      const saved = await f.storage.getOverrides(f.host.chatId!);
      expect(saved).not.toHaveProperty('deletedEventPaths');
      expect(saved).not.toHaveProperty('deletedEventRedactions');
    } finally { await f.finish(); }
  });

  it.each([
    { lane: 'generation', timing: 'sync' }, { lane: 'generation', timing: 'microtask' },
    { lane: 'preview', timing: 'sync' }, { lane: 'preview', timing: 'microtask' },
  ] as const)('rolls back a published $lane snapshot when cancellation occurs in a $timing subscriber', async ({ lane, timing }) => {
    const f = setup();
    let off: (() => void) | undefined;
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const rollback = vi.spyOn(f.storage, 'rollbackRecall'), memory = vi.spyOn(f.host, 'setMemoryPrompt');
      let publishedId: string | undefined;
      off = f.controller.subscribe(state => {
        if (publishedId || !state.lastRecall) return;
        publishedId = state.lastRecall.id;
        const cancel = () => f.controller['cancelRecallLane'](lane);
        if (timing === 'sync') cancel(); else queueMicrotask(cancel);
      });
      const result = lane === 'generation' ? await f.controller.generateInterceptor(structuredClone(f.host.chat)) : await f.controller.runRecallPreview();
      if (lane === 'preview') expect(result).toBeNull();
      expect(publishedId).toBeDefined();
      expect(rollback).toHaveBeenCalledWith(publishedId, []);
      expect(f.controller.getState().lastRecall).toBeNull();
      expect(await f.storage.getLatestRecall(f.host.chatId!)).toBeNull();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
    } finally { off?.(); await f.finish(); }
  });

  it.each(['generation', 'preview'] as const)('rolls back the published %s snapshot when cancellation interrupts its refresh wait', async lane => {
    const f = setup(), entered = deferred<void>(), release = deferred<void>();
    let off: (() => void) | undefined, refreshing: Promise<void> | undefined;
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const rollback = vi.spyOn(f.storage, 'rollbackRecall');
      let publishedId: string | undefined;
      off = f.controller.subscribe(state => {
        if (publishedId || !state.lastRecall) return;
        publishedId = state.lastRecall.id;
        const getChapters = f.storage.getChapters.bind(f.storage);
        vi.spyOn(f.storage, 'getChapters').mockImplementationOnce(async (...args) => {
          entered.resolve(); await release.promise; return getChapters(...args);
        });
        refreshing = f.controller['refresh']();
      });
      const pending = lane === 'generation' ? f.controller.generateInterceptor(structuredClone(f.host.chat)) : f.controller.runRecallPreview();
      await entered.promise; f.controller['cancelRecallLane'](lane);
      const result = await pending;
      if (lane === 'preview') expect(result).toBeNull();
      expect(rollback).toHaveBeenCalledWith(publishedId, []);
      expect(f.controller.getState().lastRecall).toBeNull();
      expect(await f.storage.getLatestRecall(f.host.chatId!)).toBeNull();
    } finally { off?.(); release.resolve(); await refreshing; await f.finish(); }
  });

  it.each(['generation', 'preview'] as const)('rolls back a published %s snapshot after a content refresh has already completed', async lane => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const compute = f.controller['computeRecall'].bind(f.controller);
      const internal = f.controller as unknown as { computeRecall: typeof compute };
      let publishedId: string | undefined;
      vi.spyOn(internal, 'computeRecall').mockImplementationOnce(async (...args) => {
        const snapshot = await compute(...args);
        publishedId = snapshot!.id;
        const [delta] = await f.storage.getDeltas(f.host.chatId!);
        delta.upsertEvents[0].atom = '刷新后的公开送信';
        await f.storage.saveDelta(delta); await f.controller['refresh']();
        expect(f.controller['refreshRevision']).toBe(f.controller['publishedRefreshRevision']);
        return snapshot;
      });
      const rollback = vi.spyOn(f.storage, 'rollbackRecall'), memory = vi.spyOn(f.host, 'setMemoryPrompt');
      const result = lane === 'generation' ? await f.controller.generateInterceptor(structuredClone(f.host.chat)) : await f.controller.runRecallPreview();
      expect(rollback).toHaveBeenCalledWith(publishedId, []);
      if (lane === 'preview') {
        expect(result).toMatchObject({ id: publishedId, wireText: expect.stringContaining('林保管铜钥匙') });
        expect(f.controller.getState().lastRecall).toBeNull();
        expect(await f.storage.getLatestRecall(f.host.chatId!)).toBeNull();
      } else {
        expect(f.controller.getState().lastRecall!.id).not.toBe(publishedId);
        expect((await f.storage.getLatestRecall(f.host.chatId!))!.id).not.toBe(publishedId);
        expect(memory.mock.calls.filter(([wire]) => wire).every(([wire]) => wire.includes('刷新后的公开送信'))).toBe(true);
      }
    } finally { await f.finish(); }
  });
});

describe('round 9 redaction, shift-sync and microtask chapter-delete regressions', () => {
  it('B1: preserves locked-snapshot deletion hash via preDeleteProseHashes when floor 0 is deleted without a delta', async () => {
    const f = setup(4);
    try {
      f.context.chat![1].mes = '林保管铜钥匙。无Delta密约。';
      f.context.chat![2].mes = '林公开送信。';
      f.context.chat![3].mes = '回忆林公开送信'; f.context.chat![3].is_user = true;
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify({
        entities: [],
        events: [{ id: 'ev', modality: 'FACT', atom: '林保管铜钥匙', actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 }],
        edges: [],
      })));
      await f.controller.ready;
      const expectedHash = hashText(f.context.chat![1].mes);
      const overrides = createEmptyManualOverrides();
      overrides.deletedEventIds = ['snap-only'];
      overrides.lockedSnapshots!.events['snap-only'] = {
        id: 'snap-only', floorId: 1, swipeId: 0, modality: 'FACT',
        actorIds: [], targetIds: [], atom: '林保管铜钥匙', causalNotes: '无Delta密约',
        verbatimQuotes: ['无Delta原话'], salience: 1, locked: true,
      };
      await f.controller.importChatMemoryJson(JSON.stringify({
        version: 1, chatId: f.host.chatId!, exportedAt: 1, deltas: [], manualOverrides: overrides,
      }));
      expect((await f.storage.getOverrides(f.host.chatId!)).deletedEventRedactions![0]).not.toHaveProperty('proseHash');
      f.context.chat!.splice(0, 1); f.events.get('MESSAGE_DELETED')!(f.context.chat!.length);
      await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(3));
      const shiftedOverrides = await f.storage.getOverrides(f.host.chatId!);
      expect(shiftedOverrides.deletedEventRedactions).toHaveLength(1);
      expect(shiftedOverrides.deletedEventRedactions![0]).toMatchObject({ atom: '林保管铜钥匙', proseHash: expectedHash });
      expect(shiftedOverrides.deletedEventRedactions![0]).not.toHaveProperty('floorId');
      expect(shiftedOverrides.deletedEventRedactions![0]).not.toHaveProperty('eventId');
      await f.controller.reextractFloor(0);
      expect(f.controller.getState().projectedGraph!.events.size).toBe(0);
      expect(f.controller.getState().projectedGraph!.spans.size).toBe(0);
    } finally { await f.finish(); }
  });

  it.each(['unreextracted', 'reextracted'] as const)('B2: keeps shifted redaction synced to post-edit prose hash (%s)', async mode => {
    const f = setup(4);
    try {
      f.context.chat![1].mes = '林保管铜钥匙。旧版密约。';
      await f.controller.ready; await f.controller.extractFloor(1);
      const evId = (await f.storage.getDeltas(f.host.chatId!))[0].upsertEvents[0].id;
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: evId });
      f.context.chat![1].mes = '林保管铜钥匙。编辑后的新版正文。';
      const editedHash = hashText(f.context.chat![1].mes);
      if (mode === 'reextracted') {
        await f.controller.reextractFloor(1);
        const synced = await f.storage.getOverrides(f.host.chatId!);
        expect(synced.deletedEventRedactions![0]).toMatchObject({ eventId: evId, floorId: 1, swipeId: 0, proseHash: editedHash });
      }
      f.context.chat!.splice(0, 1); f.events.get('MESSAGE_DELETED')!(f.context.chat!.length);
      await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(3));
      const shifted = await f.storage.getOverrides(f.host.chatId!);
      expect(shifted.deletedEventRedactions).toHaveLength(1);
      expect(shifted.deletedEventRedactions![0]).toMatchObject({ atom: '林保管铜钥匙', proseHash: editedHash });
      expect(shifted.deletedEventRedactions![0]).not.toHaveProperty('floorId');
      expect(shifted.deletedEventRedactions![0]).not.toHaveProperty('eventId');
      await f.controller.reextractFloor(0);
      expect(f.controller.getState().projectedGraph!.events.size).toBe(0);
    } finally { await f.finish(); }
  });

  it('B3: records a new deletion when a new floor reuses the same eventId after an earlier shift', async () => {
    const f = setup(4);
    try {
      await f.controller.ready; await f.controller.extractFloor(1);
      const reusedId = (await f.storage.getDeltas(f.host.chatId!))[0].upsertEvents[0].id;
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: reusedId });
      f.context.chat!.splice(0, 1); f.events.get('MESSAGE_DELETED')!(f.context.chat!.length);
      await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(3));
      await f.controller.reextractFloor(1);
      const newEvent = (await f.storage.getDeltas(f.host.chatId!)).find(d => d.floorId === 1)!.upsertEvents[0];
      expect(newEvent.id).toBe(reusedId);
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: reusedId });
      const overrides = await f.storage.getOverrides(f.host.chatId!);
      expect(overrides.deletedEventRedactions).toHaveLength(2);
      expect(overrides.deletedEventRedactions!.find(r => r.floorId === 1 && r.swipeId === 0)).toMatchObject({
        eventId: reusedId, atom: '林保管铜钥匙',
      });
      // Re-extracting floor 1 keeps the newly deleted event redacted
      await f.controller.reextractFloor(1);
      expect(f.controller.getState().projectedGraph!.events.has(reusedId)).toBe(false);
    } finally { await f.finish(); }
  });

  it('B4: preserves verbatimQuotes of the second event when deleting two events on the same floor consecutively', async () => {
    const f = setup(3);
    try {
      f.context.chat![1].mes = '第一秘密，秘密原话甲。第二秘密，秘密原话乙。';
      f.context.chat![2].mes = '林提及秘密原话乙。';
      const twoEvents = JSON.stringify({
        entities: [{ id: 'lin', name: '林', kind: 'character', aliases: [], summary: '' },
          { id: 'keeper', name: '守门人', kind: 'character', aliases: [], summary: '' }],
        events: [
          { id: 'evA', modality: 'FACT', atom: '第一秘密', actorIds: ['keeper'], targetIds: [], verbatimQuotes: ['秘密原话甲'], salience: 1 },
          { id: 'evB', modality: 'FACT', atom: '第二秘密', actorIds: ['keeper'], targetIds: [], verbatimQuotes: ['秘密原话乙'], salience: 1 },
        ],
        edges: [],
      });
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, input.floorId === 1 ? twoEvents : model('林提及秘密原话乙')));
      await f.controller.ready;
      await f.controller.extractFloor(1);
      await f.controller.extractFloor(2);
      const [idA, idB] = (await f.storage.getDeltas(f.host.chatId!)).find(d => d.floorId === 1)!.upsertEvents.map(e => e.id);
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: idA });
      // First deletion clears verbatimQuotes on remaining projected events of floor 1
      expect(f.controller.getState().projectedGraph!.events.get(idB)!.verbatimQuotes).toEqual([]);
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: idB });
      const overrides = await f.storage.getOverrides(f.host.chatId!);
      expect(overrides.deletedEventRedactions!.find(r => r.eventId === idB)).toMatchObject({
        atom: '第二秘密', secretTexts: ['秘密原话乙'],
      });
      const graph = f.controller.getState().projectedGraph!;
      const linId = [...graph.entities.values()].find(entity => entity.name === '林')!.id;
      const view = filterByPerspective(graph, { mode: 'character', entityIds: [linId] }, { events: [...graph.events.values()] });
      expect(view.events).toEqual([]);
    } finally { await f.finish(); }
  });

  it('H4: keeps deleted event redacted on re-extraction and historical recall even after merging and deleting participant entities before deletion', async () => {
    const f = setup(4);
    try {
      f.context.chat![1].mes = '旧林与已删路人密室会面，林辞公开送信。';
      f.context.chat![3].mes = '截至第1楼回忆公开送信'; f.context.chat![3].is_user = true;
      let phase: 'initial' | 'reextract' = 'initial';
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify({
        entities: [
          { id: 'old-lin', name: '旧林', kind: 'character', aliases: [], summary: '' },
          { id: 'canon-lin', name: '林辞', kind: 'character', aliases: [], summary: '' },
          { id: 'gone-npc', name: '已删路人', kind: 'character', aliases: [], summary: '' },
        ],
        events: [
          { id: 'pub', modality: 'FACT', atom: '林辞公开送信', actorIds: ['canon-lin'], targetIds: [], verbatimQuotes: [], salience: 1 },
          phase === 'initial'
            ? { id: 'secret-ev', modality: 'FACT', atom: '密室会面', actorIds: ['old-lin', 'gone-npc'], targetIds: [], verbatimQuotes: [], salience: 1 }
            : { id: 'secret-new', modality: 'FACT', atom: '密室会面', actorIds: ['canon-lin'], targetIds: [], verbatimQuotes: [], salience: 1 },
        ],
        edges: [],
      })));
      await f.controller.ready;
      await f.controller.extractFloor(1);
      const initialEntities = [...f.controller.getState().projectedGraph!.entities.values()];
      const oldLinId = initialEntities.find(entity => entity.name === '旧林')!.id;
      const canonLinId = initialEntities.find(entity => entity.name === '林辞')!.id;
      const goneNpcId = initialEntities.find(entity => entity.name === '已删路人')!.id;
      const secretId = (await f.storage.getDeltas(f.host.chatId!))[0].upsertEvents.find(e => e.atom === '密室会面')!.id;
      await f.controller.applyManualOverride({ type: 'merge_entities', sourceEntityId: oldLinId, targetEntityId: canonLinId });
      await f.controller.applyManualOverride({ type: 'delete_entity', entityId: goneNpcId });
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: secretId });
      const savedRedaction = (await f.storage.getOverrides(f.host.chatId!)).deletedEventRedactions!.find(r => r.eventId === secretId)!;
      expect(savedRedaction.actorIds).toEqual([oldLinId, goneNpcId]);
      phase = 'reextract';
      await f.controller.reextractFloor(1);
      expect([...f.controller.getState().projectedGraph!.events.values()].map(e => e.atom)).toEqual(['林辞公开送信']);
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: false }, budget: { ...s.budget, bridgeMaxFloors: 0 } }));
      const snapshot = (await f.controller.runRecallPreview('截至第1楼回忆公开送信'))!;
      expect(snapshot.wireText).toContain('林辞公开送信');
      expect(snapshot.wireText).not.toContain('密室会面');
    } finally { await f.finish(); }
  });

  it.each(['preview', 'generation'] as const)('H6: cancels and rolls back %s recall when a lastRecall subscriber queues deleteChapterSummary via microtask', async lane => {
    const f = setup(3);
    let off: (() => void) | undefined, deleting: Promise<void> | undefined;
    try {
      f.context.chat![2].mes = '帮我总结钥匙章节'; f.context.chat![2].is_user = true;
      await f.controller.ready; await f.controller.extractFloor(0);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'interceptor' },
        retrieval: { ...s.retrieval, queryRewriteEnabled: false, decisionEnabled: false },
        budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const graph = f.controller.getState().projectedGraph!, deltas = await f.storage.getDeltas(f.host.chatId!);
      const chapter = createChapterSummary(f.host.chatId!, 0, 0, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙章节', summary: '删后不可发送的章节正文：林保管铜钥匙', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      await f.storage.saveChapter(chapter); await f.controller['refresh']();
      const rollback = vi.spyOn(f.storage, 'rollbackRecall'), memory = vi.spyOn(f.host, 'setMemoryPrompt');
      let publishedId: string | undefined;
      off = f.controller.subscribe(state => {
        if (publishedId || !state.lastRecall?.activatedChapterIds?.includes(chapter.id)) return;
        publishedId = state.lastRecall.id;
        queueMicrotask(() => { deleting = f.controller.deleteChapterSummary(chapter.id); });
      });
      const result = lane === 'generation'
        ? await f.controller.generateInterceptor(structuredClone(f.host.chat))
        : await f.controller.runRecallPreview();
      await deleting;
      expect(publishedId).toBeDefined();
      if (lane === 'preview') expect(result).toBeNull();
      expect(rollback).toHaveBeenCalledWith(publishedId, []);
      expect(f.controller.getState().lastRecall).toBeNull();
      expect(await f.storage.getLatestRecall(f.host.chatId!)).toBeNull();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
    } finally { off?.(); await deleting; await f.finish(); }
  });
});

describe('runtime audit regressions', () => {
  it('keeps manually resolved, broken and reopened loops consistent across routing, Wire, backups and locked re-extraction', async () => {
    const f = setup(2);
    try {
      await f.controller.ready;
      await f.controller.extractFloor(0);
      const eventId = [...f.controller.getState().projectedGraph!.events.keys()][0];
      await f.controller.extractFloor(1);
      const original = f.controller.getState().projectedGraph!.events.get(eventId)!.openLoop!;
      const { id, description, triggerCondition } = original;
      expect(original.status).toBe('open');
      expect(rankOpenLoops(f.controller.getState().projectedGraph!, new Map()).map(event => event.id)).toContain(eventId);

      const resolved = { id, description, triggerCondition, status: 'resolved' as const, resolvedAtFloor: 1 };
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { openLoop: resolved } });
      const graph = f.controller.getState().projectedGraph!;
      expect(graph.events.get(eventId)!.openLoop).toEqual(resolved);
      expect(rankOpenLoops(graph, new Map()).map(event => event.id)).not.toContain(eventId);
      const wire = encodeWire({
        sentFloorIds: [1], truncatedFloorIds: [0], entities: [...graph.entities.values()],
        bridgeEvents: [], recalledEvents: [graph.events.get(eventId)!], edges: [], verbatimQuotes: [],
        budget: { totalTokens: 2000, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 },
      });
      expect(wire.wireText).toContain(`@OPEN_LOOPS\n${eventId} resolved@f1`);

      const backup = await f.storage.exportJson(f.host.chatId!);
      expect(parseExportBundle(backup).manualOverrides.eventPatches[eventId].openLoop).toEqual(resolved);
      await f.storage.importJson(backup, 'loop-roundtrip');
      expect(parseExportBundle(await f.storage.exportJson('loop-roundtrip')).manualOverrides.eventPatches[eventId].openLoop).toEqual(resolved);

      await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
      await f.controller.reextractFloor(0);
      expect(f.controller.getState().projectedGraph!.events.get(eventId)).toMatchObject({ locked: true, openLoop: resolved });
      await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });

      const broken = { ...resolved, status: 'broken' as const };
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { openLoop: broken } });
      expect(f.controller.getState().projectedGraph!.events.get(eventId)!.openLoop).toEqual(broken);
      expect(parseExportBundle(await f.storage.exportJson(f.host.chatId!)).manualOverrides.eventPatches[eventId].openLoop).toEqual(broken);

      const reopened = { id, description, triggerCondition, status: 'open' as const };
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { openLoop: reopened } });
      const reopenedGraph = f.controller.getState().projectedGraph!;
      expect(reopenedGraph.events.get(eventId)!.openLoop).toEqual(reopened);
      expect(reopenedGraph.events.get(eventId)!.openLoop!.resolvedAtFloor).toBeUndefined();
      expect(rankOpenLoops(reopenedGraph, new Map()).map(event => event.id)).toContain(eventId);
      expect(parseExportBundle(await f.storage.exportJson(f.host.chatId!)).manualOverrides.eventPatches[eventId].openLoop).toEqual(reopened);
    } finally { await f.finish(); }
  });

  it('invalidates a prior manual embedding when a subsequent patch changes causalNotes and recalls by corrected text', async () => {
    const f = setup();
    try {
      await f.controller.ready;
      const output = JSON.parse(model());
      output.entities = [];
      output.events = ['正午', '黎明'].map((causalNotes, index) => ({
        id: `event-${index}`, modality: 'FACT', atom: '交接钥匙', actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1, causalNotes,
      }));
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify(output)));
      await f.controller.extractFloor(0);
      const [eventId, dawnId] = [...f.controller.getState().projectedGraph!.events.keys()];
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { causalNotes: '黎明', embedding: [1, 0] } });
      expect(f.controller.getState().projectedGraph!.events.get(eventId)!.embedding).toEqual([1, 0]);
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { causalNotes: '深夜' } });
      const graph = f.controller.getState().projectedGraph!;
      expect(graph.events.get(eventId)).not.toHaveProperty('embedding');
      expect(graph.manualOverrides.eventPatches[eventId]).not.toHaveProperty('embedding');
      const snapshot = recall(graph, {
        queryText: '黎明', recentTexts: [], queryEmbedding: [1, 0],
        truncationPlan: { totalFloors: 3, sentFloorIds: [1, 2], truncatedFloorIds: [0], bridgeFloorIds: [], farTruncatedFloorIds: [0], hiddenFloorIds: [], alwaysKeptFloor0: false },
        budget: { totalTokens: 2000, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0, bridgeMaxFloors: 0 },
      });
      expect(snapshot.usedEmbedding).toBe(false);
      expect(snapshot.seedScores.find(score => score.nodeId === eventId)).toMatchObject({ vectorScore: 0, lexicalScore: 0, fusedSeedScore: 0 });
      expect(snapshot.seedScores[0].nodeId).toBe(dawnId);
      expect(snapshot.activatedEventIds).toEqual([dawnId]);
    } finally { await f.finish(); }
  });

  it('invalidates a prior manual embedding when consecutive locked patches restore the snapshot causalNotes', async () => {
    const f = setup();
    try {
      await f.controller.ready;
      const output = JSON.parse(model());
      output.events[0].causalNotes = '正午';
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify(output)));
      await f.controller.extractFloor(0);
      const eventId = [...f.controller.getState().projectedGraph!.events.keys()][0];
      await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { causalNotes: '黎明', embedding: [1, 0] } });
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { causalNotes: '正午' } });
      await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
      const graph = f.controller.getState().projectedGraph!;
      expect(graph.events.get(eventId)!.causalNotes).toBe('正午');
      expect(graph.events.get(eventId)).not.toHaveProperty('embedding');
      expect(graph.manualOverrides.eventPatches[eventId]).not.toHaveProperty('embedding');
    } finally { await f.finish(); }
  });

  it.each([
    { patch: { sceneTag: '书房' }, embedding: [1, 0] },
    { patch: { verbatimQuotes: ['交接钥匙'] }, embedding: [1, 0] },
    { patch: { causalNotes: '黎明' }, embedding: [1, 0] },
    { patch: { causalNotes: '深夜', embedding: [0, 1] }, embedding: [0, 1] },
  ])('preserves manual embeddings on subsequent unrelated, equivalent or explicit embedding patches: $patch', async ({ patch, embedding }) => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const eventId = [...f.controller.getState().projectedGraph!.events.keys()][0];
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { causalNotes: '黎明', embedding: [1, 0] } });
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch });
      const graph = f.controller.getState().projectedGraph!;
      expect(graph.events.get(eventId)!.embedding).toEqual(embedding);
      expect(graph.manualOverrides.eventPatches[eventId].embedding).toEqual(embedding);
    } finally { await f.finish(); }
  });

  it('replays manual time corrections and clears without staling later floors, isolated by swipe', async () => {
    const f = setup();
    try {
      await f.controller.ready;
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify({ ...JSON.parse(model()), timeMark: input.floorId === 0 ? { slot: '晨' } : { days: 1, slot: '晨' } })));
      for (const floorId of [0, 1, 2]) await f.controller.extractFloor(floorId);
      const eventId = [...f.controller.getState().projectedGraph!.events.keys()][0];
      await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { embedding: [1, 0] } });
      await f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 1, swipeId: 0, mark: { days: 4, slot: '夜' } });
      expect(f.controller.getState().projectedGraph!.timeline?.currentClock).toBe('D6·晨');
      expect(f.controller.getState().chronicle[1]).toMatchObject({ storyClock: 'D1·晨→D5·夜', timeMark: { days: 4, slot: '夜' }, extractedTimeMark: { days: 1, slot: '晨' }, timeMarkOverridden: true });
      expect(f.controller.getState().projectedGraph!.events.get(eventId)!.embedding).toEqual([1, 0]);
      await f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 1, swipeId: 0, mark: {} });
      expect((await f.storage.getOverrides(f.host.chatId!)).floorTimeMarks?.['1:0']).toBeNull();
      expect(f.controller.getState().chronicle[1]).toMatchObject({ storyClock: 'D1·晨', timeMarkOverridden: true });
      expect(f.controller.getState().chronicle[1].timeMark).toBeUndefined();
      expect(f.controller.getState().projectedGraph!.timeline?.currentClock).toBe('D2·晨');
      await f.controller.applyManualOverride({ type: 'clear_floor_time_override', floorId: 1, swipeId: 0 });
      expect(f.controller.getState().projectedGraph!.timeline?.currentClock).toBe('D3·晨');
      expect(f.controller.getState().chronicle[1].timeMarkOverridden).toBe(false);
      await f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 1, swipeId: 0, mark: { days: 5 } });
      expect(f.controller.getState().chronicle.every(floor => floor.status === 'ok')).toBe(true);
      f.context.chat![1].swipe_id = 1;
      await expect(f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 1, swipeId: 0, mark: { days: 9 } })).rejects.toThrow('Swipe');
      await f.controller.extractFloor(1);
      expect(f.controller.getState().chronicle[1]).toMatchObject({ timeMark: { days: 1, slot: '晨' }, timeMarkOverridden: false });
      expect(f.controller.getState().projectedGraph!.timeline?.currentClock).toBe('D2·晨');
      expect(f.controller.getState().chronicle[2].status).toBe('stale_edit');
    } finally { await f.finish(); }
  });

  it.each([
    { firstMarkFloor: 0, bounded: false },
    { firstMarkFloor: 2, bounded: false },
    { firstMarkFloor: 0, bounded: true },
  ])('uses the complete timeline for recall with sent marks: %j', async ({ firstMarkFloor, bounded }) => {
    const f = setup(bounded ? 4 : 3);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(settings => ({ ...settings, truncation: { ...settings.truncation, alwaysKeepFloor0: true } }));
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify({
        ...JSON.parse(model()),
        timeMark: input.floorId === 2 ? { days: 3, slot: '夜' } : input.floorId === firstMarkFloor ? { slot: '晨' } : input.floorId === 3 ? { days: 9 } : undefined,
      })));
      for (let floor = 0; floor < f.context.chat!.length; floor++) await f.controller.extractFloor(floor);
      let snapshot;
      if (bounded) {
        await f.controller.generateInterceptor(structuredClone(f.context.chat!.slice(0, -1)), 'regenerate');
        snapshot = f.controller.getState().lastRecall;
      } else snapshot = await f.controller.runRecallPreview('林保管铜钥匙');
      expect(f.controller.getState().truncationPlan).toMatchObject({ sentFloorIds: [0, 2], truncatedFloorIds: [1], alwaysKeptFloor0: true });
      expect(snapshot?.wireText).toContain('Now: f2 D4·夜 (sent f0,f2).');
      expect(snapshot?.wireText).toContain(`f1/s0 t="${firstMarkFloor === 0 ? 'D1·晨' : 'D1'}" FACT`);
    } finally { await f.finish(); }
  });

  it.each([{ days: 5 }, null])('removes deleted floor time overrides before reusing its number: %j', async mark => {
    const f = setup();
    try {
      await f.controller.ready;
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify({ ...JSON.parse(model()), timeMark: input.floorId === 0 ? { slot: '晨' } : undefined })));
      for (const floor of [0, 1, 2]) await f.controller.extractFloor(floor);
      await f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 2, swipeId: 0, mark: mark ?? {} });
      // Also remove downstream inactive swipe marks while retaining earlier marks.
      const overrides = await f.storage.getOverrides(f.host.chatId!);
      overrides.floorTimeMarks!['3:1'] = { days: 8 };
      overrides.floorTimeMarks!['0:0'] = { slot: '晨' };
      await f.storage.saveOverrides(f.host.chatId!, overrides);
      f.context.chat!.pop(); f.events.get('MESSAGE_DELETED')!(2);
      await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(2));
      expect((await f.storage.getOverrides(f.host.chatId!)).floorTimeMarks).toEqual({ '0:0': { slot: '晨' } });
      f.context.chat!.push({ mes: '替换消息：林归还钥匙', variables: { x: 1 } });
      await f.controller.extractFloor(2);
      expect(f.controller.getState().chronicle[2]).toMatchObject({ status: 'ok', storyClock: 'D1·晨', timeMarkOverridden: false });
      expect(f.controller.getState().chronicle[2].timeMark).toBeUndefined();
    } finally { await f.finish(); }
  });

  it.each(['deletion', 'manual'] as const)('preserves an earlier manual time correction during deletion when %s commits first', async first => {
    const f = setup();
    const deletionEntered = deferred<void>(), manualEntered = deferred<void>();
    const releaseDeletion = deferred<void>(), releaseManual = deferred<void>();
    const deletionCommitted = deferred<void>(), manualCommitted = deferred<void>();
    try {
      await f.controller.ready;
      for (const floor of [0, 1, 2]) await f.controller.extractFloor(floor);
      await f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 0, swipeId: 0, mark: { days: 1 } });
      await f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 2, swipeId: 0, mark: { days: 9 } });
      const invalidate = f.storage.invalidateDeltasFromFloor.bind(f.storage), update = f.storage.updateOverrides.bind(f.storage);
      vi.spyOn(f.storage, 'invalidateDeltasFromFloor').mockImplementationOnce(async (...args) => {
        deletionEntered.resolve(); await releaseDeletion.promise;
        const result = await invalidate(...args);
        deletionCommitted.resolve(); return result;
      });
      vi.spyOn(f.storage, 'updateOverrides').mockImplementationOnce(async (...args) => {
        manualEntered.resolve(); await releaseManual.promise;
        const result = await update(...args);
        manualCommitted.resolve(); return result;
      });
      f.context.chat!.pop(); f.events.get('MESSAGE_DELETED')!(2);
      await deletionEntered.promise;
      const manual = f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 0, swipeId: 0, mark: { days: 5 } });
      await manualEntered.promise;
      if (first === 'deletion') {
        releaseDeletion.resolve(); await deletionCommitted.promise; releaseManual.resolve();
      } else {
        releaseManual.resolve(); await manualCommitted.promise; releaseDeletion.resolve();
      }
      await manual; await deletionCommitted.promise;
      await vi.waitFor(() => {
        expect(f.controller.getState().chronicle).toHaveLength(2);
        expect(f.controller.getState().projectedGraph!.manualOverrides.floorTimeMarks).toEqual({ '0:0': { days: 5 } });
      });
      expect((await f.storage.getOverrides(f.host.chatId!)).floorTimeMarks).toEqual({ '0:0': { days: 5 } });
      expect((await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 2)).toMatchObject({ status: 'stale_edit', proseHash: '' });
    } finally { releaseDeletion.resolve(); releaseManual.resolve(); await f.finish(); }
  });

  it('rejects a stale middle-floor time override after deletion shifts a later message into the same floor and swipe', async () => {
    const f = setup();
    const deletionEntered = deferred<void>(), releaseDeletion = deferred<void>();
    try {
      await f.controller.ready;
      for (const floor of [0, 1, 2]) await f.controller.extractFloor(floor);
      const invalidate = f.storage.invalidateDeltasFromFloor.bind(f.storage);
      vi.spyOn(f.storage, 'invalidateDeltasFromFloor').mockImplementationOnce(async (...args) => {
        deletionEntered.resolve(); await releaseDeletion.promise;
        return invalidate(...args);
      });
      f.context.chat!.splice(1, 1); f.events.get('MESSAGE_DELETED')!(1);
      await deletionEntered.promise;
      await expect(f.controller.applyManualOverride({ type: 'set_floor_time_mark', floorId: 1, swipeId: 0, mark: { days: 7 } })).rejects.toThrow('当前楼层或 Swipe 已切换');
      releaseDeletion.resolve();
      await vi.waitFor(() => { expect(f.controller.getState().chronicle).toHaveLength(2); });
      await f.controller.extractFloor(1);
      expect((await f.storage.getOverrides(f.host.chatId!)).floorTimeMarks ?? {}).not.toHaveProperty('1:0');
      expect(f.controller.getState().chronicle[1].timeMarkOverridden).toBe(false);
    } finally { releaseDeletion.resolve(); await f.finish(); }
  });

  it('does not mark downstream extraction stale when only an extracted time mark changes', async () => {
    const f = setup();
    try {
      await f.controller.ready;
      let days = 1;
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify({ ...JSON.parse(model()), timeMark: input.floorId === 0 ? { slot: '晨' } : { days } })));
      for (const floorId of [0, 1, 2]) await f.controller.extractFloor(floorId);
      days = 4;
      await f.controller.reextractFloor(1);
      expect(f.controller.getState().chronicle[2].status).toBe('ok');
      expect(f.controller.getState().projectedGraph!.timeline?.currentClock).toBe('D6');
    } finally { await f.finish(); }
  });

  it.each(['CHAT_CHANGED', 'CHAT_DELETED'])('clears loaded overrides synchronously on %s and rejects concurrent writes', async event => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const id = [...f.controller.getState().projectedGraph!.entities.keys()][0];
    await f.controller.applyManualOverride({ type: 'patch_entity', entityId: id, patch: { summary: '仅旧聊天' } });
    const gate = deferred<FloorDelta[]>(), original = f.storage.getDeltas.bind(f.storage);
    vi.spyOn(f.storage, 'getDeltas').mockImplementation(chatId => chatId.endsWith('new') ? gate.promise : original(chatId));
    f.context.chatId = 'new'; f.events.get(event)!();
    expect(f.controller.getState()).toMatchObject({ chatId: null, projectedGraph: null, chronicle: [], truncationPlan: null, lastRecall: null });
    const save = vi.spyOn(f.storage, 'updateOverrides');
    await expect(f.controller.applyManualOverride({ type: 'patch_entity', entityId: id, patch: { name: '污染' } })).rejects.toThrow('拒绝写入');
    expect(save).not.toHaveBeenCalled();
    gate.resolve([]); await f.controller.runRecallPreview();
    expect(await f.storage.getOverrides(f.host.chatId!)).toEqual(createEmptyManualOverrides());
    await f.finish();
  });

  it.each(['generation', 'preview'])('recalls the new chat on its first %s before CHAT_CHANGED arrives', async mode => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
      const oldChatId = f.host.chatId;
      f.context.chatId = 'new';
      const chatId = f.host.chatId!;
      await f.storage.saveDelta({ ...delta, chatId, key: `${chatId}::${delta.floorId}::${delta.swipeId}` });
      expect(f.controller.getState().chatId).toBe(oldChatId);
      if (mode === 'generation') {
        const copy = structuredClone(f.context.chat!);
        await f.controller.generateInterceptor(copy);
        expect(copy).toEqual([f.context.chat!.at(-1)]);
        expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
      } else {
        await expect(f.controller.runRecallPreview()).resolves.toMatchObject({ wireText: expect.stringContaining('铜钥匙') });
      }
      expect(f.controller.getState()).toMatchObject({ chatId, lastRecall: { wireText: expect.stringContaining('铜钥匙') } });
    } finally { await f.finish(); }
  });

  it.each(['generation', 'preview'])('propagates the new chat refresh failure on its first %s before CHAT_CHANGED arrives', async mode => {
    const f = setup();
    try {
      await f.controller.ready;
      const oldChatId = f.host.chatId;
      f.context.chatId = 'new';
      expect(f.controller.getState().chatId).toBe(oldChatId);
      const error = new Error('new chat refresh failed');
      const getDeltas = vi.spyOn(f.storage, 'getDeltas').mockRejectedValueOnce(error);
      const result = mode === 'generation'
        ? f.controller.generateInterceptor(structuredClone(f.context.chat!))
        : f.controller.runRecallPreview();
      await expect(result).rejects.toBe(error);
      expect(getDeltas).toHaveBeenCalledWith(f.host.chatId, { includeEmbeddings: false });
    } finally { await f.finish(); }
  });

  it.each(['generation', 'preview'])('abandons %s when the host silently switches chats during refresh', async mode => {
    const f = setup();
    const entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const previous = await f.controller.runRecallPreview();
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async chatId => {
        entered.resolve(); await release.promise; return getDeltas(chatId);
      });
      const saveRecall = vi.spyOn(f.storage, 'saveRecall');
      const copy = structuredClone(f.context.chat!), originalCopy = structuredClone(copy);
      const result = mode === 'generation' ? f.controller.generateInterceptor(copy) : f.controller.runRecallPreview();
      await entered.promise;
      f.context.chatId = 'new';
      f.context.chat = f.context.chat!.map(message => ({ ...message, mes: 'B_CHAT_PRIVATE_PROSE', is_user: true }));
      release.resolve();
      if (mode === 'preview') await expect(result).resolves.toBeNull();
      else await expect(result).resolves.toBeUndefined();
      expect(saveRecall).not.toHaveBeenCalled();
      expect(f.controller.getState().lastRecall).toBe(previous);
      expect(copy).toEqual(originalCopy);
      if (mode === 'generation') expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', '', 1, 1, false, 0);
    } finally { release.resolve(); await f.finish(); }
  });

  it.each(['generation', 'preview'])('abandons %s after a silent chat switch while the initial refresh holds ready', async mode => {
    const f = setup(), entered = deferred<void>(), release = deferred<void>();
    const getDeltas = f.storage.getDeltas.bind(f.storage);
    const reads = vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async chatId => {
      entered.resolve(); await release.promise; return getDeltas(chatId);
    });
    try {
      await entered.promise;
      const copy = structuredClone(f.context.chat!), originalCopy = structuredClone(copy);
      const result = mode === 'generation' ? f.controller.generateInterceptor(copy) : f.controller.runRecallPreview('A_QUERY_PRIVATE');
      f.context.chatId = 'new';
      f.context.chat = f.context.chat!.map(message => ({ ...message, mes: 'B_CHAT_PRIVATE_PROSE', is_user: true }));
      await f.controller.updateSettings(settings => settings);
      const state = f.controller.getState(), saveRecall = vi.spyOn(f.storage, 'saveRecall');
      expect(state.chatId).toBe(f.host.chatId);
      f.host.setMemoryPrompt('B_CHAT_MEMORY', state.settings);
      const prompt = vi.mocked(f.context.setExtensionPrompt!); prompt.mockClear(); reads.mockClear();
      release.resolve();
      if (mode === 'preview') await expect(result).resolves.toBeNull();
      else await expect(result).resolves.toBeUndefined();
      expect(copy).toEqual(originalCopy);
      expect(reads).not.toHaveBeenCalled(); expect(saveRecall).not.toHaveBeenCalled(); expect(prompt).not.toHaveBeenCalled();
      expect(f.controller.getState()).toMatchObject({ chatId: state.chatId, projectedGraph: state.projectedGraph, truncationPlan: state.truncationPlan, lastRecall: state.lastRecall });
    } finally { release.resolve(); await f.controller.ready; await f.finish(); }
  });

  it.each([
    ['generation', 'raw chat'], ['preview', 'raw chat'], ['generation', 'character'], ['preview', 'character'],
    ['generation', 'unchanged'], ['preview', 'unchanged'],
  ] as const)('checks the %s call identity through account initialization (%s)', async (mode, identity) => {
    const release = deferred<void>(); vi.spyOn(HostBridge.prototype, 'initializeAccount').mockImplementation(() => release.promise);
    const f = setup();
    try {
      delete f.context.currentUser; f.context.accountsEnabled = true;
      f.context.characters = [{ avatar: 'a.png', chat: 'room' }, { avatar: 'b.png', chat: 'room' }]; f.context.characterId = 0;
      expect(f.host.chatId).toBeNull();
      const copy = structuredClone(f.context.chat!), originalCopy = structuredClone(copy), saveRecall = vi.spyOn(f.storage, 'saveRecall');
      const result = mode === 'generation' ? f.controller.generateInterceptor(copy) : f.controller.runRecallPreview('A_QUERY_PRIVATE');
      if (identity === 'raw chat') f.context.chatId = 'new';
      if (identity === 'character') f.context.characterId = 1;
      f.context.currentUser = { handle: 'alice' }; release.resolve();
      const snapshot = await result;
      if (identity === 'unchanged') {
        expect(saveRecall).toHaveBeenCalledOnce();
        if (mode === 'generation') expect(copy).toEqual([f.context.chat!.at(-1)]);
        else expect(snapshot).toMatchObject({ queryText: 'A_QUERY_PRIVATE' });
      } else {
        expect(snapshot).toBe(mode === 'preview' ? null : undefined);
        expect(copy).toEqual(originalCopy); expect(saveRecall).not.toHaveBeenCalled();
        expect(f.context.setExtensionPrompt).not.toHaveBeenCalled();
      }
    } finally { release.resolve(); await f.controller.ready; await f.finish(); }
  });

  it.each(['generation', 'preview'])('abandons %s after a silent switch before the host supplies any chat ID', async mode => {
    const release = deferred<void>(); vi.spyOn(HostBridge.prototype, 'initializeAccount').mockImplementation(() => release.promise);
    const f = setup();
    try {
      delete f.context.chatId;
      expect(f.host.chatId).toBeNull();
      const copy = structuredClone(f.context.chat!), originalCopy = structuredClone(copy);
      const result = mode === 'generation' ? f.controller.generateInterceptor(copy) : f.controller.runRecallPreview('A_QUERY_PRIVATE');
      f.context.chatId = 'new';
      f.context.chat = f.context.chat!.map(message => ({ ...message, mes: 'B_CHAT_PRIVATE_PROSE' }));
      await f.controller.updateSettings(settings => settings);
      const state = f.controller.getState(), saveRecall = vi.spyOn(f.storage, 'saveRecall');
      f.host.setMemoryPrompt('B_CHAT_MEMORY', state.settings);
      const prompt = vi.mocked(f.context.setExtensionPrompt!); prompt.mockClear();
      release.resolve();
      await expect(result).resolves.toBe(mode === 'preview' ? null : undefined);
      expect(copy).toEqual(originalCopy);
      expect(saveRecall).not.toHaveBeenCalled(); expect(prompt).not.toHaveBeenCalled();
      expect(f.controller.getState().lastRecall).toBe(state.lastRecall);
    } finally { release.resolve(); await f.controller.ready; await f.finish(); }
  });

  it.each([
    ['generation', 'before'], ['preview', 'before'], ['generation', 'after'], ['preview', 'after'],
  ] as const)('follows the latest refresh when an older %s refresh rejects %s publication', async (mode, order) => {
    const f = setup();
    const firstEntered = deferred<void>(), secondEntered = deferred<void>(), releaseFirst = deferred<void>(), releaseSecond = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
      f.context.chatId = 'new';
      const chatId = f.host.chatId!, currentDelta = { ...delta, chatId, key: `${chatId}::0::0` };
      vi.spyOn(f.storage, 'getDeltas')
        .mockImplementationOnce(async () => { firstEntered.resolve(); await releaseFirst.promise; throw new Error('superseded refresh failed'); })
        .mockImplementationOnce(async () => { secondEntered.resolve(); await releaseSecond.promise; return [currentDelta]; });
      const copy = structuredClone(f.context.chat!);
      let settled = false;
      const result = (mode === 'generation' ? f.controller.generateInterceptor(copy) : f.controller.runRecallPreview()).finally(() => { settled = true; });
      const assertion = mode === 'preview'
        ? expect(result).resolves.toMatchObject({ chatId, wireText: expect.stringContaining('铜钥匙') })
        : expect(result).resolves.toBeUndefined();
      await firstEntered.promise;
      f.events.get('MESSAGE_SENT')!(f.context.chat!.length - 1);
      await secondEntered.promise;
      if (order === 'before') {
        releaseFirst.resolve(); await new Promise(resolve => setTimeout(resolve, 0));
        expect(settled).toBe(false);
      }
      releaseSecond.resolve();
      await vi.waitFor(() => expect(f.controller.getState().chatId).toBe(chatId));
      releaseFirst.resolve(); await assertion;
      expect(f.controller.getState().lastRecall).toMatchObject({ chatId, wireText: expect.stringContaining('铜钥匙') });
      if (mode === 'generation') {
        expect(copy).toEqual([f.context.chat!.at(-1)]);
        expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
      }
    } finally { releaseFirst.resolve(); releaseSecond.resolve(); await f.finish(); }
  });

  it.each([
    ['generation', false], ['preview', false], ['generation', true], ['preview', true],
  ] as const)('waits for the concurrent MESSAGE_SENT refresh on the first new-chat %s (latest fails: %s)', async (mode, fails) => {
    const f = setup();
    const firstEntered = deferred<void>(), secondEntered = deferred<void>(), releaseFirst = deferred<void>(), releaseSecond = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
      f.context.chatId = 'new';
      const chatId = f.host.chatId!, currentDelta = { ...delta, chatId, key: `${chatId}::0::0` };
      await f.storage.saveDelta(currentDelta);
      const error = new Error('latest refresh failed');
      vi.spyOn(f.storage, 'getOverrides').mockResolvedValue(createEmptyManualOverrides());
      vi.spyOn(f.storage, 'getDeltas')
        .mockImplementationOnce(async () => { firstEntered.resolve(); await releaseFirst.promise; return [currentDelta]; })
        .mockImplementationOnce(async () => { secondEntered.resolve(); await releaseSecond.promise; if (fails) throw error; return [currentDelta]; });
      const copy = structuredClone(f.context.chat!);
      let settled = false;
      const result = (mode === 'generation' ? f.controller.generateInterceptor(copy) : f.controller.runRecallPreview()).finally(() => { settled = true; });
      const assertion = fails ? expect(result).rejects.toBe(error) : mode === 'preview'
        ? expect(result).resolves.toMatchObject({ wireText: expect.stringContaining('铜钥匙') })
        : expect(result).resolves.toBeUndefined();
      await firstEntered.promise;
      f.events.get('MESSAGE_SENT')!(f.context.chat!.length - 1);
      await secondEntered.promise;
      releaseFirst.resolve(); await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(f.controller.getState().truncationPlan).toBeNull();
      releaseSecond.resolve(); await assertion;
      if (!fails) {
        expect(f.controller.getState()).toMatchObject({ chatId, truncationPlan: { truncatedFloorIds: [0, 1] }, lastRecall: { wireText: expect.stringContaining('铜钥匙') } });
        if (mode === 'generation') {
          expect(copy).toEqual([f.context.chat!.at(-1)]);
          expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
        }
      }
    } finally { releaseFirst.resolve(); releaseSecond.resolve(); await f.finish(); }
  });

  it.each(['generation', 'preview'] as const)('propagates a newer refresh failure even after its pending reference is cleared before the older %s refresh settles', async mode => {
    const f = setup(), entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const old = (await f.storage.getDeltas(f.host.chatId!))[0];
      f.context.chatId = 'new';
      const current = { ...old, chatId: f.host.chatId!, key: `${f.host.chatId}::0::0` };
      const error = new Error('latest refresh failed before older settlement');
      vi.spyOn(f.storage, 'getDeltas')
        .mockImplementationOnce(async () => { entered.resolve(); await release.promise; return [current]; })
        .mockRejectedValueOnce(error);
      const pending = mode === 'generation' ? f.controller.generateInterceptor(structuredClone(f.host.chat)) : f.controller.runRecallPreview();
      const rejected = expect(pending).rejects.toBe(error);
      await entered.promise;
      await expect(f.controller['refresh']()).rejects.toBe(error);
      expect(f.controller['latestRefresh']).toBeUndefined();
      release.resolve(); await rejected;
      expect(f.controller.getState().lastRecall).toBeNull();
    } finally { release.resolve(); await f.finish(); }
  });

  it('silently ignores a refresh rejection from a superseded preview', async () => {
    const f = setup();
    const entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async () => {
        entered.resolve(); await release.promise; throw new Error('old preview refresh failed');
      });
      const preview = f.controller.runRecallPreview();
      const assertion = expect(preview).resolves.toBeNull();
      await entered.promise;
      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      const snapshot = f.controller.getState().lastRecall;
      release.resolve(); await assertion;
      expect(f.controller.getState().lastRecall).toBe(snapshot);
      expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
    } finally { release.resolve(); await f.finish(); }
  });

  it('continues with BM25/PPR on embedding timeout and injects even if snapshot storage fails', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
    delta.upsertEntities[0].embedding = [1, 0]; await f.storage.saveDelta(delta);
    const preset = createDefaultEmbeddingPreset();
    await f.controller.updateSettings(settings => ({ ...settings, embeddingPresets: [preset], activeEmbeddingPresetId: preset.id }));
    const embed = vi.spyOn(f.embeddings, 'embed').mockRejectedValue(new DOMException('embedding timeout', 'TimeoutError'));
    vi.spyOn(f.storage, 'saveRecall').mockRejectedValue(new Error('quota exceeded'));
    const copy = structuredClone(f.context.chat!); await expect(f.controller.generateInterceptor(copy)).resolves.toBeUndefined();
    expect(copy).toHaveLength(1);
    expect(f.controller.getState().lastRecall).toMatchObject({ usedEmbedding: false, wireText: expect.stringContaining('铜钥匙') });
    expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(f.controller.getState().toasts.filter(toast => toast.level === 'warning')).toHaveLength(2);
    await f.finish();
  });

  it.each([
    ['no truncated floors', 1, 0, 'entity', [1, 0], 0],
    ['no historical vectors', 3, 0, 'entity', undefined, 0],
    ['empty historical vector', 3, 0, 'entity', [], 0],
    ['vector only in active window', 3, 2, 'entity', [1, 0], 0],
    ['historical entity vector', 3, 0, 'entity', [1, 0], 1],
    ['historical event vector', 3, 0, 'event', [1, 0], 1],
    ['historical span vector', 3, 0, 'span', [1, 0], 1],
  ] as const)('requests a query embedding only when usable: %s', async (_name, count, floorId, kind, vector, expectedCalls) => {
    const f = setup(count);
    try {
      f.extractor.extract = vi.fn(async input => createFloorDelta(input, model().replace('"verbatimQuotes":[]', '"verbatimQuotes":["林保管铜钥匙"]')));
      await f.controller.ready; await f.controller.extractFloor(floorId);
      const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
      const node = kind === 'entity' ? delta.upsertEntities[0] : kind === 'event' ? delta.upsertEvents[0] : delta.evidenceSpans[0];
      node.embedding = vector ? [...vector] : undefined; await f.storage.saveDelta(delta);
      const preset = createDefaultEmbeddingPreset();
      await f.controller.updateSettings(s => ({ ...s, embeddingPresets: [preset], activeEmbeddingPresetId: preset.id }));
      const embed = vi.spyOn(f.embeddings, 'embed').mockResolvedValue([[1, 0]]);
      const snapshot = await f.controller.runRecallPreview('林 铜钥匙');
      expect(snapshot).not.toBeNull();
      expect(snapshot!.truncationPlan.truncatedFloorIds.length > 0).toBe(count > 1);
      expect(embed).toHaveBeenCalledTimes(expectedCalls);
      expect(snapshot!.usedEmbedding).toBe(expectedCalls > 0);
      if (count === 1) expect(snapshot!.wireText).toBe('');
    } finally { await f.finish(); }
  });

  it.each(['abort rejection', 'late result'])('silently finishes superseded generation without clearing newer memory: %s', async mode => {
    const f = setup();
    const entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
      delta.upsertEntities[0].embedding = [1, 0]; await f.storage.saveDelta(delta);
      const preset = createDefaultEmbeddingPreset();
      await f.controller.updateSettings(s => ({ ...s, embeddingPresets: [preset], activeEmbeddingPresetId: preset.id }));
      let oldSignal: AbortSignal | undefined;
      const embed = vi.spyOn(f.embeddings, 'embed').mockResolvedValue([[1, 0]]).mockImplementationOnce(async (_preset, _texts, signal) => {
        oldSignal = signal; entered.resolve(); await release.promise;
        if (mode === 'abort rejection') signal!.throwIfAborted();
        return [[1, 0]];
      });
      const old = f.controller.generateInterceptor(structuredClone(f.context.chat!));
      const oldAssertion = expect(old).resolves.toBeUndefined();
      await entered.promise;
      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      expect(embed).toHaveBeenCalledTimes(2);
      expect(oldSignal!.aborted).toBe(true);
      expect(oldSignal!.reason).toMatchObject({ name: 'AbortError' });
      const snapshot = f.controller.getState().lastRecall!;
      const prompt = vi.mocked(f.context.setExtensionPrompt!);
      expect(prompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
      const calls = prompt.mock.calls.length;
      release.resolve(); await oldAssertion;
      expect(prompt).toHaveBeenCalledTimes(calls);
      expect(f.controller.getState().lastRecall).toBe(snapshot);
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'error' || toast.level === 'warning')).toEqual([]);
      // A current empty recall still clears memory normally.
      f.context.chat!.splice(0, 2);
      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      expect(f.controller.getState().lastRecall!.wireText).toBe('');
      expect(prompt).toHaveBeenLastCalledWith('memograph', '', 1, 1, false, 0);
      expect(prompt).toHaveBeenCalledTimes(calls + 2);
      expect(embed).toHaveBeenCalledTimes(2);
    } finally { release.resolve(); await f.finish(); }
  });

  it('keeps newer memory when an older generation resumes from refresh', async () => {
    const f = setup();
    const entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async chatId => {
        entered.resolve(); await release.promise; return getDeltas(chatId);
      });
      const oldCopy = structuredClone(f.context.chat!);
      const old = f.controller.generateInterceptor(oldCopy);
      await entered.promise;
      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      const snapshot = f.controller.getState().lastRecall!;
      const prompt = vi.mocked(f.context.setExtensionPrompt!);
      expect(prompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
      const calls = prompt.mock.calls.length;
      release.resolve(); await expect(old).resolves.toBeUndefined();
      expect(prompt).toHaveBeenCalledTimes(calls);
      expect(f.controller.getState().lastRecall).toBe(snapshot);
      expect(oldCopy).toEqual(f.context.chat);
    } finally { release.resolve(); await f.finish(); }
  });

  it('silently ignores a refresh rejection from a superseded generation', async () => {
    const f = setup();
    const entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const getDeltas = vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async () => {
        entered.resolve(); await release.promise; throw new Error('old refresh failed');
      });
      const reportError = vi.spyOn(f.controller, 'reportError');
      const clearMemory = vi.spyOn(f.controller, 'clearMemoryPrompt');
      const oldCopy = structuredClone(f.context.chat!);
      // Match the host interceptor error handling in src/index.ts.
      const old = f.controller.generateInterceptor(oldCopy).catch(error => {
        f.controller.reportError(error); f.controller.clearMemoryPrompt();
      });
      await entered.promise;
      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      const snapshot = f.controller.getState().lastRecall!;
      const prompt = vi.mocked(f.context.setExtensionPrompt!);
      expect(prompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
      const calls = prompt.mock.calls.length;
      release.resolve(); await old;
      expect(reportError).not.toHaveBeenCalled();
      expect(clearMemory).not.toHaveBeenCalled();
      expect(prompt).toHaveBeenCalledTimes(calls);
      expect(f.controller.getState().lastRecall).toBe(snapshot);
      expect(oldCopy).toEqual(f.context.chat);
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'error' || toast.level === 'warning')).toEqual([]);
      const currentError = new Error('current refresh failed');
      getDeltas.mockRejectedValueOnce(currentError);
      await expect(f.controller.generateInterceptor(structuredClone(f.context.chat!))).rejects.toBe(currentError);
    } finally { release.resolve(); await f.finish(); }
  });

  it('does not let an older preview resuming from refresh cancel a newer generation', async () => {
    const f = setup();
    const refreshEntered = deferred<void>(), releaseRefresh = deferred<void>();
    const embedEntered = deferred<void>(), releaseEmbed = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
      delta.upsertEntities[0].embedding = [1, 0]; await f.storage.saveDelta(delta);
      const preset = createDefaultEmbeddingPreset();
      await f.controller.updateSettings(s => ({ ...s, embeddingPresets: [preset], activeEmbeddingPresetId: preset.id }));
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async chatId => {
        refreshEntered.resolve(); await releaseRefresh.promise; return getDeltas(chatId);
      });
      let generationSignal: AbortSignal | undefined;
      const embed = vi.spyOn(f.embeddings, 'embed').mockResolvedValue([[1, 0]]).mockImplementationOnce(async (_preset, _texts, signal) => {
        generationSignal = signal; embedEntered.resolve(); await releaseEmbed.promise;
        signal!.throwIfAborted(); return [[1, 0]];
      });
      const preview = f.controller.runRecallPreview('旧预览');
      await refreshEntered.promise;
      const copy = structuredClone(f.context.chat!);
      const generation = f.controller.generateInterceptor(copy);
      await embedEntered.promise;
      const prompt = vi.mocked(f.context.setExtensionPrompt!);
      const calls = prompt.mock.calls.length;
      releaseRefresh.resolve();
      await expect(preview).resolves.toBeNull();
      expect(generationSignal!.aborted).toBe(false);
      expect(embed).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledTimes(calls);
      releaseEmbed.resolve(); await expect(generation).resolves.toBeUndefined();
      expect(copy).toHaveLength(1);
      expect(f.controller.getState().lastRecall!.wireText).toContain('铜钥匙');
      expect(prompt).toHaveBeenLastCalledWith('memograph', f.controller.getState().lastRecall!.wireText, 1, 1, false, 0);
      expect(prompt).toHaveBeenCalledTimes(calls + 1);
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'error' || toast.level === 'warning')).toEqual([]);
    } finally { releaseRefresh.resolve(); releaseEmbed.resolve(); await f.finish(); }
  });

  it.each([
    ['Error', new Error('host token counter failed')],
    ['jqXHR', { status: 403, statusText: 'Forbidden' }],
  ])('falls back to local token estimates and injects memory on host %s rejection', async (_name, error) => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const counter = f.context.getTokenCountAsync = vi.fn().mockRejectedValue(error);
      const log = vi.spyOn(devLogger, 'log');
      await expect(f.host.countTokens('测试文本')).resolves.toBeUndefined();
      expect(counter).toHaveBeenLastCalledWith('测试文本', 0);
      expect(log).toHaveBeenLastCalledWith('warn', 'host', '宿主 Token 计数失败，降级使用本地估算', error);

      counter.mockClear();
      const prompt = vi.mocked(f.context.setExtensionPrompt!); prompt.mockClear();
      const reportError = vi.spyOn(f.controller, 'reportError');
      const clearMemory = vi.spyOn(f.controller, 'clearMemoryPrompt');
      const copy = structuredClone(f.context.chat!);
      // Match the host interceptor error handling in src/index.ts.
      await expect(f.controller.generateInterceptor(copy).catch(error => {
        f.controller.reportError(error); f.controller.clearMemoryPrompt();
      })).resolves.toBeUndefined();
      const snapshot = f.controller.getState().lastRecall!;
      expect(snapshot.wireText).toContain('铜钥匙');
      expect(snapshot.tokenUsage.totalUsed).toBeLessThanOrEqual(snapshot.tokenUsage.totalBudget);
      expect(counter).toHaveBeenCalledWith(snapshot.wireText, 0);
      expect(copy).toHaveLength(1);
      expect(prompt).toHaveBeenLastCalledWith('memograph', snapshot.wireText, 1, 1, false, 0);
      expect(reportError).not.toHaveBeenCalled();
      expect(clearMemory).not.toHaveBeenCalled();
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'error' || toast.level === 'warning')).toEqual([]);
    } finally { await f.finish(); }
  });

  it('silently ignores a token-count rejection from a superseded generation', async () => {
    const f = setup();
    const entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const countTokens = vi.spyOn(f.host, 'countTokens').mockResolvedValue(1).mockImplementationOnce(async () => {
        entered.resolve(); await release.promise; throw new Error('old token counter failed');
      });
      // Match the host interceptor error handling in src/index.ts.
      const old = f.controller.generateInterceptor(structuredClone(f.context.chat!)).catch(error => {
        f.controller.reportError(error); f.controller.clearMemoryPrompt();
      });
      await entered.promise;
      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      const snapshot = f.controller.getState().lastRecall!;
      const prompt = vi.mocked(f.context.setExtensionPrompt!);
      expect(prompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
      const calls = prompt.mock.calls.length;
      release.resolve(); await old;
      expect(prompt).toHaveBeenCalledTimes(calls);
      expect(f.controller.getState().lastRecall).toBe(snapshot);
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'error' || toast.level === 'warning')).toEqual([]);
      const currentError = new Error('current token counter failed');
      countTokens.mockRejectedValueOnce(currentError);
      await expect(f.controller.generateInterceptor(structuredClone(f.context.chat!))).rejects.toBe(currentError);
    } finally { release.resolve(); await f.finish(); }
  });

  it('does not reinject a completed recall after MESSAGE_EDITED clears memory', async () => {
    const f = setup();
    let off: (() => void) | undefined;
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const prompt = vi.mocked(f.context.setExtensionPrompt!); prompt.mockClear();
      let scheduled = false, edited = false, recalledWire = '';
      off = f.controller.subscribe(state => {
        if (!state.lastRecall || scheduled) return;
        scheduled = true; recalledWire = state.lastRecall.wireText;
        // Run after computeRecall returns, before generateInterceptor resumes.
        queueMicrotask(() => {
          f.context.chat![0].mes = '编辑后已经没有钥匙';
          f.events.get('MESSAGE_EDITED')!(0); edited = true;
        });
      });
      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      expect(edited).toBe(true); expect(recalledWire).toContain('铜钥匙');
      expect(prompt).toHaveBeenCalledTimes(2);
      expect(prompt.mock.calls.every(([, text]) => text === '')).toBe(true);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[0].status).toBe('stale_edit'));
    } finally { off?.(); await f.finish(); }
  });

  it('syncs regex before filtering, honors host disable, disables on disposal and re-enables on startup', async () => {
    const f = setup(7); await f.controller.ready;
    await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex', alwaysKeepFloor0: true, keepRecentFloors: 2 } }));
    const rule = () => (f.host.extensionSettings.regex as Array<Record<string, unknown>>).find(rule => rule.id === MANAGED_TRUNCATION_REGEX_ID)!;
    expect(rule().maxDepth).toBe(5);
    f.events.get('GENERATION_AFTER_COMMANDS')!('swipe'); expect(rule().maxDepth).toBe(4);
    f.events.get('GENERATION_AFTER_COMMANDS')!('continue'); expect(rule().maxDepth).toBe(4);
    f.events.get('GENERATION_ENDED')!(); expect(rule().maxDepth).toBe(5);
    rule().disabled = true;
    await f.controller.runRecallPreview(); expect(f.controller.getState().truncationPlan!.sentFloorIds).toEqual([0, 1, 2, 3, 4, 5, 6]);
    await f.controller.generateInterceptor(structuredClone(f.context.chat!)); expect(rule().disabled).toBe(true);
    rule().disabled = false; f.host.extensionSettings.disabledExtensions = ['regex'];
    expect(f.host.isManagedRegexActive(MANAGED_TRUNCATION_REGEX_ID)).toBe(false);
    await f.controller.runRecallPreview(); expect(f.controller.getState().truncationPlan!.truncatedFloorIds).toEqual([]);
    f.controller.dispose(); expect(rule().disabled).toBe(true);
    f.host.extensionSettings.disabledExtensions = [];
    const second = new MemoGraphRuntimeController(f.host, f.storage); await second.ready; expect(rule().disabled).toBe(false);
    second.dispose(); await f.storage.close();
  });

  it('disables and saves managed regex on pagehide and beforeunload', async () => {
    const windowTarget = new EventTarget(); vi.stubGlobal('window', windowTarget);
    const f = setup(); await f.controller.ready;
    await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex' } }));
    const rule = (f.host.extensionSettings.regex as Array<Record<string, unknown>>)[0];
    windowTarget.dispatchEvent(new Event('pagehide')); expect(rule.disabled).toBe(true);
    await f.controller.syncTruncationRegexNow(); expect(rule.disabled).toBe(false);
    windowTarget.dispatchEvent(new Event('beforeunload')); expect(rule.disabled).toBe(true);
    expect(f.context.saveSettingsDebounced).toHaveBeenCalled(); await f.finish();
  });

  it('aligns actual swipe/continue sends to the same excluded floor IDs', async () => {
    const f = setup(6); f.context.chat![0].is_system = true; f.context.chat![2].is_system = true;
    await f.controller.ready;
    for (const type of ['swipe', 'regenerate', 'continue']) {
      const copy = f.context.chat!.filter(message => !message.is_system).map((message, index) => ({ ...message, index }));
      if (type === 'swipe') copy.pop();
      await f.controller.generateInterceptor(copy, type);
      const sent = f.controller.getState().truncationPlan!.sentFloorIds;
      expect(copy.map(message => message.mes)).toEqual(sent.map(id => f.context.chat![id].mes));
      expect(new Set(copy.map(message => message.index)).size).toBe(copy.length);
      if (type === 'swipe') expect(f.controller.getState().truncationPlan!.truncatedFloorIds).not.toContain(5);
    }
    // ST regenerate deletes the answer before invoking the interceptor.
    f.events.get('GENERATION_AFTER_COMMANDS')!('regenerate'); f.context.chat!.pop(); f.events.get('MESSAGE_DELETED')!(5);
    const copy = f.context.chat!.filter(message => !message.is_system).map((message, index) => ({ ...message, index }));
    await f.controller.generateInterceptor(copy, 'regenerate'); expect(copy[0].mes).toBe(f.context.chat!.at(-1)!.mes);
    await f.finish();
  });

  it.each(['mark_stale', 'debounce_auto'] as const)('preserves an MVU update during first extraction (%s)', async action => {
    const f = setup(); await f.controller.ready;
    await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mvuChangeAction: action, mvuDebounceSec: 0.01 } }));
    const entered = deferred<void>(), gate = deferred<void>(); let calls = 0;
    f.extractor.extract = vi.fn(async input => { calls++; if (calls === 1) { entered.resolve(); await gate.promise; } return createFloorDelta(input, model()); });
    const extraction = f.controller.extractFloor(0); await entered.promise;
    f.context.chat![0].variables = { x: 2 };
    f.events.get('mag_variable_update_ended')!({ stat_data: { x: 2 } }, { stat_data: { x: 1 } });
    gate.resolve(); await extraction;
    if (action === 'debounce_auto') {
      await vi.waitFor(() => expect(f.extractor.extract).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(f.controller.getState().chronicle[0].status).toBe('ok'));
    } else {
      expect(f.controller.getState().chronicle[0].status).toBe('stale_mvu');
      expect(f.extractor.extract).toHaveBeenCalledTimes(1);
    }
    expect((await f.storage.getDeltas(f.host.chatId!))[0].status).toBe(action === 'debounce_auto' ? 'ok' : 'stale_mvu');
    await f.finish();
  });

  it.each([
    ['empty', 10], ['old', 10], ['empty', 110], ['old', 110], ['old', 250],
  ] as const)('marks an extracted floor stale after MVUbeta writes after its event (%s snapshot, %ims)', async (temporary, delay) => {
    const f = setup();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      expect(f.controller.getState().chronicle[0].status).toBe('ok');
      f.context.chat![0].variables = temporary === 'empty' ? [{}] : [{ stat_data: { x: 1 } }];
      f.events.get('mag_variable_update_ended')!();
      timer = setTimeout(() => { f.context.chat![0].variables = [{ stat_data: { x: 2 } }]; }, delay);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[0]).toMatchObject({ status: 'stale_mvu', mvuChangedSinceExtract: true }));
      expect((await f.storage.getDeltas(f.host.chatId!))[0].status).toBe('stale_mvu');
      expect(f.extractor.extract).toHaveBeenCalledOnce();
    } finally { clearTimeout(timer); await f.finish(); }
  });

  it.each([false, true])('does not wait when MVU completes before MESSAGE_RECEIVED (changed: %s)', async changed => {
    const f = setup(2);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 20_000 }, compatibility: { ...s.compatibility, settleDelayMs: 0 } }));
      const wait = vi.spyOn(MvuObserver.prototype, 'waitForUpdate').mockResolvedValue();
      const stages: string[] = [], off = f.controller.subscribe(state => { stages.push(...state.activeJobs.map(job => job.stage)); });
      try {
        f.context.chat![1].variables = [{ stat_data: { x: changed ? 2 : 1 } }];
        f.events.get('GENERATION_ENDED')!();
        f.events.get('mag_variable_update_ended')!();
        await new Promise(resolve => setTimeout(resolve, changed ? 0 : 280));
        f.events.get('MESSAGE_RECEIVED')!(1);
        await vi.waitFor(() => expect(f.controller.getState().chronicle[1].status).toBe('ok'));
        expect(wait).not.toHaveBeenCalled();
        expect(stages).not.toContain('waiting_mvu');
        expect(f.extractor.extract).toHaveBeenCalledOnce();
        expect(vi.mocked(f.extractor.extract).mock.calls[0][0].mvuSnapshot).toEqual({ x: changed ? 2 : 1 });
      } finally { off(); }
    } finally { await f.finish(); }
  });

  it('waits when valid adjacent snapshots differ without a completion event', async () => {
    const f = setup(2);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 20_000 } }));
      const wait = vi.spyOn(MvuObserver.prototype, 'waitForUpdate').mockResolvedValue();
      f.context.chat![1].variables = [{ stat_data: { x: 2 } }];
      await f.controller.extractFloor(1);
      expect(wait).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0].mvuSnapshot).toEqual({ x: 2 });
    } finally { await f.finish(); }
  });

  it('waits for the new last floor to replace inherited valid variables after an early completion event', async () => {
    const f = setup(1);
    let received: ReturnType<typeof setTimeout> | undefined, written: ReturnType<typeof setTimeout> | undefined;
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 500 }, compatibility: { ...s.compatibility, settleDelayMs: 0 } }));
      f.context.chat!.push({ mes: 'new last floor', variables: { x: 1 } });
      f.events.get('mag_variable_update_ended')!();
      received = setTimeout(() => f.events.get('MESSAGE_RECEIVED')!(1), 5);
      written = setTimeout(() => { f.context.chat![1].variables = { x: 2 }; }, 110);
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ floorId: 1, stage: 'waiting_mvu' })), { timeout: 100, interval: 5 });
      expect(f.extractor.extract).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(f.controller.getState().chronicle[1]?.status).toBe('ok'), { timeout: 400, interval: 10 });
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0].mvuSnapshot).toEqual({ x: 2 });
    } finally { clearTimeout(received); clearTimeout(written); await f.finish(); }
  });

  it('waits again after a completed floor is replaced with a new message at the same swipe', async () => {
    const f = setup(2);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 500 }, compatibility: { ...s.compatibility, settleDelayMs: 0 } }));
      f.context.chat![1].variables = { x: 2 };
      f.events.get('mag_variable_update_ended')!(); await new Promise(resolve => setTimeout(resolve, 0));
      const replacement = { mes: 'replacement', variables: { x: 2 }, swipe_id: 0 };
      f.context.chat![1] = replacement;
      const completed = vi.spyOn(MvuObserver.prototype, 'hasCompletedUpdate');
      f.events.get('MESSAGE_RECEIVED')!(1);
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ floorId: 1, stage: 'waiting_mvu' })), { interval: 5 });
      expect(completed).toHaveBeenCalledWith(f.host.chatId, 1, 0, replacement);
      expect(f.extractor.extract).not.toHaveBeenCalled();
      f.context.chat![1].variables = { x: 3 }; f.events.get('mag_variable_update_ended')!();
      await vi.waitFor(() => expect(f.controller.getState().chronicle[1].status).toBe('ok'));
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0].mvuSnapshot).toEqual({ x: 3 });
    } finally { await f.finish(); }
  });

  it('does not bind refresh snapshots to a replacement message at the same floor and swipe', async () => {
    const f = setup(2), entered = deferred<void>(), release = deferred<void>();
    let written: ReturnType<typeof setTimeout> | undefined;
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 500 }, compatibility: { ...s.compatibility, settleDelayMs: 0 } }));
      f.context.chat![1].variables = { x: 9 };
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async chatId => {
        entered.resolve(); await release.promise; return getDeltas(chatId);
      });
      const refresh = f.controller.updateSettings(s => s);
      await entered.promise;
      f.context.chat![1] = { mes: 'replacement body', variables: { x: 1 }, swipe_id: 0 };
      release.resolve(); await refresh;
      f.events.get('mag_variable_update_ended')!();
      f.events.get('MESSAGE_RECEIVED')!(1);
      written = setTimeout(() => { f.context.chat![1].variables = { x: 2 }; }, 110);
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ floorId: 1, stage: 'waiting_mvu' })), { timeout: 100, interval: 5 });
      expect(f.extractor.extract).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(f.controller.getState().chronicle[1]?.status).toBe('ok'), { timeout: 400, interval: 10 });
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0]).toMatchObject({ cleanedProse: 'replacement body', mvuSnapshot: { x: 2 } });
    } finally { release.resolve(); clearTimeout(written); await f.finish(); }
  });

  it('does not bind an extraction snapshot to a message replaced during the MVU read', async () => {
    const f = setup(2), reading = deferred<void>(), snapshot = deferred<unknown>(), extracting = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready;
      const original = f.context.chat![1];
      const track = vi.spyOn(MvuObserver.prototype, 'track');
      let firstRead = true;
      vi.stubGlobal('Mvu', { getMvuData: ({ message_id }: { message_id: number }) => {
        if (message_id === 1 && firstRead) { firstRead = false; reading.resolve(); return snapshot.promise; }
        return f.context.chat![message_id].variables;
      } });
      vi.mocked(f.extractor.extract).mockImplementationOnce(async () => {
        extracting.resolve(); await release.promise; throw new DOMException('已取消', 'AbortError');
      });
      const extraction = f.controller.extractFloor(1), rejected = expect(extraction).rejects.toMatchObject({ name: 'AbortError' });
      await reading.promise;
      f.context.chat![1] = { ...original, mes: 'replacement body', swipe_id: 0 };
      snapshot.resolve({ x: 9 }); await extracting.promise;
      const observer = track.mock.contexts[0] as MvuObserver;
      f.events.get('mag_variable_update_ended')!();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(observer.hasCompletedUpdate(f.host.chatId!, 1, 0)).toBe(false);
      release.resolve(); await rejected;
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual([]);
    } finally { snapshot.resolve({ x: 9 }); release.resolve(); await f.finish(); }
  });

  it('does not persist a normally returned extraction after replacement during the MVU read', async () => {
    const f = setup(2), reading = deferred<void>(), snapshot = deferred<unknown>();
    try {
      await f.controller.ready;
      const original = f.context.chat![1];
      const save = vi.spyOn(f.storage, 'saveDelta');
      let firstRead = true;
      vi.stubGlobal('Mvu', { getMvuData: ({ message_id }: { message_id: number }) => {
        if (message_id === 1 && firstRead) { firstRead = false; reading.resolve(); return snapshot.promise; }
        return f.context.chat![message_id].variables;
      } });
      const extraction = f.controller.extractFloor(1), rejected = expect(extraction).rejects.toThrow('抽取结果已过期，未写入');
      await reading.promise;
      f.context.chat![1] = { ...original, mes: 'replacement body', variables: { x: 2 }, swipe_id: 0 };
      snapshot.resolve({ x: 9 });
      await rejected;
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0]).toMatchObject({ cleanedProse: original.mes, mvuSnapshot: { x: 9 } });
      expect(save).not.toHaveBeenCalled();
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual([]);
    } finally { snapshot.resolve({ x: 9 }); await f.finish(); }
  });

  it.each([1, 2])('does not persist after same-swipe replacement during the final MVU read (latest x: %s)', async latestX => {
    const f = setup(2), reading = deferred<void>(), snapshot = deferred<unknown>();
    try {
      await f.controller.ready;
      const original = f.context.chat![1]; original.swipe_id = 0;
      const save = vi.spyOn(f.storage, 'saveDelta');
      let reads = 0;
      vi.stubGlobal('Mvu', { getMvuData: ({ message_id }: { message_id: number }) => {
        if (message_id === 1 && ++reads === 2) { reading.resolve(); return snapshot.promise; }
        return f.context.chat![message_id].variables;
      } });
      const extraction = f.controller.extractFloor(1), rejected = expect(extraction).rejects.toThrow('抽取结果已过期，未写入');
      await reading.promise;
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      f.context.chat![1] = { ...original, variables: { x: latestX } };
      snapshot.resolve({ x: latestX });
      await rejected;
      expect(save).not.toHaveBeenCalled();
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual([]);
    } finally { snapshot.resolve({ x: latestX }); await f.finish(); }
  });

  it('keeps an early completion for the replacement while cancelling the old waiting job', async () => {
    const f = setup(2);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 500 }, compatibility: { ...s.compatibility, settleDelayMs: 0 } }));
      const wait = vi.spyOn(MvuObserver.prototype, 'waitForUpdate');
      const old = f.controller.extractFloor(1), rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ stage: 'waiting_mvu' })), { interval: 5 });
      f.context.chat![1] = { mes: 'replacement body', variables: { x: 2 }, swipe_id: 0 };
      f.events.get('mag_variable_update_ended')!(); await new Promise(resolve => setTimeout(resolve, 0));
      const completed = vi.spyOn(MvuObserver.prototype, 'hasCompletedUpdate');
      f.events.get('MESSAGE_RECEIVED')!(1);
      await rejected;
      await vi.waitFor(() => expect(f.controller.getState().chronicle[1]?.status).toBe('ok'), { timeout: 100, interval: 5 });
      expect(wait).toHaveBeenCalledOnce();
      expect(completed).toHaveLastReturnedWith(true);
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0]).toMatchObject({ cleanedProse: 'replacement body', mvuSnapshot: { x: 2 } });
    } finally { await f.finish(); }
  });

  it('replaces a waiting job when the same floor and swipe receive a new message object', async () => {
    const f = setup(2);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 500 } }));
      const old = f.controller.extractFloor(1), rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ stage: 'waiting_mvu' })), { interval: 5 });
      expect(f.controller.extractFloor(1)).toBe(old);
      f.context.chat![1] = { mes: 'replacement body', variables: { x: 1 }, swipe_id: 0 };
      const replacement = f.controller.extractFloor(1);
      expect(replacement).not.toBe(old);
      await rejected;
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ stage: 'waiting_mvu' })), { interval: 5 });
      f.context.chat![1].variables = { x: 2 }; f.events.get('mag_variable_update_ended')!();
      await replacement;
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0]).toMatchObject({ cleanedProse: 'replacement body', mvuSnapshot: { x: 2 } });
      expect(await f.storage.getDeltas(f.host.chatId!)).toHaveLength(1);
    } finally { await f.finish(); }
  });

  it.each(['message', 'swipe'])('rejects a waiting job whose %s changed before waitForUpdate returned', async identity => {
    const f = setup(2), release = deferred<void>();
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true } }));
      const wait = vi.spyOn(MvuObserver.prototype, 'waitForUpdate').mockImplementation(() => release.promise);
      const extraction = f.controller.extractFloor(1), rejected = expect(extraction).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce(), { interval: 5 });
      if (identity === 'message') f.context.chat![1] = { mes: 'replacement body', variables: { x: 2 }, swipe_id: 0 };
      else f.context.chat![1].swipe_id = 1;
      release.resolve(); await rejected;
      expect(f.extractor.extract).not.toHaveBeenCalled();
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual([]);
    } finally { release.resolve(); await f.finish(); }
  });

  it('wakes waiting_mvu after an unchanged completion event before the 500ms timeout', async () => {
    const f = setup(2);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 500 }, compatibility: { ...s.compatibility, settleDelayMs: 0 } }));
      f.events.get('MESSAGE_RECEIVED')!(1);
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ floorId: 1, stage: 'waiting_mvu' })), { interval: 5 });
      expect(f.extractor.extract).not.toHaveBeenCalled();
      f.events.get('mag_variable_update_ended')!();
      await vi.waitFor(() => expect(f.controller.getState().chronicle[1].status).toBe('ok'), { timeout: 400, interval: 10 });
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0].mvuSnapshot).toEqual({ x: 1 });
      expect(f.controller.getState().devLogs.some(log => log.message === 'MVU 变更归属')).toBe(false);
    } finally { await f.finish(); }
  });

  it.each(['previous floor', 'detected chat', 'edited floor'] as const)('waits for secondary MVU processing based on the %s', async source => {
    const f = setup(2);
    const release = deferred<void>();
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 20_000 }, compatibility: { ...s.compatibility, settleDelayMs: 0 } }));
      if (source === 'edited floor') {
        f.context.chat![1].variables = [{ x: 2 }];
        f.events.get('mag_variable_update_ended')!();
        await new Promise(resolve => setTimeout(resolve, 0));
        f.context.chat![1].mes += ' edited';
        f.events.get('MESSAGE_EDITED')!(1);
        await f.controller.runRecallPreview();
      } else {
        f.context.chat![1].variables = [{}];
        if (source === 'detected chat') f.context.chat![0].variables = [{}];
      }
      const wait = vi.spyOn(MvuObserver.prototype, 'waitForUpdate').mockImplementation(() => release.promise);
      const extraction = f.controller.extractFloor(1);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(wait).toHaveBeenCalledOnce();
      expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ floorId: 1, stage: 'waiting_mvu' }));
      expect(f.extractor.extract).not.toHaveBeenCalled();
      f.context.chat![1].variables = [{ x: 3 }];
      release.resolve(); await extraction;
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0].mvuSnapshot).toEqual({ x: 3 });
    } finally { release.resolve(); await f.finish(); }
  });

  it('does not wait in a plain-text chat without MVU data', async () => {
    const f = setup(2);
    try {
      f.context.chat!.forEach(message => { message.variables = [{}]; });
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true } }));
      const wait = vi.spyOn(MvuObserver.prototype, 'waitForUpdate').mockResolvedValue();
      await f.controller.extractFloor(1);
      expect(wait).not.toHaveBeenCalled();
      expect(f.extractor.extract).toHaveBeenCalledOnce();
    } finally { await f.finish(); }
  });

  it.each(['empty', 'old'])('waits for delayed secondary MVU processing until the event write reaches message variables (%s snapshot)', async temporary => {
    const f = setup(2);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mode: 'auto_async', autoWaitMvu: true, mvuWaitTimeoutMs: 20_000 }, compatibility: { ...s.compatibility, settleDelayMs: 0 } }));
      const wait = vi.spyOn(MvuObserver.prototype, 'waitForUpdate');
      f.events.get('MESSAGE_RECEIVED')!(1);
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toContainEqual(expect.objectContaining({ floorId: 1, stage: 'waiting_mvu' })));
      expect(wait).toHaveBeenCalledOnce(); expect(f.extractor.extract).not.toHaveBeenCalled();
      f.context.chat![1].variables = temporary === 'empty' ? [{}] : [{ stat_data: { x: 1 } }];
      f.events.get('mag_variable_update_ended')!();
      timer = setTimeout(() => { f.context.chat![1].variables = [{ stat_data: { x: 2 } }]; }, 10);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[1].status).toBe('ok'));
      expect(wait).toHaveBeenCalledOnce(); expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect(vi.mocked(f.extractor.extract).mock.calls[0][0].mvuSnapshot).toEqual({ x: 2 });
      expect(f.controller.getState().activeJobs).toEqual([]);
    } finally { clearTimeout(timer); await f.finish(); }
  });

  it('refreshes stale MVU state when the workbench opens after a silent replaceMvuData', async () => {
    const f = setup();
    try {
      const mvu = { replaceMvuData: (data: unknown, options: { message_id: number }) => { f.context.chat![options.message_id].variables = [data]; } };
      vi.stubGlobal('Mvu', mvu);
      await f.controller.ready; await f.controller.extractFloor(0);
      expect(f.controller.getState().chronicle[0]).toMatchObject({ status: 'ok', mvuChangedSinceExtract: false });
      mvu.replaceMvuData({ stat_data: { x: 2 } }, { message_id: 0 });
      f.controller.openWorkbench('chronicle');
      expect(f.controller.getState()).toMatchObject({ workbenchOpen: true, activeTab: 'chronicle' });
      await vi.waitFor(() => expect(f.controller.getState().chronicle[0]).toMatchObject({ status: 'stale_mvu', mvuChangedSinceExtract: true }));
    } finally { await f.finish(); }
  });

  it.each(['MESSAGE_EDITED', 'MESSAGE_SWIPED'])('marks two following floors and entity references stale on %s, then re-extracts stale cache entries', async event => {
    const f = setup(6); await f.controller.ready;
    f.extractor.extract = vi.fn(async input => createFloorDelta(input, input.floorId === 3 ? empty : model()));
    for (let floor = 0; floor < 6; floor++) await f.controller.extractFloor(floor);
    if (event === 'MESSAGE_EDITED') f.context.chat![0].mes += '修改'; else f.context.chat![0].swipe_id = 1;
    f.events.get(event)!(0);
    await vi.waitFor(async () => {
      const rows = await f.storage.getDeltas(f.host.chatId!);
      expect(rows.filter(delta => [1, 2, 4, 5].includes(delta.floorId)).every(delta => delta.status === 'stale_edit')).toBe(true);
    });
    expect((await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 3)!.status).toBe('ok');
    await f.controller.runRecallPreview(); const calls = vi.mocked(f.extractor.extract).mock.calls.length;
    await f.controller.extractFloor(1); expect(f.extractor.extract).toHaveBeenCalledTimes(calls + 1);
    expect(f.controller.getState().chronicle[1].status).toBe('ok'); await f.finish();
  });

  it('marks strong references stale after re-extraction without propagating unchanged entity definitions', async () => {
    const f = setup(5);
    try {
      await f.controller.ready;
      for (let id = 0; id < 5; id++) await f.controller.extractFloor(id);
      const rows = await f.storage.getDeltas(f.host.chatId!);
      const source = rows.find(delta => delta.floorId === 0)!, dependent = rows.find(delta => delta.floorId === 3)!;
      dependent.resolveLoopIds = [{ eventId: source.upsertEvents[0].id, status: 'resolved', resolvedAtFloor: 3 }];
      await f.storage.saveDelta(dependent);
      await f.controller['refresh']();
      f.extractor.extract = vi.fn(async input => createFloorDelta(input, model('林将铜钥匙交给顾')));
      await f.controller.reextractFloor(0);
      expect(f.controller.getState().chronicle.slice(1).map(row => row.status)).toEqual(['stale_edit', 'stale_edit', 'stale_edit', 'ok']);
    } finally { await f.finish(); }
  });

  it('unlocks without retaining complete old snapshots, and preserves real manual fields', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const entityId = [...f.controller.getState().projectedGraph!.entities.keys()][0];
    await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId });
    expect((await f.storage.getOverrides(f.host.chatId!)).entityPatches[entityId]).toBeUndefined();
    expect((await f.storage.getOverrides(f.host.chatId!)).lockedSnapshots!.entities[entityId]).toMatchObject({ summary: '旧摘要', locked: true });
    f.extractor.extract = vi.fn(async input => createFloorDelta(input, model('林保管铜钥匙', '楼1的新摘要')));
    await f.controller.extractFloor(1); expect(f.controller.getState().projectedGraph!.entities.get(entityId)!.summary).toBe('旧摘要');
    await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId });
    expect((await f.storage.getOverrides(f.host.chatId!)).entityPatches[entityId]).toBeUndefined();
    expect(f.controller.getState().projectedGraph!.entities.get(entityId)!.summary).toBe('楼1的新摘要');
    await f.controller.applyManualOverride({ type: 'patch_entity', entityId, patch: { name: '人工姓名' } });
    await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId });
    await f.controller.reextractFloor(0);
    await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId });
    expect((await f.storage.getOverrides(f.host.chatId!)).entityPatches[entityId]).toEqual({ id: entityId, name: '人工姓名' });
    expect(f.controller.getState().projectedGraph!.entities.get(entityId)).toMatchObject({ name: '人工姓名', summary: '楼1的新摘要' }); await f.finish();
  });

  it('projects only truncated deltas, excluding active entity summaries and loop/edge updates', async () => {
    const f = setup(2); await f.controller.ready; await f.controller.extractFloor(0);
    const first = (await f.storage.getDeltas(f.host.chatId!))[0], entityId = first.upsertEntities[0].id, eventId = first.upsertEvents[0].id;
    first.upsertEdges = [{ id: 'state', kind: 'STATE', fromId: entityId, toId: eventId, label: '保管', validFromFloor: 0, sourceFloor: 0, sourceSwipeId: 0, weight: 1 }]; await f.storage.saveDelta(first);
    f.extractor.extract = vi.fn(async input => ({ ...createFloorDelta(input, model('活跃事件', '仅活跃窗口的新事实')), invalidateEdgeIds: [{ edgeId: 'state', invalidAtFloor: 1 }], resolveLoopIds: [{ eventId, status: 'resolved' as const, resolvedAtFloor: 1 }] }));
    await f.controller.extractFloor(1);
    expect(f.controller.getState().projectedGraph!.entities.get(entityId)!.summary).toBe('仅活跃窗口的新事实');
    const snapshot = await f.controller.runRecallPreview('林铜钥匙');
    expect(snapshot!.wireText).toContain('旧摘要'); expect(snapshot!.wireText).toContain('[f0,now)'); expect(snapshot!.wireText).toContain(' open ');
    expect(snapshot!.wireText).not.toMatch(/仅活跃窗口|resolved|\[f\d+,f1\)/); await f.finish();
  });

  it('re-encodes in priority order until host token count meets the hard limit', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const count = vi.fn(async (text: string) => text.length * 10); f.context.getTokenCountAsync = count;
    await f.controller.updateSettings(s => ({ ...s, budget: { ...s.budget, totalTokens: 500 } }));
    await f.controller.generateInterceptor(structuredClone(f.context.chat!));
    const wire = f.controller.getState().lastRecall!.wireText;
    expect(wire.length * 10).toBeLessThanOrEqual(500); expect(count.mock.calls[0][0].length * 10).toBeGreaterThan(500); await f.finish();
  });

  it('isolates delta/override/recall/export for two accounts using the same database and chat', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0); await f.controller.runRecallPreview();
    const alice = f.host.chatId!;
    await f.controller.applyManualOverride({ type: 'delete_event', eventId: 'alice-only' });
    f.context.currentUser = { handle: 'bob' }; f.events.get('CHAT_CHANGED')!(); await f.controller.runRecallPreview();
    const bob = f.host.chatId!; expect(bob).not.toBe(alice);
    expect(await f.storage.getDeltas(bob)).toEqual([]); expect(await f.storage.getOverrides(bob)).toEqual(createEmptyManualOverrides());
    const exported = JSON.parse(await f.controller.exportChatMemoryJson()); expect(exported.deltas).toEqual([]); expect(exported.manualOverrides.deletedEventIds).toEqual([]);
    expect((await f.storage.getLatestRecall(alice))!.chatId).toBe(alice); expect((await f.storage.getLatestRecall(bob))!.chatId).toBe(bob);
    expect(await f.storage.getDeltas(alice)).toHaveLength(1); await f.finish();
  });

  it('jumps through host pagination while closing the workbench', async () => {
    const f = setup(); await f.controller.ready; const execute = vi.fn(async () => ({})); f.context.executeSlashCommandsWithOptions = execute;
    expect(execute).not.toHaveBeenCalled();
    f.context.SlashCommandParser = { addCommandObject: vi.fn(), commands: { 'chat-jump': {} } };
    f.controller.openWorkbench(); f.controller.jumpToFloor(500); expect(execute).toHaveBeenCalledWith('/chat-jump 500'); expect(f.controller.getState().workbenchOpen).toBe(false); await f.finish();
  });
});

it('stores event/edge locks only as snapshots and preserves manual fields on unlock', async () => {
  const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
  const delta = (await f.storage.getDeltas(f.host.chatId!))[0], entityId = delta.upsertEntities[0].id, eventId = delta.upsertEvents[0].id;

  delta.upsertEdges = [{ id: 'edge', kind: 'KNOWS', fromId: entityId, toId: eventId, label: '知道', sourceFloor: 0, sourceSwipeId: 0, validFromFloor: 0, weight: 1 }]; await f.storage.saveDelta(delta); await f.controller.runRecallPreview();
  await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
  expect((await f.storage.getOverrides(f.host.chatId!)).lockedSnapshots!.events[eventId]).toMatchObject({ locked: true });
  await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
  expect((await f.storage.getDeltas(f.host.chatId!))[0].upsertEvents[0].locked).toBeUndefined();
  await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { causalNotes: '人工动机' } });
  await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
  await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
  await f.controller.applyManualOverride({ type: 'patch_edge', edgeId: 'edge', patch: { detail: '人工关系细节' } });
  await f.controller.applyManualOverride({ type: 'toggle_lock_edge', edgeId: 'edge' });
  await f.controller.applyManualOverride({ type: 'toggle_lock_edge', edgeId: 'edge' });
  const overrides = await f.storage.getOverrides(f.host.chatId!);
  expect(overrides.eventPatches[eventId]).toEqual({ id: eventId, causalNotes: '人工动机' }); expect(overrides.edgePatches.edge).toEqual({ id: 'edge', detail: '人工关系细节' });
  await f.finish();
});

it('does not re-enable an orphan rule when disposal happens during account initialization', async () => {
  const gate = deferred<void>(); vi.spyOn(HostBridge.prototype, 'initializeAccount').mockImplementation(() => gate.promise);
  const f = setup(); f.host.extensionSettings.regex = [{ id: MANAGED_TRUNCATION_REGEX_ID, disabled: false }];
  f.controller.dispose(); gate.resolve(); await f.controller.ready;
  expect((f.host.extensionSettings.regex as Array<{ disabled: boolean }>)[0].disabled).toBe(true); await f.storage.close();
});

it('retains the user ending when ST regenerates and has not popped any message', async () => {
  const f = setup(); f.context.chat!.at(-1)!.is_user = true; await f.controller.ready;
  f.events.get('GENERATION_AFTER_COMMANDS')!('regenerate');
  const copy = f.context.chat!.map((message, index) => ({ ...message, index }));
  await f.controller.generateInterceptor(copy, 'regenerate');
  expect(copy.map(message => message.index)).toEqual([2]); expect(copy[0].is_user).toBe(true);
  expect(f.controller.getState().truncationPlan!.sentFloorIds).toEqual([2]); await f.finish();
});

it.each(['file', 'files'] as const)('clears Regex-bypassing %s attachments only from truncated send-copy floors', async field => {
  const f = setup(4); await f.controller.ready;
  await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex', alwaysKeepFloor0: true, keepRecentFloors: 1 } }));
  const file = field === 'file' ? { url: 'private', text: 'ATTACHMENT_SECRET' } : [{ url: 'private', text: 'ATTACHMENT_SECRET' }];
  for (const message of f.context.chat!) message.extra = { [field]: file, fileLength: 17, other: 'keep' };
  const original = structuredClone(f.context.chat!);
  // ST prepends file contents after Regex; its shallow copies share extra with disk chat.
  const copy = f.context.chat!.map((message, index) => ({ ...message, mes: `ATTACHMENT_SECRET\n${[0, 3].includes(index) ? message.mes : ''}`, index }));
  await f.controller.generateInterceptor(copy);
  expect(copy[1]).toMatchObject({ mes: '', extra: { other: 'keep' } }); expect(copy[1].extra).not.toHaveProperty(field); expect(copy[2].extra).not.toHaveProperty('fileLength');
  expect(copy[0].mes).toContain('ATTACHMENT_SECRET'); expect(copy[3].extra).toHaveProperty(field);
  expect(f.context.chat).toEqual(original);
  expect(f.controller.getState().devLogs).toContainEqual(expect.objectContaining({ scope: 'truncator', level: 'warn', detail: { floorId: 1 } })); await f.finish();
});

it('preserves the floor-zero MVU debounce when an unrelated later floor is edited', async () => {
  const f = setup(5); await f.controller.ready; await f.controller.extractFloor(0);
  await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mvuChangeAction: 'debounce_auto', mvuDebounceSec: 0.15 } }));
  const calls = vi.mocked(f.extractor.extract).mock.calls.length;
  f.context.chat![0].variables = { x: 2 }; f.events.get('mag_variable_update_ended')!();
  await vi.waitFor(() => expect(f.controller.getState().devLogs.some(log => log.message === 'MVU 变更归属' && (log.detail as { floorId: number }).floorId === 0)).toBe(true));
  f.context.chat![3].mes = 'unrelated edit'; f.events.get('MESSAGE_EDITED')!(3);
  await vi.waitFor(() => expect(f.extractor.extract).toHaveBeenCalledTimes(calls + 1));
  await vi.waitFor(() => expect(f.controller.getState().chronicle[0]).toMatchObject({ status: 'ok', mvuChangedSinceExtract: false }));
  expect(vi.mocked(f.extractor.extract).mock.calls.at(-1)![0].floorId).toBe(0); await f.finish();
});

it('preserves a queued MVU follow-up timer during an unrelated edit after an in-flight update', async () => {
  const f = setup(5); await f.controller.ready;
  await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, mvuChangeAction: 'debounce_auto', mvuDebounceSec: 0.15 } }));
  const entered = deferred<void>(), gate = deferred<void>(); let calls = 0;
  f.extractor.extract = vi.fn(async input => { if (++calls === 1) { entered.resolve(); await gate.promise; } return createFloorDelta(input, model()); });
  const first = f.controller.extractFloor(0); await entered.promise;
  f.context.chat![0].variables = { x: 2 }; gate.resolve(); await first;
  expect(f.controller.getState().chronicle[0].status).toBe('stale_mvu');
  f.context.chat![3].mes = 'later edit'; f.events.get('MESSAGE_EDITED')!(3);
  await vi.waitFor(() => expect(f.extractor.extract).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(f.controller.getState().chronicle[0].status).toBe('ok')); await f.finish();
});

it('marks references to an updated pre-existing entity stale beyond the two neighboring floors', async () => {
  const f = setup(6); await f.controller.ready; await f.controller.extractFloor(0);
  const entityId = [...f.controller.getState().projectedGraph!.entities.keys()][0];
  f.extractor.extract = vi.fn(async input => createFloorDelta(input, input.floorId === 1 ? model('updated entity event', '旧别名摘要') : input.floorId === 4 ? JSON.stringify({ entities: [], events: [{ id: 'ref', modality: 'FACT', actorIds: [entityId], targetIds: [], atom: '下游引用', verbatimQuotes: [] }], edges: [] }) : empty));
  for (let id = 1; id < 6; id++) await f.controller.extractFloor(id);
  f.context.chat![1].mes = 'edited update'; f.events.get('MESSAGE_EDITED')!(1);
  await vi.waitFor(async () => { const deltas = await f.storage.getDeltas(f.host.chatId!); expect(deltas.filter(delta => [2, 3, 4].includes(delta.floorId)).map(delta => delta.status)).toEqual(['stale_edit', 'stale_edit', 'stale_edit']); });
  const snapshot = await f.controller.runRecallPreview('林 下游引用');
  expect(f.controller.getState().chronicle[1].status).toBe('stale_edit'); expect(f.controller.getState().chronicle[5].status).toBe('ok');
  expect(snapshot!.wireText).not.toContain('旧别名摘要'); expect(snapshot!.wireText).not.toContain('updated entity event'); expect(snapshot!.wireText).toContain('下游引用'); await f.finish();
});

it('excludes edited old entities, events, edges, spans and mutation records from historical Wire', async () => {
  const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
  const original = (await f.storage.getDeltas(f.host.chatId!))[0]; const entityId = original.upsertEntities[0].id, eventId = original.upsertEvents[0].id;
  original.upsertEdges = [{ id: 'old-edge', kind: 'CONCEALS', fromId: entityId, toId: eventId, label: '过时秘密', sourceFloor: 0, sourceSwipeId: 0, validFromFloor: 0, weight: 1 }]; await f.storage.saveDelta(original);
  f.context.chat![0].mes = '全新正文'; f.events.get('MESSAGE_EDITED')!(0);
  await f.controller.generateInterceptor(f.context.chat!.map((message, index) => ({ ...message, index })));
  const graph = f.controller.getState().projectedGraph!;
  expect(graph.floorDeltaStatus.get(0)).toBe('stale_edit'); expect(graph.entities.size + graph.events.size + graph.edges.size + graph.spans.size).toBe(0);
  expect(f.controller.getState().lastRecall!.wireText).toBe(''); expect((await f.storage.getDeltas(f.host.chatId!))[0].upsertEvents).toHaveLength(1); await f.finish();
});

it('locks the latest complete entity/event/edge states, survives re-extraction and releases to current deltas', async () => {
  const f = setup(4); await f.controller.ready; await f.controller.extractFloor(0);
  const first = (await f.storage.getDeltas(f.host.chatId!))[0], entityId = first.upsertEntities[0].id, eventId = first.upsertEvents[0].id;
  first.upsertEdges = [{ id: 'state', kind: 'STATE', fromId: entityId, toId: eventId, label: '原始关系', sourceFloor: 0, sourceSwipeId: 0, validFromFloor: 0, weight: 1 }]; await f.storage.saveDelta(first);
  f.extractor.extract = vi.fn(async input => ({ ...createFloorDelta(input, model('楼1事实', '最新摘要')), resolveLoopIds: [{ eventId, status: 'resolved' as const, resolvedAtFloor: 1 }], invalidateEdgeIds: [{ edgeId: 'state', invalidAtFloor: 1 }] }));
  await f.controller.extractFloor(1);
  await f.controller.applyManualOverride({ type: 'patch_entity', entityId, patch: { aliases: ['人工别名'] } });
  await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId }); await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId }); await f.controller.applyManualOverride({ type: 'toggle_lock_edge', edgeId: 'state' });
  const saved = await f.storage.getOverrides(f.host.chatId!);
  expect(saved.entityPatches[entityId]).toEqual({ id: entityId, aliases: ['人工别名'] }); expect(saved.eventPatches).toEqual({}); expect(saved.edgePatches).toEqual({});
  expect(saved.lockedSnapshots!.entities[entityId]).toMatchObject({ summary: '最新摘要', locked: true }); expect(saved.lockedSnapshots!.events[eventId].openLoop!.status).toBe('resolved'); expect(saved.lockedSnapshots!.edges.state.invalidAtFloor).toBe(1);
  f.extractor.extract = vi.fn(async input => createFloorDelta(input, model('最新事实', '后续更新摘要'))); await f.controller.reextractFloor(1);
  expect(f.controller.getState().projectedGraph!.entities.get(entityId)!.summary).toBe('最新摘要'); expect(f.controller.getState().projectedGraph!.events.get(eventId)!.openLoop!.status).toBe('resolved'); expect(f.controller.getState().projectedGraph!.edges.get('state')!.invalidAtFloor).toBe(1);
  await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId }); await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId }); await f.controller.applyManualOverride({ type: 'toggle_lock_edge', edgeId: 'state' });
  expect(f.controller.getState().projectedGraph!.entities.get(entityId)).toMatchObject({ summary: '后续更新摘要', aliases: ['人工别名'] }); expect(f.controller.getState().projectedGraph!.events.get(eventId)!.openLoop!.status).toBe('open'); expect(f.controller.getState().projectedGraph!.edges.get('state')!.invalidAtFloor).toBeUndefined();
  expect((await f.storage.getOverrides(f.host.chatId!)).lockedSnapshots).toEqual({ entities: {}, events: {}, edges: {} }); await f.finish();
});

it('uses kept opening entities as anchors for truncated events and epistemic edges, with no newer active updates', async () => {
  const f = setup(5); await f.controller.ready;
  await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, alwaysKeepFloor0: true, keepRecentFloors: 2 } }));
  await f.controller.extractFloor(0); const first = (await f.storage.getDeltas(f.host.chatId!))[0], entityId = first.upsertEntities[0].id;
  f.extractor.extract = vi.fn(async input => createFloorDelta(input, input.floorId === 2 ? JSON.stringify({ entities: [], events: [{ id: 'secret', modality: 'FACT', actorIds: [entityId], targetIds: [], atom: '林藏匿钥匙', verbatimQuotes: [], openLoop: { description: '秘密承诺', triggerCondition: '见面' } }], edges: [{ id: 'gap', kind: 'UNAWARE_OF', fromId: entityId, toId: 'secret', label: '并不知情' }, { id: 'state', kind: 'STATE', fromId: entityId, toId: 'secret', label: '隐藏状态' }] }) : empty));
  await f.controller.extractFloor(2); const old = (await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 2)!;
  f.extractor.extract = vi.fn(async input => ({ ...createFloorDelta(input, model('活跃更新', 'ACTIVE_ONLY_SUMMARY')), invalidateEdgeIds: [{ edgeId: old.upsertEdges[1].id, invalidAtFloor: 4 }], resolveLoopIds: [{ eventId: old.upsertEvents[0].id, status: 'resolved' as const, resolvedAtFloor: 4 }] }));
  await f.controller.extractFloor(4); const snapshot = await f.controller.runRecallPreview('林 钥匙');
  expect(snapshot!.truncationPlan.sentFloorIds).toEqual([0, 3, 4]); expect(snapshot!.truncationPlan.truncatedFloorIds).toEqual([1, 2]);
  expect(snapshot!.wireText).toContain('@ENT'); expect(snapshot!.wireText).toContain('旧摘要'); expect(snapshot!.wireText).toContain('@EPISTEMIC'); expect(snapshot!.wireText).toContain('并不知情'); expect(snapshot!.wireText).toContain('[f2,now)'); expect(snapshot!.wireText).toContain(' open ');
  expect(snapshot!.wireText).not.toMatch(/ACTIVE_ONLY_SUMMARY|活跃更新|resolved|\[f\d+,f4\)/); expect(snapshot!.activatedEventIds).toEqual([old.upsertEvents[0].id]); expect(snapshot!.activatedEdgeIds).toEqual(expect.arrayContaining(old.upsertEdges.map(edge => edge.id)));
  expect(snapshot!.activatedEventIds).not.toContain(first.upsertEvents[0].id); expect(snapshot!.wireText).not.toContain('f0:'); await f.finish();
});

it('enforces a per-digit tokenizer bound even when the host counter underestimates numeric text', async () => {
  const f = setup(); f.context.chat![0].mes = '123'.repeat(350); await f.controller.ready;
  f.extractor.extract = vi.fn(async input => createFloorDelta(input, JSON.stringify({ entities: [], events: [{ id: 'digits', modality: 'FACT', actorIds: [], targetIds: [], atom: '123'.repeat(350), verbatimQuotes: [] }], edges: [] }))); await f.controller.extractFloor(0);
  f.context.getTokenCountAsync = vi.fn(async text => Math.ceil(text.length / 3));
  await f.controller.updateSettings(s => ({ ...s, budget: { ...s.budget, totalTokens: 800 } }));
  await f.controller.generateInterceptor(structuredClone(f.context.chat!));
  const snapshot = f.controller.getState().lastRecall!; expect(snapshot.activatedEventIds).toEqual([]); expect(snapshot.wireText).not.toContain('123'.repeat(350)); expect(snapshot.wireText.length).toBeLessThanOrEqual(800); expect(snapshot.tokenUsage.totalUsed).toBeLessThanOrEqual(800); await f.finish();
});

it.each([null, { handle: '' }, { handle: '   ' }])('blocks multi-account reads, writes and exports when identity is %j', async currentUser => {
  const f = setup(); f.context.accountsEnabled = true; f.context.currentUser = currentUser;
  const reads = vi.spyOn(f.storage, 'getDeltas'), writes = vi.spyOn(f.storage, 'saveDelta'), exports = vi.spyOn(f.storage, 'exportJson'), imports = vi.spyOn(f.storage, 'importJson'); await f.controller.ready;
  expect(f.host.accountId).toBeNull(); expect(f.host.chatId).toBeNull(); expect(reads).not.toHaveBeenCalled();
  expect(f.controller.getState().toasts).toContainEqual(expect.objectContaining({ message: '多账号身份未就绪，已暂停读写以防跨账号串数据' }));
  await expect(f.controller.extractFloor(0)).rejects.toThrow('多账号身份未就绪'); await expect(f.controller.exportChatMemoryJson()).rejects.toThrow('多账号身份未就绪'); await expect(f.controller.importChatMemoryJson('{}')).rejects.toThrow('多账号身份未就绪');
  expect(writes).not.toHaveBeenCalled(); expect(exports).not.toHaveBeenCalled(); expect(imports).not.toHaveBeenCalled(); expect(await f.controller.runRecallPreview()).toBeNull();
  f.context.currentUser = { handle: 'bob' }; f.events.get('CHAT_CHANGED')!(); await f.controller.runRecallPreview(); expect(f.host.chatId).toBe('bob::chat::room'); await f.finish();
});

it('blocks identity fallback when ST exposes multi-account mode only through the visible logout button', () => {
  vi.stubGlobal('document', { querySelector: () => ({ hidden: false, style: { display: '' }, getClientRects: () => [{}] }) });
  vi.stubGlobal('SillyTavern', { getContext: () => ({ chatId: 'room', chat: [{ mes: 'a' }], userDirectory: 'shared-path' }) });
  const host = new HostBridge(); expect(host.accountId).toBeNull(); expect(host.chatId).toBeNull();
});

it('exposes reactive redacted Dev Logs, changes logging config live and merges old developer settings', async () => {
  const f = setup(3, true);
  await f.controller.ready; expect(f.controller.getState().settings.developer).toEqual(createDefaultSettings().developer);
  await f.controller.updateSettings(s => ({ ...s, developer: { debugLogging: false, mirrorToConsole: false, maxLogEntries: 2 } }));
  const subscriber = vi.fn(); const off = f.controller.subscribe(subscriber); f.controller.clearDevLogs();
  f.controller.reportError(new Error('Authorization: Bearer private-value'));
  await Promise.resolve();
  expect(f.controller.getState().devLogs).toHaveLength(1); expect(f.controller.getState().devLogs[0]).toMatchObject({ scope: 'runtime', level: 'error', detail: { stack: expect.any(String) } });
  expect(f.controller.exportDevLogsText()).toContain('[REDACTED]'); expect(f.controller.exportDevLogsJson()).not.toContain('private-value'); expect(subscriber).toHaveBeenLastCalledWith(expect.objectContaining({ devLogs: f.controller.getState().devLogs }));
  f.controller.reportError(new Error('second')); f.controller.reportError(new Error('third')); await Promise.resolve(); expect(f.controller.getState().devLogs).toHaveLength(2);
  await f.controller.syncTruncationRegexNow(); expect(f.controller.getState().devLogs.some(log => log.level === 'debug')).toBe(false);
  f.controller.clearDevLogs(); expect(f.controller.exportDevLogsText()).toBe(''); expect(f.controller.exportDevLogsJson()).toBe('[]');
  await f.controller.updateSettings(s => { const old = { ...s }; delete (old as Partial<typeof s>).developer; return old; }); expect(f.controller.getState().settings.developer).toEqual(createDefaultSettings().developer);
  expect(f.controller.getState().devLogs.some(log => log.level === 'debug')).toBe(false); off(); await f.finish();
});

it('fills runtime Dev Logs from the real LLM/extractor/MVU/recall pipeline and logs budget contraction', async () => {
  const f = setup(); await f.finish();
  const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false; settings.developer.debugLogging = true; settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false;
  settings.llmPresets = [{ ...createDefaultLlmPreset(), stream: false }]; settings.activeExtractPresetId = settings.llmPresets[0].id;
  f.context.extensionSettings = { memograph: settings }; f.context.getTokenCountAsync = async text => text.length * 10;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ message: { content: model() } }] })));
  const storage = new GraphStorage('real-dev-log-pipeline', new IDBFactory()), controller = new MemoGraphRuntimeController(f.host, storage); await controller.ready; await controller.extractFloor(0);
  await controller.updateSettings(s => ({ ...s, budget: { ...s.budget, totalTokens: 500 } }));
  await controller.generateInterceptor(structuredClone(f.context.chat!), 'normal');
  const logs = controller.getState().devLogs; expect(new Set(logs.map(log => log.scope))).toEqual(new Set(['truncator', 'mvu', 'runtime', 'extract', 'llm', 'recall']));
  expect(logs).toContainEqual(expect.objectContaining({ scope: 'truncator', message: '生成拦截计划', detail: expect.objectContaining({ generationType: 'normal', sent: [2], truncated: [0, 1], bridge: [0, 1], far: [] }) }));
  expect(logs).toContainEqual(expect.objectContaining({ scope: 'recall', message: '混合召回与 Wire 编码完成', detail: expect.objectContaining({ pprSeeds: expect.any(Number), bm25Seeds: expect.any(Number), tokens: expect.objectContaining({ totalBudget: 500 }) }) }));
  expect(logs).toContainEqual(expect.objectContaining({ scope: 'recall', message: '收缩 Wire 预算' })); controller.dispose(); await storage.close();
});

it('keeps every managed rule disabled after disposal, including late sync and extraction calls', async () => {
  const f = setup(); await f.controller.ready;
  await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex' } }));
  const rules = f.host.extensionSettings.regex as Array<Record<string, unknown>>; rules.push({ id: MANAGED_TRUNCATION_REGEX_ID, disabled: false });
  const unrelated = { id: 'unrelated', disabled: false }; rules.push(unrelated); const save = vi.spyOn(f.storage, 'saveDelta');
  f.controller.dispose(); await f.controller.syncTruncationRegexNow();
  expect(rules.filter(rule => rule.id === MANAGED_TRUNCATION_REGEX_ID).every(rule => rule.disabled === true)).toBe(true); expect(unrelated.disabled).toBe(false);
  await expect(f.controller.extractFloor(0)).rejects.toThrow('已禁用'); expect(save).not.toHaveBeenCalled(); await f.storage.close();
});

it('registers every saved preset secret and never persists credentials in a failed Delta or chat backup', async () => {
  const f = setup(); await f.controller.ready;
  const inactive = 'opaque.llm/credential+123', embedding = 'opaque.embed/credential+456';
  await f.controller.updateSettings(s => ({ ...s, llmPresets: [...s.llmPresets, { ...createDefaultLlmPreset(), id: 'inactive', apiKey: inactive }], embeddingPresets: [{ ...createDefaultEmbeddingPreset(), apiKey: embedding }] }));
  const message = `API HTTP 401: Incorrect API key provided: sk-unknown123. ${inactive} ${embedding} Bearer auth-opaque`;
  f.extractor.extract = vi.fn(async () => { throw new Error(message); });
  await expect(f.controller.extractFloor(0)).rejects.toThrow('HTTP 401');
  const failure = (await f.storage.getDeltas(f.host.chatId!))[0];
  expect(failure).toMatchObject({ status: 'error', errorMessage: expect.stringContaining('[REDACTED]') });
  for (const output of [failure.errorMessage!, await f.controller.exportChatMemoryJson(), f.controller.exportDevLogsJson(), JSON.stringify(f.controller.getState().toasts)]) {
    expect(output).not.toMatch(/opaque\.llm|opaque\.embed|sk-unknown123|auth-opaque/);
  }
  await f.finish();
});

it('waits for unresolved browser account loading before exporting or importing, without a default namespace', async () => {
  const gate = deferred<void>();
  vi.spyOn(HostBridge.prototype, 'initializeAccount').mockImplementation(() => gate.promise);
  vi.stubGlobal('window', new EventTarget());
  const f = setup(); delete f.context.currentUser; f.context.userDirectory = 'shared-directory';
  const exports = vi.spyOn(f.storage, 'exportJson').mockResolvedValue('account-backup');
  const imports = vi.spyOn(f.storage, 'importJson').mockResolvedValue();
  const reads = vi.spyOn(f.storage, 'getDeltas');
  const exported = f.controller.exportChatMemoryJson(), imported = f.controller.importChatMemoryJson('{}');
  await Promise.resolve(); await Promise.resolve();
  expect(f.host.accountId).toBeNull(); expect(f.host.chatId).toBeNull();
  expect(exports).not.toHaveBeenCalled(); expect(imports).not.toHaveBeenCalled(); expect(reads).not.toHaveBeenCalled();
  f.context.accountsEnabled = true; f.context.currentUser = { handle: 'bob' }; gate.resolve();
  await expect(exported).resolves.toBe('account-backup'); await imported;
  expect(exports).toHaveBeenCalledWith('bob::chat::room'); expect(imports).toHaveBeenCalledWith('{}', 'bob::chat::room');
  expect(reads.mock.calls.every(([chatId]) => chatId === 'bob::chat::room')).toBe(true); await f.finish();
});

it('clears Regex media, tools, display text and file payloads even when Regex already emptied the body', async () => {
  const f = setup(5); await f.controller.ready;
  await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex', alwaysKeepFloor0: true, keepRecentFloors: 1 } }));
  f.context.chat![1].extra = { media: [{ title: 'MEDIA_SECRET' }], display_text: 'DISPLAY_SECRET', other: 'keep' };
  f.context.chat![2].is_system = true;
  f.context.chat![2].extra = { tool_invocations: [{ name: 'tool', result: 'TOOL_SECRET' }], media: [{ title: 'TOOL_MEDIA' }], other: 'keep' };
  f.context.chat![3].extra = { file: { text: 'FILE_SECRET' }, media: ['media'], tool_invocations: [{ name: 'tool' }], display_text: 'text', fileLength: 20, other: 'keep' };
  const original = structuredClone(f.context.chat!);
  // Independent ST coreChat numbering; shallow copies deliberately share extra with disk chat.
  const copy = f.context.chat!.filter(message => !message.is_system || Array.isArray(message.extra?.tool_invocations) && message.extra.tool_invocations.length > 0)
    .map((message, index) => ({ ...message, mes: index > 0 && index < 4 ? '' : message.mes, index }));
  await f.controller.generateInterceptor(copy);
  for (const index of [1, 2, 3]) {
    expect(copy[index]).toMatchObject({ mes: '', extra: { other: 'keep' } });
    for (const key of ['file', 'files', 'fileLength', 'media', 'tool_invocations', 'display_text']) expect(copy[index].extra).not.toHaveProperty(key);
    expect(copy[index].extra).not.toBe(f.context.chat![index].extra);
  }
  expect(f.context.chat).toEqual(original); expect(copy[0].mes).toBe(original[0].mes); expect(copy[4].mes).toBe(original[4].mes); await f.finish();
});

it('projects only the opening anchor before the first truncated floor for sent=[0,2] and truncated=[1,3]', async () => {
  const f = setup(4); await f.controller.ready; await f.controller.extractFloor(0);
  const first = (await f.storage.getDeltas(f.host.chatId!))[0], entityId = first.upsertEntities[0].id;
  f.context.chat![1].is_system = true; f.context.chat![3].is_system = true;
  f.extractor.extract = vi.fn(async input => createFloorDelta(input, input.floorId === 2 ? model('活跃事实', 'ACTIVE_F2_SUMMARY') : JSON.stringify({ entities: [], events: [{ id: 'historical', modality: 'FACT', actorIds: [entityId], targetIds: [], atom: `林在第${input.floorId}楼保管钥匙`, verbatimQuotes: [] }], edges: [] })));
  for (const floorId of [1, 2, 3]) await f.controller.extractFloor(floorId);
  await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId });
  await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, alwaysKeepFloor0: true, keepRecentFloors: 2 } }));
  const snapshot = await f.controller.runRecallPreview('林 钥匙');
  expect(snapshot!.truncationPlan).toMatchObject({ sentFloorIds: [0, 2], truncatedFloorIds: [1, 3] });
  expect(snapshot!.wireText).toContain('旧摘要'); expect(snapshot!.wireText).not.toMatch(/ACTIVE_F2_SUMMARY|活跃事实/); await f.finish();
});

it('binds entity, resolved-loop and invalidated-edge locks to their update swipe across backup round-trips', async () => {
  const f = setup(4); await f.controller.ready; await f.controller.extractFloor(0);
  const first = (await f.storage.getDeltas(f.host.chatId!))[0], entityId = first.upsertEntities[0].id, eventId = first.upsertEvents[0].id;
  first.upsertEdges = [{ id: 'state', kind: 'STATE', fromId: entityId, toId: eventId, label: '保管', validFromFloor: 0, sourceFloor: 0, sourceSwipeId: 0, weight: 1 }]; await f.storage.saveDelta(first);
  f.extractor.extract = vi.fn(async input => ({ ...createFloorDelta(input, JSON.stringify({ entities: [{ id: entityId, name: '林', kind: 'character', aliases: [], summary: 'SWIPE_ZERO_SUMMARY' }], events: [], edges: [] })), resolveLoopIds: [{ eventId, status: 'resolved' as const, resolvedAtFloor: 2 }], invalidateEdgeIds: [{ edgeId: 'state', invalidAtFloor: 2 }] }));
  await f.controller.extractFloor(2);
  await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId }); await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId }); await f.controller.applyManualOverride({ type: 'toggle_lock_edge', edgeId: 'state' });
  const backup = await f.controller.exportChatMemoryJson();
  expect(JSON.parse(backup).manualOverrides.lockedSnapshots.entities[entityId].lockPath).toEqual([{ floorId: 0, swipeId: 0 }, { floorId: 2, swipeId: 0 }]);
  await f.controller.importChatMemoryJson(backup);
  f.context.chat![2].swipe_id = 1; f.events.get('MESSAGE_SWIPED')!(2);
  const snapshot = await f.controller.runRecallPreview('林 钥匙');
  expect(f.controller.getState().chronicle[2].status).toBe('unextracted');
  const graph = f.controller.getState().projectedGraph!;
  expect(graph.entities.get(entityId)!.summary).toBe('旧摘要'); expect(graph.events.get(eventId)!.openLoop!.status).toBe('open'); expect(graph.edges.get('state')!.invalidAtFloor).toBeUndefined();
  expect(snapshot!.wireText).toContain('旧摘要'); expect(snapshot!.wireText).not.toMatch(/SWIPE_ZERO_SUMMARY|resolved@f2|resolved/);
  f.context.chat![2].swipe_id = 0; f.events.get('MESSAGE_SWIPED')!(2); await f.controller.runRecallPreview('林 钥匙');
  expect(f.controller.getState().projectedGraph!.entities.get(entityId)!.summary).toBe('SWIPE_ZERO_SUMMARY'); expect(f.controller.getState().projectedGraph!.events.get(eventId)!.openLoop!.status).toBe('resolved'); await f.finish();
});

it('unlocks complete legacy v1 entity/event/edge patches and preserves partial manual edits', async () => {
  const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
  const first = (await f.storage.getDeltas(f.host.chatId!))[0], entityId = first.upsertEntities[0].id, eventId = first.upsertEvents[0].id;
  first.upsertEdges = [{ id: 'state', kind: 'STATE', fromId: entityId, toId: eventId, label: '旧关系', validFromFloor: 0, sourceFloor: 0, sourceSwipeId: 0, weight: 1 }];
  const overrides = createEmptyManualOverrides(); delete overrides.lockedSnapshots;
  overrides.entityPatches[entityId] = { ...first.upsertEntities[0], locked: true };
  overrides.eventPatches[eventId] = { ...first.upsertEvents[0], locked: true };
  overrides.edgePatches.state = { ...first.upsertEdges[0], locked: true };
  first.upsertEntities[0].summary = 'LATEST_DELTA_SUMMARY'; first.upsertEvents[0].atom = '最新事件'; first.upsertEdges[0].label = '最新关系';
  await f.storage.saveDelta(first); await f.storage.saveOverrides(f.host.chatId!, overrides); await f.controller.runRecallPreview();
  expect(f.controller.getState().projectedGraph!.entities.get(entityId)).toMatchObject({ summary: '旧摘要', locked: true });
  await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId }); await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId }); await f.controller.applyManualOverride({ type: 'toggle_lock_edge', edgeId: 'state' });
  const graph = f.controller.getState().projectedGraph!;
  expect(graph.entities.get(entityId)).toMatchObject({ summary: 'LATEST_DELTA_SUMMARY', locked: false }); expect(graph.events.get(eventId)).toMatchObject({ atom: '最新事件', locked: false }); expect(graph.edges.get('state')).toMatchObject({ label: '最新关系', locked: false });
  const saved = await f.storage.getOverrides(f.host.chatId!); expect(saved.entityPatches).toEqual({}); expect(saved.eventPatches).toEqual({}); expect(saved.edgePatches).toEqual({});
  saved.entityPatches[entityId] = { locked: true, name: '人工姓名' }; await f.storage.saveOverrides(f.host.chatId!, saved); await f.controller.runRecallPreview();
  await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId });
  expect((await f.storage.getOverrides(f.host.chatId!)).entityPatches[entityId]).toEqual({ name: '人工姓名' }); expect(f.controller.getState().projectedGraph!.entities.get(entityId)).toMatchObject({ name: '人工姓名', summary: 'LATEST_DELTA_SUMMARY' }); await f.finish();
});

it('refreshes 1500 MVU floors with one aggregate debug entry and no per-floor log traffic', async () => {
  const f = setup(1500); await f.controller.ready;
  await f.controller.updateSettings(s => ({ ...s, developer: { ...s.developer, debugLogging: true } }));
  f.controller.clearDevLogs();
  const started = performance.now(); await f.controller.runRecallPreview('林'); const duration = performance.now() - started;
  const mvuLogs = f.controller.getState().devLogs.filter(log => log.scope === 'mvu');
  expect(mvuLogs).toHaveLength(1); expect(mvuLogs[0]).toMatchObject({ level: 'debug', detail: { floors: 1500, mvuDetectedFloors: 1500 } });
  expect(f.controller.getState().chronicle).toHaveLength(1500); expect(duration).toBeLessThan(250);
  console.info(`1500-floor refresh+recall: ${duration.toFixed(1)}ms`); await f.finish();
});

it('invalidates a merged entity lock when a source floor changes to an unextracted swipe', async () => {
  const f = setup(4);
  try {
    f.extractor.extract = vi.fn(async input => createFloorDelta(input, input.floorId === 1
      ? JSON.stringify({ entities: [{ id: 'source', name: 'B_SOURCE_ALIAS', kind: 'character', aliases: ['B_OLD_ALIAS'], summary: '源实体' }], events: [], edges: [] })
      : model()));
    await f.controller.ready;
    for (const floorId of [0, 1, 2]) await f.controller.extractFloor(floorId);
    const entities = [...f.controller.getState().projectedGraph!.entities.values()];
    const sourceEntityId = entities.find(entity => entity.name === 'B_SOURCE_ALIAS')!.id;
    const targetEntityId = entities.find(entity => entity.name === '林')!.id;
    await f.controller.applyManualOverride({ type: 'merge_entities', sourceEntityId, targetEntityId });
    await f.controller.applyManualOverride({ type: 'toggle_lock_entity', entityId: targetEntityId });
    const saved = await f.storage.getOverrides(f.host.chatId!);
    expect(saved.lockedSnapshots!.entities[targetEntityId]).toMatchObject({ lockPath: [0, 1, 2].map(floorId => ({ floorId, swipeId: 0 })) });
    expect((await f.controller.runRecallPreview('林 钥匙'))!.wireText).toContain('B_OLD_ALIAS');
    f.context.chat![1].swipe_id = 1; f.events.get('MESSAGE_SWIPED')!(1);
    const snapshot = await f.controller.runRecallPreview('林 钥匙');
    const graph = f.controller.getState().projectedGraph!;
    expect(graph.floorDeltaStatus.get(1)).toBe('unextracted');
    expect(graph.entities.get(targetEntityId)).toMatchObject({ aliases: [], locked: false });
    expect(snapshot!.wireText).toContain('林'); expect(snapshot!.wireText).not.toMatch(/B_SOURCE_ALIAS|B_OLD_ALIAS/);
  } finally { await f.finish(); }
});

describe('keep extracted memory as is', () => {
  it('restores an edited floor, unchanged dependents and its chapter without extracting or losing vectors', async () => {
    const f = setup(3);
    try {
      await f.controller.ready;
      vi.mocked(f.extractor.extract).mockImplementation(async input => {
        const delta = createFloorDelta(input, model());
        delta.upsertEntities[0].embedding = [1, 0]; delta.upsertEvents[0].embedding = [0, 1];
        return delta;
      });
      for (let floor = 0; floor < 3; floor++) await f.controller.extractFloor(floor);
      const before = await f.storage.getDeltas(f.host.chatId!);
      const vectors = await f.storage.getEmbeddingsForChat(f.host.chatId!);
      const graph = f.controller.getState().projectedGraph!;
      const chapter = createChapterSummary(f.host.chatId!, 0, 2, graph.activeFloorSwipes, before, graph,
        JSON.stringify({ title: '钥匙', summary: '林保管铜钥匙', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      chapter.embedding = [1, 1]; await f.storage.saveChapter(chapter);
      await f.controller.runRecallPreview();
      f.context.chat![0].mes += '。'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => {
        expect(f.controller.getState().chronicle.every(item => item.status === 'stale_edit')).toBe(true);
        expect(f.controller.getState().chapters[0].status).toBe('stale');
      });
      expect(f.controller.getState().chronicle[0].canKeepAsIs).toBe(true);
      expect(f.controller.getState().projectedGraph!.events.has(before[0].upsertEvents[0].id)).toBe(false);
      const extractCalls = vi.mocked(f.extractor.extract).mock.calls.length;
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 2 });
      expect(f.extractor.extract).toHaveBeenCalledTimes(extractCalls);
      expect(f.controller.getState().chronicle.every(item => item.status === 'ok' && !item.canKeepAsIs)).toBe(true);
      expect(f.controller.getState().projectedGraph!.events.size).toBe(3);
      expect(f.controller.getState().chapters[0].status).toBe('ok');
      expect((await f.storage.getChapters(f.host.chatId!))[0].embedding).toEqual([1, 1]);
      const after = await f.storage.getDeltas(f.host.chatId!);
      expect(after.map(delta => delta.extractedAt)).toEqual(before.map(delta => delta.extractedAt));
      expect(after.map(delta => [delta.upsertEntities, delta.upsertEvents, delta.evidenceSpans])).toEqual(before.map(delta => [delta.upsertEntities, delta.upsertEvents, delta.evidenceSpans]));
      const afterVectors = await f.storage.getEmbeddingsForChat(f.host.chatId!);
      for (const [key, vector] of vectors) expect(afterVectors.get(key)).toEqual(vector);
      expect(afterVectors.size).toBe(vectors.size + 1);
      expect(after[0].proseHash).toBe(hashText(f.context.chat![0].mes));
      expect(after[0].inputHash).toBe(hashInput(f.context.chat![0].mes, { x: 1 }));
      expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', '', 1, 1, false, 0);
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
    } finally { await f.finish(); }
  });

  it('does not rebase a chapter made stale by a separate graph change', async () => {
    const f = setup(1);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const deltas = await f.storage.getDeltas(f.host.chatId!), graph = f.controller.getState().projectedGraph!;
      const chapter = createChapterSummary(f.host.chatId!, 0, 0, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙', summary: '旧章节', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      await f.storage.saveChapter(chapter);
      await f.controller.applyManualOverride({ type: 'patch_event', eventId: deltas[0].upsertEvents[0].id, patch: { atom: '人工修改的事实' } });
      f.context.chat![0].mes += '。';
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      expect(f.controller.getState().chapters[0].status).toBe('stale');
      expect((await f.storage.getChapters(f.host.chatId!))[0].sourceDeltaHash).toBe(chapter.sourceDeltaHash);
    } finally { await f.finish(); }
  });

  it.each([1, 4])('does not restore edited #%i or its dependents when only #0 is confirmed', async second => {
    const f = setup(7);
    try {
      await f.controller.ready;
      for (let floor = 0; floor < 7; floor++) await f.controller.extractFloor(floor);
      f.context.chat![0].mes += '修正'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle.every(item => item.status === 'stale_edit')).toBe(true));
      f.context.chat![second].mes += '独立修正'; f.events.get('MESSAGE_EDITED')!(second);
      await f.controller.runRecallPreview();
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: second - 1 });
      expect(f.controller.getState().chronicle.slice(0, second).every(item => item.status === 'ok')).toBe(true);
      expect(f.controller.getState().chronicle.slice(second).every(item => item.status === 'stale_edit')).toBe(true);
    } finally { await f.finish(); }
  });

  it('keeps a simultaneous MVU change stale for the target and dependent', async () => {
    const f = setup(2);
    try {
      await f.controller.ready;
      await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      const before = await f.storage.getDeltas(f.host.chatId!);
      f.context.chat![0].mes += '。'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle.every(item => item.status === 'stale_edit')).toBe(true));
      f.context.chat![0].variables = { x: 2 }; f.context.chat![1].variables = { x: 3 };
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 1 });
      expect(f.controller.getState().chronicle.every(item => item.status === 'stale_mvu')).toBe(true);
      const after = await f.storage.getDeltas(f.host.chatId!);
      expect(after.map(delta => delta.mvuHash)).toEqual(before.map(delta => delta.mvuHash));
      expect(after[0].inputHash).toBe(hashInput(f.context.chat![0].mes, { x: 2 }));
    } finally { await f.finish(); }
  });

  it('rejects shifted records invalidated by MESSAGE_DELETED in single and batch operations', async () => {
    const f = setup(4);
    try {
      await f.controller.ready;
      for (let floor = 0; floor < 4; floor++) await f.controller.extractFloor(floor);
      f.context.chat!.splice(1, 1); f.events.get('MESSAGE_DELETED')!(1);
      await vi.waitFor(() => expect(f.controller.getState().chronicle.slice(1).every(item => item.status === 'stale_edit' && item.canKeepAsIs === false)).toBe(true));
      const before = await f.storage.getDeltas(f.host.chatId!);
      expect(before.filter(delta => delta.floorId >= 1).every(delta => delta.proseHash === '')).toBe(true);
      await expect(f.controller.keepFloorAsIs(1)).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
      await expect(f.controller.keepStaleFloorsAsIs()).resolves.toEqual({ kept: 0 });
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(before);
    } finally { await f.finish(); }
  });

  it('supports bounded then full batches and skips invalidated and inactive swipe records', async () => {
    const f = setup(6);
    try {
      await f.controller.ready;
      for (let floor = 0; floor < 6; floor++) await f.controller.extractFloor(floor);
      const original = await f.storage.getDeltas(f.host.chatId!);
      const inactive = { ...original[0], key: `${f.host.chatId}::0::1`, swipeId: 1, status: 'stale_edit' as const };
      await f.storage.saveDelta(inactive);
      await f.storage.updateDeltaStatuses([{ key: original[5].key, status: 'stale_edit', invalidateProseHash: true }]);
      f.context.chat![0].mes += '。'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle.every(item => item.status === 'stale_edit')).toBe(true));
      await expect(f.controller.keepStaleFloorsAsIs({ floorStart: 1, floorEnd: 2 })).resolves.toEqual({ kept: 2 });
      expect(f.controller.getState().chronicle.map(item => item.status)).toEqual(['stale_edit', 'ok', 'ok', 'stale_edit', 'stale_edit', 'stale_edit']);
      f.context.chat![3].variables = { x: 2 };
      await expect(f.controller.keepStaleFloorsAsIs()).resolves.toEqual({ kept: 3 });
      expect(f.controller.getState().chronicle.map(item => item.status)).toEqual(['ok', 'ok', 'ok', 'stale_mvu', 'ok', 'stale_edit']);
      const after = await f.storage.getDeltas(f.host.chatId!);
      expect(after.find(delta => delta.key === inactive.key)).toEqual(inactive);
      expect(after.find(delta => delta.floorId === 5)!.proseHash).toBe('');
      expect(after.filter(delta => delta.swipeId === 0).map(delta => delta.extractedAt)).toEqual(original.map(delta => delta.extractedAt));
    } finally { await f.finish(); }
  });

  it('synchronizes an existing paired user hash and does not add one to a user floor', async () => {
    const f = setup(3);
    try {
      f.context.chat![0].is_user = true; f.context.chat![0].name = '用户';
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.updateSettings(settings => ({ ...settings, trigger: { ...settings.trigger, extractUserFloors: true } }));
      await f.controller.extractFloor(0);
      await f.controller.updateSettings(settings => ({ ...settings, trigger: { ...settings.trigger, extractUserFloors: false } }));
      const before = await f.storage.getDeltas(f.host.chatId!);
      expect(before.find(delta => delta.floorId === 0)!.pairedUserProseHash).toBeUndefined();
      f.context.chat![0].mes += '修正'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[1].status).toBe('stale_edit'));
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      expect(f.controller.getState().chronicle[1].status).toBe('stale_edit');
      await expect(f.controller.keepStaleFloorsAsIs()).resolves.toEqual({ kept: 1 });
      const after = await f.storage.getDeltas(f.host.chatId!);
      const user = after.find(delta => delta.floorId === 0)!, assistant = after.find(delta => delta.floorId === 1)!;
      expect(user.pairedUserProseHash).toBeUndefined();
      const pairedHash = hashPairedUser('用户', f.context.chat![0].mes);
      expect(assistant.pairedUserProseHash).toBe(pairedHash);
      expect(assistant.inputHash).toBe(hashInput(f.context.chat![1].mes, { x: 1 }, pairedHash));
    } finally { await f.finish(); }
  });

  it.each(['single', 'batch'])('skips a floor whose re-extraction is running during %s keep', async mode => {
    const f = setup(1), gate = deferred<void>();
    let pending: Promise<void> | undefined;
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      f.context.chat![0].mes += '。'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[0].status).toBe('stale_edit'));
      vi.mocked(f.extractor.extract).mockImplementationOnce(async input => { await gate.promise; return createFloorDelta(input, model()); });
      pending = f.controller.reextractFloor(0);
      await vi.waitFor(() => expect(f.controller.getState().activeJobs).toHaveLength(1));
      if (mode === 'single') await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
      else await expect(f.controller.keepStaleFloorsAsIs()).resolves.toEqual({ kept: 0 });
      expect(f.controller.getState().chronicle[0].status).toBe('stale_edit');
    } finally { gate.resolve(); await pending; await f.finish(); }
  });

  it.each(['single', 'batch'])('abandons %s keep if the message changes while reading its snapshot', async mode => {
    const f = setup(1), entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      f.context.chat![0].mes += '。';
      let reads = 0;
      vi.stubGlobal('Mvu', { getMvuData: async () => {
        if (++reads === 2) { entered.resolve(); await release.promise; }
        return { x: 1 };
      } });
      const before = await f.storage.getDeltas(f.host.chatId!);
      const keep = mode === 'single' ? f.controller.keepFloorAsIs(0) : f.controller.keepStaleFloorsAsIs();
      await entered.promise;
      f.context.chat![0].mes += '再次编辑'; release.resolve();
      await expect(keep).resolves.toMatchObject({ kept: 0 });
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(before);
    } finally { release.resolve(); await f.finish(); }
  });
});

describe('keep memory review regressions', () => {
  it.each(['single', 'batch'])('[1] skips keep when deletion invalidation commits before its transaction (%s)', async mode => {
    const f = setup(2), entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready;
      await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      f.context.chat![1].mes += '修正';
      const write = f.storage.applyKeepAsIsTransaction.bind(f.storage);
      vi.spyOn(f.storage, 'applyKeepAsIsTransaction').mockImplementation(async (...args) => {
        entered.resolve(); await release.promise;
        return write(...args);
      });
      const keep = mode === 'single' ? f.controller.keepFloorAsIs(1) : f.controller.keepStaleFloorsAsIs();
      await entered.promise;
      // Commit the same invalidation used by MESSAGE_DELETED after keep has read its targets.
      await f.storage.invalidateDeltasFromFloor(f.host.chatId!, 1);
      const invalidated = await f.storage.getDeltas(f.host.chatId!);
      release.resolve();
      await expect(keep).resolves.toMatchObject({ kept: 0 });
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(invalidated);
      expect(invalidated[1]).toMatchObject({ status: 'stale_edit', proseHash: '' });
    } finally { release.resolve(); await f.finish(); }
  });

  it('[1] rejects a concurrent status change even when prose and extraction time match', async () => {
    const f = setup(1);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const [delta] = await f.storage.getDeltas(f.host.chatId!);
      await f.storage.updateDeltaStatuses([{ key: delta.key, status: 'error' }]);
      await expect(f.storage.updateDeltaStatuses([{ key: delta.key, status: 'ok', expectedExtractedAt: delta.extractedAt,
        expectedProseHash: delta.proseHash, expectedStatus: delta.status }])).resolves.toEqual([]);
      expect((await f.storage.getDeltas(f.host.chatId!))[0].status).toBe('error');
    } finally { await f.finish(); }
  });

  it.each(['unextracted', 'failed', 'failed reextraction', 'inactive swipe'])('[2] blocks downstream restoration for another edited %s upstream', async upstream => {
    const f = setup(4);
    try {
      await f.controller.ready;
      await f.controller.extractFloor(0);
      if (upstream === 'failed' || upstream === 'failed reextraction') {
        if (upstream === 'failed reextraction') await f.controller.extractFloor(1);
        vi.mocked(f.extractor.extract).mockRejectedValueOnce(new Error('first extraction failed'));
        await expect(f.controller.reextractFloor(1)).rejects.toThrow('first extraction failed');
      } else if (upstream === 'inactive swipe') {
        await f.controller.extractFloor(1); f.context.chat![1].swipe_id = 1;
      }
      await f.controller.extractFloor(2); await f.controller.extractFloor(3);
      f.context.chat![0].mes += '修正'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[2].status).toBe('stale_edit'));
      f.context.chat![1].mes += '另一处修正'; f.events.get('MESSAGE_EDITED')!(1);
      await f.controller.runRecallPreview();
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      expect(f.controller.getState().chronicle.slice(2).map(item => item.status)).toEqual(['stale_edit', 'stale_edit']);
      // Explicit confirmation clears the local edit marker; a failed upstream still blocks future cascades.
      await expect(f.controller.keepStaleFloorsAsIs({ floorStart: 2, floorEnd: 3 })).resolves.toEqual({ kept: 2 });
      f.context.chat![0].mes += '再修正'; f.events.get('MESSAGE_EDITED')!(0);
      await f.controller.runRecallPreview();
      const failed = upstream === 'failed' || upstream === 'failed reextraction';
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: failed ? 0 : 2 });
      if (failed) {
        expect((await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 1)!.status).toBe('error');
        expect(f.controller.getState().chronicle.slice(2).map(item => item.status)).toEqual(['stale_edit', 'stale_edit']);
      }
    } finally { await f.finish(); }
  });

  it.each(['single', 'batch'])('[3] rejects synchronous edits immediately after %s confirmation', async mode => {
    const f = setup(1);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      f.context.chat![0].mes += '待确认';
      const before = await f.storage.getDeltas(f.host.chatId!);
      const keep = mode === 'single' ? f.controller.keepFloorAsIs(0) : f.controller.keepStaleFloorsAsIs();
      f.context.chat![0].mes += '点击后又修改';
      await expect(keep).resolves.toMatchObject({ kept: 0 });
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(before);
    } finally { await f.finish(); }
  });

  it.each(['single', 'batch'])('[3] rejects a chat switch immediately after %s confirmation', async mode => {
    const f = setup(1);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const chatId = f.host.chatId!, [delta] = await f.storage.getDeltas(chatId);
      f.context.chatId = 'other';
      const otherChatId = f.host.chatId!;
      await f.storage.saveDelta({ ...delta, chatId: otherChatId, key: `${otherChatId}::0::0` });
      f.context.chatId = 'room'; f.context.chat![0].mes += '待确认';
      const before = await f.storage.getDeltas(chatId), otherBefore = await f.storage.getDeltas(otherChatId);
      const keep = mode === 'single' ? f.controller.keepFloorAsIs(0) : f.controller.keepStaleFloorsAsIs();
      f.context.chatId = 'other';
      await expect(keep).resolves.toMatchObject({ kept: 0 });
      expect(await f.storage.getDeltas(chatId)).toEqual(before);
      expect(await f.storage.getDeltas(otherChatId)).toEqual(otherBefore);
    } finally { await f.finish(); }
  });

  it.each(['single', 'batch'])('[3] rejects edits during the initial refresh for %s keep', async mode => {
    const f = setup(1), entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      f.context.chat![0].mes += '待确认';
      const before = await f.storage.getDeltas(f.host.chatId!);
      vi.stubGlobal('Mvu', { getMvuData: async () => { entered.resolve(); await release.promise; return { x: 1 }; } });
      const keep = mode === 'single' ? f.controller.keepFloorAsIs(0) : f.controller.keepStaleFloorsAsIs();
      await entered.promise;
      f.context.chat![0].mes += '刷新时修改'; release.resolve();
      await expect(keep).resolves.toMatchObject({ kept: 0 });
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(before);
    } finally { release.resolve(); await f.finish(); }
  });

  it('[4] never offers or accepts keep for an edited first-extraction failure', async () => {
    const f = setup(1);
    try {
      await f.controller.ready;
      vi.mocked(f.extractor.extract).mockRejectedValueOnce(new Error('first extraction failed'));
      await expect(f.controller.extractFloor(0)).rejects.toThrow('first extraction failed');
      f.context.chat![0].mes += '修正'; f.events.get('MESSAGE_EDITED')!(0);
      await f.controller.runRecallPreview();
      expect(f.controller.getState().chronicle[0]).toMatchObject({ status: 'error', canKeepAsIs: false });
      const before = await f.storage.getDeltas(f.host.chatId!);
      expect(before[0]).toMatchObject({ inputHash: '', status: 'error', upsertEvents: [] });
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
      await expect(f.controller.keepStaleFloorsAsIs()).resolves.toEqual({ kept: 0 });
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(before);
    } finally { await f.finish(); }
  });

  it.each(['error', 'pending'] as const)('[4] excludes persisted %s records whose edited view becomes stale_edit', async status => {
    const f = setup(1);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const [delta] = await f.storage.getDeltas(f.host.chatId!);
      await f.storage.updateDeltaStatuses([{ key: delta.key, status }]);
      f.context.chat![0].mes += '修正'; await f.controller.runRecallPreview();
      expect(f.controller.getState().chronicle[0]).toMatchObject({ status: 'stale_edit', canKeepAsIs: false });
      await expect(f.controller.keepFloorAsIs(0)).resolves.toMatchObject({ kept: 0 });
      await expect(f.controller.keepStaleFloorsAsIs()).resolves.toEqual({ kept: 0 });
      expect((await f.storage.getDeltas(f.host.chatId!))[0].status).toBe(status);
    } finally { await f.finish(); }
  });

  it('[4] rechecks persisted eligibility after selecting a keep target', async () => {
    const f = setup(1);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      f.context.chat![0].mes += '修正';
      const read = f.storage.getDeltas.bind(f.storage);
      let reads = 0;
      vi.spyOn(f.storage, 'getDeltas').mockImplementation(async (chatId, options) => {
        if (++reads === 2) {
          const [delta] = await read(chatId, options);
          await f.storage.updateDeltaStatuses([{ key: delta.key, status: 'error' }]);
        }
        return read(chatId, options);
      });
      await expect(f.controller.keepFloorAsIs(0)).resolves.toMatchObject({ kept: 0 });
      expect((await read(f.host.chatId!))[0].status).toBe('error');
    } finally { await f.finish(); }
  });

  it.each(['single', 'batch'])('[5] preserves persisted stale_mvu when MVU reads fail during %s keep', async mode => {
    const f = setup(1);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const [delta] = await f.storage.getDeltas(f.host.chatId!);
      await f.storage.updateDeltaStatuses([{ key: delta.key, status: 'stale_mvu' }]);
      f.context.chat![0].mes += '修正';
      vi.stubGlobal('Mvu', { getMvuData: async () => { throw new Error('MVU unavailable'); } });
      await expect(mode === 'single' ? f.controller.keepFloorAsIs(0) : f.controller.keepStaleFloorsAsIs()).resolves.toMatchObject({ kept: 1 });
      expect((await f.storage.getDeltas(f.host.chatId!))[0]).toMatchObject({ status: 'stale_mvu', mvuHash: delta.mvuHash });
      expect(f.controller.getState().chronicle[0].status).toBe('stale_mvu');
    } finally { await f.finish(); }
  });

  it('[6] does not rebase a chapter to accept an independent MVU change', async () => {
    const f = setup(1);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const deltas = await f.storage.getDeltas(f.host.chatId!), graph = f.controller.getState().projectedGraph!;
      const chapter = createChapterSummary(f.host.chatId!, 0, 0, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙', summary: '旧章节', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      await f.storage.saveChapter(chapter);
      f.context.chat![0].variables = { x: 2 }; f.context.chat![0].mes += '修正';
      await expect(f.controller.keepFloorAsIs(0)).resolves.toMatchObject({ kept: 1 });
      expect(f.controller.getState().chronicle[0].status).toBe('stale_mvu');
      expect(f.controller.getState().chapters[0].status).toBe('stale');
      expect((await f.storage.getChapters(f.host.chatId!))[0]).toEqual(chapter);
    } finally { await f.finish(); }
  });

  it.each(['keep', 'reextract', 'mvu change'] as const)('[7] handles sequential chapter confirmations followed by %s', async next => {
    const f = setup(2);
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      const deltas = await f.storage.getDeltas(f.host.chatId!), graph = f.controller.getState().projectedGraph!;
      const chapter = createChapterSummary(f.host.chatId!, 0, 1, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙', summary: '旧章节', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      await f.storage.saveChapter(chapter);
      f.context.chat![0].mes += '修正'; f.context.chat![1].mes += '独立修正';
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      expect(f.controller.getState().chronicle.map(item => item.status)).toEqual(['ok', 'stale_edit']);
      expect(f.controller.getState().chapters[0].status).toBe('stale');
      const [rebased] = await f.storage.getChapters(f.host.chatId!);
      expect(rebased.sourceDeltaHash).not.toBe(chapter.sourceDeltaHash);
      if (next === 'reextract') await f.controller.reextractFloor(1);
      else {
        if (next === 'mvu change') f.context.chat![1].variables = { x: 2 };
        await expect(f.controller.keepFloorAsIs(1)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      }
      expect(f.controller.getState().chapters[0].status).toBe(next === 'keep' ? 'ok' : 'stale');
      if (next === 'keep') expect(f.controller.getState().chronicle.every(item => item.status === 'ok')).toBe(true);
      else expect((await f.storage.getChapters(f.host.chatId!))[0].sourceDeltaHash).toBe(rebased.sourceDeltaHash);
    } finally { await f.finish(); }
  });

  it('[8] uses the extraction input hash after cancelling user pairing', async () => {
    const f = setup(2);
    try {
      f.context.chat![0].is_user = true;
      await f.controller.ready; await f.controller.extractFloor(1);
      const [before] = await f.storage.getDeltas(f.host.chatId!);
      expect(before.pairedUserProseHash).toBeTruthy();
      await f.controller.updateSettings(settings => ({ ...settings, trigger: { ...settings.trigger, extractUserFloors: true } }));
      await expect(f.controller.keepFloorAsIs(1)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      const [after] = await f.storage.getDeltas(f.host.chatId!);
      expect(after.pairedUserProseHash).toBe('');
      expect(after.inputHash).toBe(hashInput(f.context.chat![1].mes, { x: 1 }));
      const calls = vi.mocked(f.extractor.extract).mock.calls.length;
      await f.controller.extractFloor(1);
      expect(f.extractor.extract).toHaveBeenCalledTimes(calls);
    } finally { await f.finish(); }
  });
});

describe('keep memory atomicity regressions', () => {
  it.each(['target error', 'empty inputHash', 'middle conflict', 'middle reextraction', 'middle edit'] as const)('aborts the entire cascade on a pre-transaction %s', async conflict => {
    const f = setup(3), entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready;
      for (let floor = 0; floor < 3; floor++) await f.controller.extractFloor(floor);
      f.context.chat![0].mes += '修正'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle.every(item => item.status === 'stale_edit')).toBe(true));
      const write = f.storage.applyKeepAsIsTransaction.bind(f.storage);
      vi.spyOn(f.storage, 'applyKeepAsIsTransaction').mockImplementation(async (...args) => {
        expect(args[1]).toHaveLength(3); expect(args[2].allOrNothing).toBe(true);
        entered.resolve(); await release.promise; return write(...args);
      });
      const keep = f.controller.keepFloorAsIs(0);
      await entered.promise;
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      if (conflict === 'target error') await f.storage.updateDeltaStatuses([{ key: deltas[0].key, status: 'error' }]);
      else if (conflict === 'empty inputHash') await f.storage.saveDelta({ ...deltas[0], inputHash: '' });
      else if (conflict === 'middle reextraction') await f.storage.saveDelta({ ...deltas[1], extractedAt: deltas[1].extractedAt + 1 });
      else if (conflict === 'middle conflict') await f.storage.saveDelta({ ...deltas[1], proseHash: hashText('独立确认后的正文') });
      else {
        f.context.chat![1].mes += '独立编辑'; f.events.get('MESSAGE_EDITED')!(1);
        await f.controller.runRecallPreview();
      }
      const before = await f.storage.getDeltas(f.host.chatId!);
      release.resolve();
      await expect(keep).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(before);
    } finally { release.resolve(); await f.finish(); }
  });

  it('skips only conflicting rows in a batch transaction', async () => {
    const f = setup(2);
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      f.context.chat![0].mes += '修正'; f.context.chat![1].mes += '独立修正';
      const write = f.storage.applyKeepAsIsTransaction.bind(f.storage);
      vi.spyOn(f.storage, 'applyKeepAsIsTransaction').mockImplementationOnce(async (chatId, updates, options) => {
        expect(options.allOrNothing).toBe(false);
        await f.storage.updateDeltaStatuses([{ key: updates[0].key, status: 'error' }]);
        return write(chatId, updates, options);
      });
      await expect(f.controller.keepStaleFloorsAsIs()).resolves.toEqual({ kept: 1 });
      expect((await f.storage.getDeltas(f.host.chatId!)).map(delta => delta.status)).toEqual(['error', 'ok']);
    } finally { await f.finish(); }
  });

  it('preserves a remote dependency on an edited upstream whose re-extraction failed', async () => {
    const f = setup(5);
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      const sources = await f.storage.getDeltas(f.host.chatId!);
      vi.mocked(f.extractor.extract).mockImplementation(async input => {
        const delta = createFloorDelta(input, empty);
        if (input.floorId === 4) delta.resolveLoopIds = sources.map(source => ({ eventId: source.upsertEvents[0].id, status: 'resolved' as const, resolvedAtFloor: 4 }));
        return delta;
      });
      for (let floor = 2; floor < 5; floor++) await f.controller.extractFloor(floor);
      vi.mocked(f.extractor.extract).mockRejectedValueOnce(new Error('re-extraction failed'));
      await expect(f.controller.reextractFloor(1)).rejects.toThrow('re-extraction failed');
      f.context.chat![1].mes += '失败后编辑'; f.events.get('MESSAGE_EDITED')!(1);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[4].status).toBe('stale_edit'));
      f.context.chat![0].mes += '修正'; f.events.get('MESSAGE_EDITED')!(0);
      await f.controller.runRecallPreview();
      await expect(f.controller.keepFloorAsIs(0)).resolves.toMatchObject({ kept: 1 });
      expect(f.controller.getState().chronicle[4].status).toBe('stale_edit');
      expect((await f.storage.getDeltas(f.host.chatId!))[4].status).toBe('stale_edit');
    } finally { await f.finish(); }
  });

  it('does not restore dependents extracted before another upstream was re-extracted', async () => {
    const f = setup(4);
    try {
      await f.controller.ready;
      for (let floor = 0; floor < 4; floor++) await f.controller.extractFloor(floor);
      f.context.chat![0].mes += '修正'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle.every(item => item.status === 'stale_edit')).toBe(true));
      f.context.chat![1].mes += '独立编辑'; f.events.get('MESSAGE_EDITED')!(1);
      await f.controller.runRecallPreview();
      vi.mocked(f.extractor.extract).mockImplementationOnce(async input => {
        const delta = createFloorDelta(input, model('重抽后的新事实'));
        delta.extractedAt = Date.now() + 1;
        return delta;
      });
      await f.controller.reextractFloor(1);
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      expect(deltas[1].extractedAt).toBeGreaterThan(deltas[2].extractedAt);
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      expect(f.controller.getState().chronicle.slice(2).map(item => item.status)).toEqual(['stale_edit', 'stale_edit']);
    } finally { await f.finish(); }
  });

  it('never promotes a first-extraction failure after an observed MVU change and edits', async () => {
    const f = setup(1);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(settings => ({ ...settings, trigger: { ...settings.trigger, mvuChangeAction: 'mark_stale' } }));
      vi.mocked(f.extractor.extract).mockRejectedValueOnce(new Error('first extraction failed'));
      await expect(f.controller.extractFloor(0)).rejects.toThrow('first extraction failed');
      const onChange = vi.spyOn(f.controller as unknown as { onMvuChange(floorId: number, snapshot: import('../src/st/mvuObserver').MvuSnapshot): Promise<void> }, 'onMvuChange');
      f.context.chat![0].variables = { x: 2 }; f.events.get('mag_variable_update_ended')!();
      await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
      await onChange.mock.results[0].value;
      expect((await f.storage.getDeltas(f.host.chatId!))[0]).toMatchObject({ inputHash: '', status: 'error' });
      f.context.chat![0].mes += '编辑'; f.events.get('MESSAGE_EDITED')!(0);
      await f.controller.runRecallPreview();
      expect(f.controller.getState().chronicle[0]).toMatchObject({ status: 'error', canKeepAsIs: false });
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
      await expect(f.controller.keepStaleFloorsAsIs()).resolves.toEqual({ kept: 0 });
      expect((await f.storage.getDeltas(f.host.chatId!))[0]).toMatchObject({ inputHash: '', status: 'error' });
    } finally { await f.finish(); }
  });

  it.each(['changed', 'unchanged', 'newly added', 'absent'] as const)('handles %s MVU conservatively when reads fail after upstream editing', async mvu => {
    const f = setup(2);
    try {
      if (mvu === 'absent' || mvu === 'newly added') for (const message of f.context.chat!) delete message.variables;
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      const deltas = await f.storage.getDeltas(f.host.chatId!), graph = f.controller.getState().projectedGraph!;
      const chapter = createChapterSummary(f.host.chatId!, 0, 1, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙', summary: '旧章节', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      await f.storage.saveChapter(chapter);
      if (mvu === 'absent' || mvu === 'newly added') expect(deltas[1].mvuHash).toBe(hashJson(null));
      if (mvu === 'changed' || mvu === 'newly added') {
        f.context.chat![1].variables = { x: 2 }; f.events.get('mag_variable_update_ended')!();
        await vi.waitFor(() => expect(f.controller.getState().chronicle[1].status).toBe('stale_mvu'));
        expect((await f.storage.getDeltas(f.host.chatId!))[1].status).toBe('stale_mvu');
      }
      f.context.chat![0].mes += '编辑'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[1].status).toBe('stale_edit'));
      if (mvu !== 'absent') vi.stubGlobal('Mvu', { getMvuData: async () => { throw new Error('MVU unavailable'); } });
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 1 });
      const status = mvu === 'absent' ? 'ok' : 'stale_mvu';
      expect((await f.storage.getDeltas(f.host.chatId!))[1].status).toBe(status);
      expect(f.controller.getState().chronicle[1].status).toBe(status);
      expect(f.controller.getState().chapters[0].status).toBe(mvu === 'absent' ? 'ok' : 'stale');
      if (mvu !== 'absent') expect((await f.storage.getChapters(f.host.chatId!))[0]).toEqual(chapter);
    } finally { await f.finish(); }
  });

  it('serializes concurrent confirmations from two controllers sharing a database and chapter', async () => {
    const factory = new IDBFactory(), f = setup(2, false, factory);
    const otherStorage = new GraphStorage('runtime-regressions', factory);
    let other: MemoGraphRuntimeController | undefined;
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      const deltas = await f.storage.getDeltas(f.host.chatId!), graph = f.controller.getState().projectedGraph!;
      const chapter = createChapterSummary(f.host.chatId!, 0, 1, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙', summary: '旧章节', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      chapter.embedding = [1, 2]; await f.storage.saveChapter(chapter);
      other = new MemoGraphRuntimeController(f.host, otherStorage, { extractor: f.extractor, embeddings: f.embeddings });
      await other.ready;
      f.context.chat![0].mes += '编辑'; f.context.chat![1].mes += '独立编辑';
      const entered = deferred<void>(), write = f.storage.applyKeepAsIsTransaction.bind(f.storage), otherWrite = otherStorage.applyKeepAsIsTransaction.bind(otherStorage);
      let arrivals = 0;
      const gate = async () => { if (++arrivals === 2) entered.resolve(); await entered.promise; };
      vi.spyOn(f.storage, 'applyKeepAsIsTransaction').mockImplementationOnce(async (...args) => { await gate(); return write(...args); });
      vi.spyOn(otherStorage, 'applyKeepAsIsTransaction').mockImplementationOnce(async (...args) => { await gate(); return otherWrite(...args); });
      await expect(Promise.all([f.controller.keepFloorAsIs(0), other.keepFloorAsIs(1)])).resolves.toEqual([
        { kept: 1, restoredDownstream: 0 }, { kept: 1, restoredDownstream: 0 },
      ]);
      await f.controller.runRecallPreview();
      expect((await f.storage.getDeltas(f.host.chatId!)).map(delta => delta.status)).toEqual(['ok', 'ok']);
      expect(f.controller.getState().chapters[0].status).toBe('ok');
      expect((await f.storage.getChapters(f.host.chatId!))[0].embedding).toEqual([1, 2]);
    } finally { other?.dispose(); await otherStorage.close(); await f.finish(); }
  });

  it('aborts confirmation when the paired user is renamed synchronously', async () => {
    const f = setup(2);
    try {
      f.context.chat![0].is_user = true; f.context.chat![0].name = '原名';
      await f.controller.ready; await f.controller.extractFloor(1);
      f.context.chat![1].mes += '编辑';
      const before = await f.storage.getDeltas(f.host.chatId!);
      const keep = f.controller.keepFloorAsIs(1);
      f.context.chat![0].name = '新名';
      await expect(keep).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(before);
    } finally { await f.finish(); }
  });

  it('does not restore downstream floors invalidated by an earlier re-extraction of the target floor', async () => {
    const f = setup(2);
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      await new Promise(resolve => setTimeout(resolve, 2));
      vi.mocked(f.extractor.extract).mockImplementationOnce(async input => createFloorDelta(input, JSON.stringify({
        entities: [{ id: 'lin', name: '林', kind: 'character', aliases: [], summary: '已改变的新事实' }],
        events: [{ id: 'ev_new', modality: 'FACT', actorIds: ['lin'], targetIds: [], atom: '林改变了事实', verbatimQuotes: [], salience: 0.9 }],
        edges: [],
      })));
      await f.controller.reextractFloor(0);
      expect(f.controller.getState().chronicle[1].status).toBe('stale_edit');
      f.context.chat![0].mes += '小改'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[0].status).toBe('stale_edit'));
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      expect(f.controller.getState().chronicle.map(item => item.status)).toEqual(['ok', 'stale_edit']);
    } finally { await f.finish(); }
  });

  it('does not restore downstream floors after another upstream switches to an unextracted swipe', async () => {
    const f = setup(3);
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1); await f.controller.extractFloor(2);
      f.context.chat![1].swipe_id = 1; f.context.chat![1].mes = '完全不同的新分支';
      f.events.get('MESSAGE_SWIPED')!(1);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[2].status).toBe('stale_edit'));
      f.context.chat![0].mes += '小改'; f.events.get('MESSAGE_EDITED')!(0);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[0].status).toBe('stale_edit'));
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 1, restoredDownstream: 0 });
      expect(f.controller.getState().chronicle.map(item => item.status)).toEqual(['ok', 'unextracted', 'stale_edit']);
    } finally { await f.finish(); }
  });

  it('aborts a cascade transaction when another controller turns an upstream floor into error before commit', async () => {
    const factory = new IDBFactory(), f = setup(3, false, factory);
    const otherStorage = new GraphStorage('runtime-regressions', factory);
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1); await f.controller.extractFloor(2);
      f.context.chat![1].mes += '小改'; f.events.get('MESSAGE_EDITED')!(1);
      await vi.waitFor(() => expect(f.controller.getState().chronicle[2].status).toBe('stale_edit'));
      const d0 = (await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 0)!;
      const write = f.storage.applyKeepAsIsTransaction.bind(f.storage);
      vi.spyOn(f.storage, 'applyKeepAsIsTransaction').mockImplementationOnce(async (...args) => {
        await otherStorage.updateDeltaStatuses([{ key: d0.key, expectedExtractedAt: d0.extractedAt, status: 'error', errorMessage: 'reextract failed' }]);
        return write(...args);
      });
      await expect(f.controller.keepFloorAsIs(1)).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
      expect((await f.storage.getDeltas(f.host.chatId!)).sort((a, b) => a.floorId - b.floorId).map(delta => delta.status)).toEqual(['error', 'ok', 'stale_edit']);
    } finally { await otherStorage.close(); await f.finish(); }
  });

  it('does not let MVU changes overwrite a failed re-extraction error status into confirmable stale_mvu', async () => {
    const f = setup(1);
    try {
      await f.controller.ready;
      await f.controller.updateSettings(settings => ({ ...settings, trigger: { ...settings.trigger, mvuChangeAction: 'mark_stale' } }));
      await f.controller.extractFloor(0);
      f.context.chat![0].mes += '编辑';
      vi.mocked(f.extractor.extract).mockRejectedValueOnce(new Error('reextract failed'));
      await expect(f.controller.reextractFloor(0)).rejects.toThrow('reextract failed');
      expect((await f.storage.getDeltas(f.host.chatId!))[0].status).toBe('error');
      const onChange = vi.spyOn(f.controller as unknown as { onMvuChange(floorId: number, snapshot: import('../src/st/mvuObserver').MvuSnapshot): Promise<void> }, 'onMvuChange');
      f.context.chat![0].variables = { x: 2 }; f.events.get('mag_variable_update_ended')!();
      await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
      await onChange.mock.results[0].value;
      expect((await f.storage.getDeltas(f.host.chatId!))[0].status).toBe('error');
      f.context.chat![0].variables = { x: 1 };
      await expect(f.controller.keepFloorAsIs(0)).resolves.toEqual({ kept: 0, restoredDownstream: 0 });
      expect((await f.storage.getDeltas(f.host.chatId!))[0].status).toBe('error');
    } finally { await f.finish(); }
  });

  it('recovers a shared chapter when the same controller confirms two edited floors concurrently', async () => {
    const f = setup(2);
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      const deltas = await f.storage.getDeltas(f.host.chatId!), graph = f.controller.getState().projectedGraph!;
      const chapter = createChapterSummary(f.host.chatId!, 0, 1, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙', summary: '旧章节', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      await f.storage.saveChapter(chapter);
      f.context.chat![0].mes += '编辑0'; f.context.chat![1].mes += '编辑1';
      await expect(Promise.all([f.controller.keepFloorAsIs(0), f.controller.keepFloorAsIs(1)])).resolves.toEqual([
        { kept: 1, restoredDownstream: 0 }, { kept: 1, restoredDownstream: 0 },
      ]);
      expect((await f.storage.getDeltas(f.host.chatId!)).map(delta => delta.status)).toEqual(['ok', 'ok']);
      expect(f.controller.getState().chapters[0].status).toBe('ok');
    } finally { await f.finish(); }
  });
});

describe('restricted recall request and generation recovery regressions', () => {
  it.each([
    { reextract: true, historical: false }, { reextract: false, historical: true }, { reextract: true, historical: true },
  ])('keeps deleted floor prose out of Rerank and Wire after real extraction (reextract=$reextract, historical=$historical)', async ({ reextract, historical }) => {
    const f = setup(3);
    try {
      f.context.chat![0].mes = '林辞公开送信。第二辆马车北上。';
      f.context.chat![2].mes = `${historical ? '截至第1楼' : ''}回忆林辞公开送信`; f.context.chat![2].is_user = true;
      await f.controller.ready;
      f.extractor.extract = Extractor.prototype.extract;
      const output = {
        entities: [{ id: 'viewer', name: '林辞', kind: 'character', aliases: [], summary: '' }],
        events: [
          { id: 'public', modality: 'FACT', atom: '林辞公开送信', actorIds: ['viewer'], targetIds: [], verbatimQuotes: [], salience: 1 },
          { id: 'unbound', modality: 'FACT', atom: '另队沿北线离城', actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 },
        ], edges: [],
      };
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockResolvedValue(JSON.stringify(output));
      await f.controller.extractFloor(0);
      const initial = f.controller.getState().projectedGraph!;
      const deleted = [...initial.events.values()].find(event => event.atom === '另队沿北线离城')!;
      expect(deleted.id).toMatch(/^EV_0_0_/);
      expect(initial.spans.get('SP_0_0_0')!.text).toContain('第二辆马车北上');
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: deleted.id });
      if (reextract) {
        complete.mockResolvedValue(JSON.stringify({ ...output, events: output.events.slice(0, 1) }));
        await f.controller.reextractFloor(0);
        const stored = (await f.storage.getDeltas(f.host.chatId!))[0];
        expect(stored.upsertEvents.some(event => event.id === deleted.id)).toBe(false);
        expect(stored.evidenceSpans[0].text).toContain('第二辆马车北上');
      }
      complete.mockRestore();
      const preset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, rerankPresets: [preset], activeRerankPresetId: preset.id,
        retrieval: { ...s.retrieval, queryRewriteEnabled: false },
        budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      expect(f.controller.getState().projectedGraph!.spans.size).toBe(0);
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      const snapshot = await f.controller.runRecallPreview();
      expect(rerank).toHaveBeenCalledOnce();
      expect(JSON.stringify(rerank.mock.calls)).not.toContain('第二辆马车北上');
      expect(snapshot!.wireText).toContain('林辞公开送信');
      expect(snapshot!.wireText).not.toContain('第二辆马车北上');
      expect(snapshot!.activatedSpanIds).toEqual([]);
      expect(snapshot!.activatedEventIds).not.toContain(deleted.id);
    } finally { await f.finish(); }
  });

  it.each(['deleted-only', 'reextracted', 'hooks'] as const)('excludes deleted recent prose, atoms and hooks from continuation Rerank queries with Rewrite disabled (%s)', async scenario => {
    const f = setup(4);
    try {
      f.context.chat![0].mes = '林辞公开送信';
      f.context.chat![2].mes = '林辞公开送信。第二辆马车北上。';
      f.context.chat![3].mes = '继续'; f.context.chat![3].is_user = true;
      await f.controller.ready;
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify({
        entities: [{ id: 'viewer', name: '林辞', kind: 'character', aliases: [], summary: '' }],
        events: [
          { id: 'public', modality: 'FACT', atom: '林辞公开送信', actorIds: ['viewer'], targetIds: [], verbatimQuotes: [], salience: 1 },
          ...(input.floorId === 2 ? [{ id: 'deleted', modality: 'FACT', atom: '第二辆马车北上', actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 }] : []),
        ], edges: [],
      })));
      await f.controller.extractFloor(0); await f.controller.extractFloor(2);
      const deleted = [...f.controller.getState().projectedGraph!.events.values()].find(event => event.atom === '第二辆马车北上')!;
      if (scenario === 'hooks') {
        const delta = (await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 2)!;
        delta.nextTurnHooks = { activeEntityIds: ['viewer'], cues: ['第二辆马车北上'] };
        await f.storage.saveDelta(delta);
      }
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: deleted.id });
      if (scenario === 'reextracted') {
        const extract = vi.mocked(f.extractor.extract).getMockImplementation()!;
        vi.mocked(f.extractor.extract).mockImplementationOnce(async (...args) => {
          const delta = await extract(...args);
          delta.upsertEvents = delta.upsertEvents.filter(event => event.id !== deleted.id);
          return delta;
        });
        await f.controller.reextractFloor(2);
        expect((await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 2)!.upsertEvents.some(event => event.id === deleted.id)).toBe(false);
      }
      const preset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, keepRecentFloors: 2 },
        retrieval: { ...s.retrieval, queryRewriteEnabled: false }, rerankPresets: [preset], activeRerankPresetId: preset.id,
        budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const complete = vi.spyOn(LlmClient.prototype, 'complete');
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      const snapshot = await f.controller.runRecallPreview();
      expect(complete).not.toHaveBeenCalled();
      expect(rerank).toHaveBeenCalledOnce();
      expect(rerank.mock.calls[0][1]).toContain('林辞公开送信');
      expect(JSON.stringify(rerank.mock.calls)).not.toContain('第二辆马车北上');
      expect(snapshot!.wireText).not.toContain('第二辆马车北上');
    } finally { await f.finish(); }
  });

  it('drops real extraction spans with an unbound entity-free event before and after delete_event', async () => {
    const f = setup(3);
    try {
      f.context.chat![0].mes = '林辞公开送信。第二辆马车北上。';
      f.context.chat![2].mes = '回忆林辞公开送信'; f.context.chat![2].is_user = true;
      await f.controller.ready;
      f.extractor.extract = Extractor.prototype.extract;
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockResolvedValue(JSON.stringify({
        entities: [{ id: 'viewer', name: '林辞', kind: 'character', aliases: [], summary: '' }],
        events: [
          { id: 'public', modality: 'FACT', atom: '林辞公开送信', actorIds: ['viewer'], targetIds: [], verbatimQuotes: ['第二辆马车北上'], salience: 1 },
          { id: 'unbound', modality: 'FACT', atom: '另队沿北线离城', actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 },
        ], edges: [],
      }));
      await f.controller.extractFloor(0);
      expect(complete).toHaveBeenCalledOnce();
      complete.mockRestore();
      const before = f.controller.getState().projectedGraph!;
      const publicEvent = [...before.events.values()].find(event => event.atom === '林辞公开送信')!;
      const unbound = [...before.events.values()].find(event => event.atom === '另队沿北线离城')!;
      const span = [...before.spans.values()][0];
      expect(unbound).toMatchObject({ actorIds: [], targetIds: [], verbatimQuotes: [] });
      expect(span.eventIds).toEqual([publicEvent.id]);
      expect(span.text).toContain('第二辆马车北上');
      expect(filterByPerspective(before, { mode: 'character', entityIds: publicEvent.actorIds }, {
        events: [...before.events.values()], spans: [span],
      }).spans).toEqual([]);
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: unbound.id });
      expect(f.controller.getState().projectedGraph!.events.has(publicEvent.id)).toBe(true);
      expect(f.controller.getState().projectedGraph!.spans.size).toBe(0);
      expect(f.controller.getState().projectedGraph!.events.get(publicEvent.id)!.verbatimQuotes).toEqual([]);
      const preset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, rerankPresets: [preset], activeRerankPresetId: preset.id,
        budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      for (const query of ['回忆林辞公开送信', '从林辞的视角回忆公开送信', '从林辞的视角截至第1楼回忆公开送信']) {
        const snapshot = await f.controller.runRecallPreview(query);
        expect(snapshot!.wireText).toContain('林辞公开送信');
        expect(snapshot!.wireText).not.toContain('第二辆马车北上');
        expect(snapshot!.activatedSpanIds).toEqual([]);
      }
      expect(rerank).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(rerank.mock.calls)).not.toContain('第二辆马车北上');
      expect(publicEvent.verbatimQuotes).toEqual(['第二辆马车北上']);
    } finally { await f.finish(); }
  });

  it.each(['manual', 'legacy-import', 'legacy-storage'] as const)('keeps legacy event redactions after re-extraction with unchanged prose and Swipe, including continue and asOfFloor recall (%s)', async mode => {
    const f = setup(3);
    try {
      f.context.chat![0].mes = '林辞公开送信。第二辆马车北上。';
      f.context.chat![2].mes = '回忆林辞公开送信'; f.context.chat![2].is_user = true;
      await f.controller.ready;
      const publicModel = { entities: [{ id: 'viewer', name: '林辞', kind: 'character', aliases: [], summary: '' }],
        events: [{ id: 'public', modality: 'FACT', atom: '林辞公开送信', actorIds: ['viewer'], targetIds: [], verbatimQuotes: ['第二辆马车北上'], salience: 1 }],
        edges: [], nextTurnHooks: { activeEntityIds: ['viewer'], cues: ['第二辆马车北上'] } };
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify(publicModel)));
      await f.controller.extractFloor(0);
      const bundle = parseExportBundle(await f.controller.exportChatMemoryJson()), delta = bundle.deltas[0];
      delta.upsertEvents.push({ id: 'legacy-north', floorId: 0, swipeId: 0, modality: 'FACT', atom: '第二辆马车北上',
        actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 });
      if (mode === 'legacy-import') bundle.manualOverrides.deletedEventIds = ['legacy-north'];
      expect(bundle.manualOverrides).not.toHaveProperty('deletedEventPaths');
      expect(bundle.manualOverrides).not.toHaveProperty('deletedEventRedactions');
      await f.controller.importChatMemoryJson(JSON.stringify(bundle));
      expect(f.controller.getState().projectedGraph!.events.has('legacy-north')).toBe(mode !== 'legacy-import');
      if (mode === 'manual') {
        await f.controller.applyManualOverride({ type: 'delete_event', eventId: 'legacy-north' });
        await f.controller.applyManualOverride({ type: 'delete_event', eventId: 'legacy-north' });
      } else if (mode === 'legacy-storage') {
        const overrides = createEmptyManualOverrides(); overrides.deletedEventIds = ['legacy-north'];
        await f.storage.saveOverrides(f.host.chatId!, overrides); await f.controller['refresh']();
      }
      if (mode !== 'legacy-storage') expect((await f.storage.getOverrides(f.host.chatId!)).deletedEventPaths).toEqual(['0:0']);
      await f.controller.reextractFloor(0);
      expect((await f.storage.getOverrides(f.host.chatId!)).deletedEventRedactions).toEqual([{
        eventId: 'legacy-north', floorId: 0, swipeId: 0, proseHash: delta.proseHash, atom: '第二辆马车北上',
        actorIds: [], targetIds: [], secretTexts: [],
      }]);
      const current = (await f.storage.getDeltas(f.host.chatId!))[0];
      expect(current.proseHash).toBe(delta.proseHash);
      expect(current.swipeId).toBe(0);
      expect(current.upsertEvents.some(event => event.id === 'legacy-north')).toBe(false);
      expect(current.evidenceSpans.map(span => span.id)).toContain('SP_0_0_0');
      expect(current.evidenceSpans[0].text).toContain('第二辆马车北上');
      const projected = f.controller.getState().projectedGraph!;
      expect(projected.spans.size).toBe(0);
      expect([...projected.events.values()].every(event => event.verbatimQuotes.length === 0)).toBe(true);
      const local = buildLocalRecallContext({ latestUserText: '继续', recentTexts: [], latestAssistantText: '',
        truncationPlan: { ...f.controller.getState().truncationPlan!, sentFloorIds: [0, 2] }, deltas: [current], graph: projected });
      expect(local.shortContinue).toBe(true);
      expect(local.queries.join(' ')).not.toContain('第二辆马车北上');
      const preset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: false },
        rerankPresets: [preset], activeRerankPresetId: preset.id, budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      for (const query of ['回忆林辞公开送信', '截至第1楼回忆林辞公开送信', '从林辞的视角截至第1楼回忆公开送信', '继续']) {
        const snapshot = await f.controller.runRecallPreview(query);
        if (query !== '继续') expect(snapshot!.wireText).toContain('林辞公开送信');
        expect(snapshot!.wireText).not.toContain('第二辆马车北上');
        expect(snapshot!.activatedSpanIds).not.toContain('SP_0_0_0');
      }
      expect(rerank.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(rerank.mock.calls)).not.toMatch(/第二辆马车北上|SP_0_0_0/);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, alwaysKeepFloor0: true },
        retrieval: { ...s.retrieval, queryRewriteEnabled: true, decisionEnabled: false } }));
      const complete = vi.spyOn(f.controller['llm'], 'complete').mockResolvedValue('{"queries":["公开送信"],"entityIds":[],"loopIds":[]}');
      const continued = (await f.controller.runRecallPreview('继续'))!;
      expect(continued.truncationPlan.sentFloorIds).toEqual([0, 2]);
      expect(complete).toHaveBeenCalledOnce();
      expect(JSON.parse(complete.mock.calls[0][1][1].content).recentTexts).toEqual(['继续']);
      expect(JSON.stringify(complete.mock.calls)).not.toContain('第二辆马车北上');
      expect(continued.wireText).not.toContain('第二辆马车北上');
      expect(parseExportBundle(await f.controller.exportChatMemoryJson()).manualOverrides.deletedEventPaths).toEqual(['0:0']);
    } finally { await f.finish(); }
  });

  it('keeps a deleted event redacted after deleting an earlier floor and re-extracting the shifted message', async () => {
    const f = setup(4);
    try {
      f.context.chat![1].mes = '林辞公开送信。冬历十八日秘密会面。';
      f.context.chat![3].mes = '回忆林辞公开送信'; f.context.chat![3].is_user = true;
      const output = { entities: [{ id: 'viewer', name: '林辞', kind: 'character', aliases: [], summary: '' }],
        events: [{ id: 'public', modality: 'FACT', atom: '林辞公开送信', actorIds: ['viewer'], targetIds: [], verbatimQuotes: [], salience: 1 }], edges: [] };
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify(output)));
      await f.controller.ready; await f.controller.extractFloor(1);
      const original = (await f.storage.getDeltas(f.host.chatId!))[0];
      original.upsertEvents.push({ id: 'legacy-date', floorId: 1, swipeId: 0, modality: 'FACT', atom: '冬历十八日秘密会面',
        actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 });
      await f.storage.saveDelta(original); await f.controller['refresh']();
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: 'legacy-date' });
      expect((await f.storage.getOverrides(f.host.chatId!)).deletedEventPaths).toEqual(['1:0']);
      f.context.chat!.splice(0, 1); f.events.get('MESSAGE_DELETED')!(f.context.chat!.length);
      await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(3));
      expect((await f.storage.getOverrides(f.host.chatId!)).deletedEventPaths).toEqual([]);
      expect(f.controller['overrides'].deletedEventPaths).toEqual([]);
      await f.controller.reextractFloor(0);
      const shifted = (await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 0)!;
      expect(shifted.proseHash).toBe(original.proseHash);
      expect(shifted.evidenceSpans[0]).toMatchObject({ id: 'SP_0_0_0', text: expect.stringContaining('冬历十八日') });
      expect(f.controller.getState().projectedGraph!.spans.has('SP_0_0_0')).toBe(false);
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: false }, budget: { ...s.budget, bridgeMaxFloors: 0 } }));
      for (const query of ['公开送信', '继续', '截至第1楼公开送信']) {
        const snapshot = (await f.controller.runRecallPreview(query))!;
        if (query !== '继续') expect(snapshot.wireText).toContain('林辞公开送信');
        expect(snapshot.wireText).not.toContain('冬历十八日');
        expect(snapshot.activatedSpanIds).not.toContain('SP_0_0_0');
      }
    } finally { await f.finish(); }
  });

  it('blocks a deleted legacy event returning with a new ID on the second re-extraction before Rerank and Wire', async () => {
    const f = setup(3);
    try {
      f.context.chat![0].mes = '林辞公开送信。冬历十八日秘密会面。';
      f.context.chat![2].mes = '回忆林辞公开送信'; f.context.chat![2].is_user = true;
      const output = { entities: [{ id: 'viewer', name: '林辞', kind: 'character', aliases: [], summary: '' }],
        events: [{ id: 'public', modality: 'FACT', atom: '林辞公开送信', actorIds: ['viewer'], targetIds: [], verbatimQuotes: [], salience: 1 }], edges: [] };
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify(output)));
      await f.controller.ready; await f.controller.extractFloor(0);
      const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
      delta.upsertEvents.push({ id: 'legacy-date', floorId: 0, swipeId: 0, modality: 'FACT', atom: '冬历十八日秘密会面',
        actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 });
      await f.storage.saveDelta(delta); await f.controller['refresh']();
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: 'legacy-date' });
      await f.controller.reextractFloor(0);
      expect((await f.storage.getDeltas(f.host.chatId!))[0].upsertEvents).toHaveLength(1);
      output.events.push({ ...output.events[0], id: 'date-again', atom: '冬历十八日秘密会面', actorIds: [] });
      await f.controller.reextractFloor(0);
      const current = (await f.storage.getDeltas(f.host.chatId!))[0];
      const revived = current.upsertEvents.find(event => event.atom === '冬历十八日秘密会面')!;
      expect(revived.id).toMatch(/^EV_0_0_/);
      expect(f.controller.getState().projectedGraph!.events.has(revived.id)).toBe(false);
      const preset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: false },
        rerankPresets: [preset], activeRerankPresetId: preset.id, budget: { ...s.budget, bridgeMaxFloors: 0 } }));
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      for (const query of ['公开送信', '截至第1楼公开送信', '继续']) {
        const snapshot = (await f.controller.runRecallPreview(query))!;
        if (query !== '继续') expect(snapshot.wireText).toContain('林辞公开送信');
        expect(snapshot.wireText).not.toContain('冬历十八日');
        expect(snapshot.activatedEventIds).not.toContain(revived.id);
      }
      expect(rerank.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(rerank.mock.calls)).not.toMatch(/冬历十八日|date-again/);
      const overrides = parseExportBundle(await f.controller.exportChatMemoryJson()).manualOverrides;
      expect(overrides.deletedEventRedactions).toEqual([{
        eventId: 'legacy-date', floorId: 0, swipeId: 0, proseHash: delta.proseHash, atom: '冬历十八日秘密会面',
        actorIds: [], targetIds: [], secretTexts: [],
      }]);
    } finally { await f.finish(); }
  });

  it('keeps merged source 南枝 deleted during historical Rewrite and Wire after deleting 林辞', async () => {
    const f = setup(4);
    try {
      f.context.chat![0].mes = '公开送信';
      f.context.chat![3].mes = '截至第1楼回忆公开送信'; f.context.chat![3].is_user = true;
      await f.controller.ready; await f.controller.extractFloor(0);
      const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
      delta.upsertEntities = [{ id: 'linci', name: '林辞', kind: 'character', firstFloor: 0, lastFloor: 0, aliases: [], summary: '' },
        { id: 'nanzhi', name: '南枝', kind: 'character', firstFloor: 0, lastFloor: 0, aliases: [], summary: '' }];
      delta.upsertEvents = [{ id: 'public', floorId: 0, swipeId: 0, modality: 'FACT', actorIds: [], targetIds: [], atom: '公开送信',
        verbatimQuotes: [], salience: 1 }];
      delta.evidenceSpans = []; delta.upsertEdges = [];
      await f.storage.saveDelta(delta); await f.controller['refresh']();
      await f.controller.applyManualOverride({ type: 'merge_entities', sourceEntityId: 'nanzhi', targetEntityId: 'linci' });
      await f.controller.applyManualOverride({ type: 'delete_entity', entityId: 'linci' });
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: true },
        budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockResolvedValue('{"queries":["公开送信"],"entityIds":[],"loopIds":[]}');
      const snapshot = await f.controller.runRecallPreview();
      expect(complete).toHaveBeenCalledOnce();
      expect(JSON.parse(complete.mock.calls[0][1][1].content).entityRegistry).toEqual([]);
      expect(JSON.stringify(complete.mock.calls)).not.toContain('南枝');
      expect(snapshot!.wireText).toContain('公开送信');
      expect(snapshot!.wireText).not.toMatch(/南枝|林辞/);
    } finally { await f.finish(); }
  });

  it('keeps 南枝 deleted when its deleted merge target exists only on a sent floor in normal and asOfFloor 1/3 recall', async () => {
    const f = setup(6);
    try {
      f.context.chat![0].mes = '公开送信'; f.context.chat![4].mes = '林辞独自回程';
      f.context.chat![5].mes = '回忆公开送信'; f.context.chat![5].is_user = true;
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(4);
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      deltas[0].upsertEntities = [{ id: 'nanzhi', name: '南枝', kind: 'character', firstFloor: 0, lastFloor: 0, aliases: [], summary: '' }];
      deltas[0].upsertEvents = [{ id: 'public', floorId: 0, swipeId: 0, modality: 'FACT', actorIds: ['nanzhi'], targetIds: [],
        atom: '公开送信', verbatimQuotes: [], salience: 1 }];
      deltas[1].upsertEntities = [{ id: 'linci', name: '林辞', kind: 'character', firstFloor: 4, lastFloor: 4, aliases: [], summary: '' }];
      for (const delta of deltas) { delta.evidenceSpans = []; delta.upsertEdges = []; }
      await f.storage.saveDeltas(deltas); await f.controller['refresh']();
      await f.controller.applyManualOverride({ type: 'merge_entities', sourceEntityId: 'nanzhi', targetEntityId: 'linci' });
      await f.controller.applyManualOverride({ type: 'delete_entity', entityId: 'linci' });
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, keepRecentFloors: 3 },
        retrieval: { ...s.retrieval, queryRewriteEnabled: true }, budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockResolvedValue('{"queries":["公开送信"],"entityIds":[],"loopIds":[]}');
      for (const query of ['回忆公开送信', '截至第1楼回忆公开送信', '截至第3楼回忆公开送信']) {
        const snapshot = (await f.controller.runRecallPreview(query))!;
        expect(snapshot.truncationPlan.sentFloorIds).toEqual([3, 4, 5]);
        expect(snapshot.wireText).toContain('公开送信');
        expect(snapshot.wireText).not.toMatch(/南枝|林辞/);
        expect(snapshot.activatedEntityIds).not.toContain('nanzhi');
      }
      expect(complete).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(complete.mock.calls)).not.toContain('南枝');
      for (const [, messages] of complete.mock.calls) expect(JSON.parse(messages[1].content).entityRegistry).toEqual([]);
    } finally { await f.finish(); }
  });

  async function restrictedFixture(queryText: string, recent: 'safe' | 'mixed' | 'unwitnessed' | 'copied' = 'safe') {
    const f = setup(6);
    const texts = ['林辞查看木匣', '守门人暗中议事', '林辞踏青', '守门人密谋改装木匣', '林辞公开回程', queryText];
    for (let floorId = 0; floorId < texts.length; floorId++) f.context.chat![floorId].mes = texts[floorId];
    f.context.chat![5].is_user = true;
    await f.controller.ready;
    await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, keepRecentFloors: 3 },
      budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 },
      retrieval: { ...s.retrieval, queryRewriteEnabled: true, decisionEnabled: true } }));
    for (let floorId = 0; floorId < 5; floorId++) await f.controller.extractFloor(floorId);
    const deltas = await f.storage.getDeltas(f.host.chatId!);
    for (const delta of deltas) {
      delta.upsertEntities = []; delta.upsertEvents = []; delta.upsertEdges = []; delta.evidenceSpans = [];
      delta.resolveLoopIds = []; delta.invalidateEdgeIds = []; delete delta.nextTurnHooks;
    }
    const node = (id: string, name: string, kind: 'character' | 'item' = 'character', lastFloor = 0) =>
      ({ id, name, kind, firstFloor: 0, lastFloor, aliases: [], summary: id === 'old' ? '仅第零楼存在的无关摘要' : '' });
    deltas[0].upsertEntities = [node('viewer', '林辞'), node('keeper', '守门人'), node('box', '木匣', 'item'), node('old', '旧盟友')];
    for (const delta of deltas) delta.upsertEvents = [{
      id: `event-${delta.floorId}`, floorId: delta.floorId, swipeId: 0, actorIds: [delta.floorId === 1 || delta.floorId === 3 ? 'keeper' : 'viewer'],
      targetIds: delta.floorId === 0 ? ['old'] : delta.floorId === 2 ? ['box'] : [],
      modality: 'FACT', atom: delta.floorId === 1 ? '暗号松柏' : texts[delta.floorId], salience: 1, verbatimQuotes: [],
    }];
    deltas[1].timeMark = { anchor: '秘密井底' };
    deltas[2].timeMark = { jump: '暗号松柏' };
    deltas[3].upsertEntities = [node('box', '乌木黑匣', 'item', 3)];
    if (recent === 'mixed') deltas[4].upsertEvents.push({ ...deltas[4].upsertEvents[0], id: 'mixed-hidden', actorIds: ['keeper'], atom: '隐藏旁支' });
    if (recent === 'unwitnessed') deltas[4].upsertEvents = [];
    if (recent === 'copied') {
      f.context.chat![4].mes += '，旁注暗号松柏';
      deltas[4].proseHash = hashText(f.context.chat![4].mes);
    }
    for (const delta of deltas) await f.storage.saveDelta(delta);
    const complete = vi.spyOn(LlmClient.prototype, 'complete').mockImplementation(async (_preset, messages) => {
      const input = JSON.parse(messages[1].content);
      return input.candidates ? '{"selectedEventIds":["event-2"]}' : '{"queries":["踏青"],"entityIds":["viewer","box"],"loopIds":[]}';
    });
    return { ...f, complete };
  }

  it.each(['From Alice and Bob’s perspective recall 踏青', 'From Alice’s and Bob’s perspective recall 踏青',
    'From Alice and Bob’s perspectives recall 踏青', 'From both Alice’s and Bob’s perspectives recall 踏青'])('enforces shared knowledge before Rewrite, Rerank, Decision and Wire: %s', async query => {
    const f = await restrictedFixture(query);
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      deltas[0].upsertEntities.find(entity => entity.id === 'viewer')!.name = 'Alice';
      deltas[0].upsertEntities.push({ id: 'bob', name: 'Bob', kind: 'character', firstFloor: 0, lastFloor: 0, aliases: [], summary: '' });
      deltas[0].upsertEvents[0].atom = 'Alice私人旧事';
      deltas[2].upsertEdges.push({ id: 'bob-knows', kind: 'KNOWS', fromId: 'bob', toId: 'event-2', label: '共同知情',
        sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2, weight: 1 });
      for (const d of [deltas[0], deltas[2]]) await f.storage.saveDelta(d);
      const preset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, rerankPresets: [preset], activeRerankPresetId: preset.id }));
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      const snapshot = await f.controller.runRecallPreview();
      expect(snapshot!.wireText).toContain('POV: "viewer,bob" (restricted)');
      expect(snapshot!.activatedEventIds).toContain('event-2');
      expect(f.complete).toHaveBeenCalledTimes(2);
      expect(rerank).toHaveBeenCalledOnce();
      for (const payload of [f.complete.mock.calls, rerank.mock.calls, snapshot!.wireText]) {
        expect(JSON.stringify(payload)).not.toContain('Alice私人旧事');
        expect(JSON.stringify(payload)).not.toContain('暗号松柏');
      }
    } finally { await f.finish(); }
  });

  it('retains hidden aliases from the active Swipe after forced re-extraction fails', async () => {
    const f = await restrictedFixture('从林辞的视角回忆踏青');
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      deltas[0].upsertEntities.push({ id: 'hidden-item', name: '密印', kind: 'item', firstFloor: 0, lastFloor: 0,
        aliases: ['Nightingale'], summary: '' });
      deltas[1].upsertEdges.push({ id: 'hide-item', kind: 'CONCEALS', fromId: 'keeper', toId: 'hidden-item', label: '隐瞒',
        sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 });
      deltas[2].upsertEvents[0].atom = '公开笔记提到NIGHTINGALE';
      for (const d of deltas) await f.storage.saveDelta(d);
      await f.controller['refresh']();
      await f.controller.applyManualOverride({ type: 'patch_entity', entityId: 'hidden-item', patch: { aliases: [] } });
      expect(f.controller.getState().projectedGraph!.entities.get('hidden-item')!.aliases).toEqual([]);
      const error = new Error('forced extraction failed');
      vi.mocked(f.extractor.extract).mockRejectedValueOnce(error);
      await expect(f.controller.reextractFloor(0)).rejects.toThrow(error);
      const failed = (await f.storage.getDeltas(f.host.chatId!)).find(delta => delta.floorId === 0)!;
      expect(failed.status).toBe('error');
      expect(failed.upsertEntities.find(entity => entity.id === 'hidden-item')!.aliases).toEqual(['Nightingale']);
      const preset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, rerankPresets: [preset], activeRerankPresetId: preset.id }));
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      const snapshot = await f.controller.runRecallPreview();
      expect(snapshot!.activatedEventIds).not.toContain('event-2');
      for (const payload of [f.complete.mock.calls, rerank.mock.calls, snapshot!.wireText]) {
        expect(JSON.stringify(payload).toLowerCase()).not.toContain('nightingale');
      }
    } finally { await f.finish(); }
  });

  it.each(['从林辞的视角截至第2楼回忆踏青', '第2楼到第2楼回忆踏青'])('crops the first rewrite and Decision recentTexts to the floor bounds: %s', async queryText => {
    const f = await restrictedFixture(queryText);
    try {
      await f.controller.runRecallPreview();
      expect(f.complete).toHaveBeenCalledTimes(2);
      const [rewrite, decision] = f.complete.mock.calls.map(([, messages]) => JSON.parse(messages[1].content));
      expect(rewrite.recentTexts).toEqual([queryText]);
      expect(decision.recentTexts).toEqual([queryText]);
      for (const payload of [rewrite, decision]) expect(JSON.stringify(payload)).not.toContain('守门人密谋改装木匣');
      if (queryText.startsWith('第2楼')) {
        expect(rewrite.entityRegistry.map((entity: { id: string }) => entity.id).sort()).toEqual(['box', 'viewer']);
        expect(JSON.stringify(rewrite.entityRegistry)).not.toContain('仅第零楼存在的无关摘要');
      }
    } finally { await f.finish(); }
  });

  it('removes cross-boundary mixed spans from the floor-2 Rewrite registry, Rerank, Decision and Wire', async () => {
    const f = await restrictedFixture('第2楼到第2楼回忆踏青');
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      deltas[0].upsertEntities.push({ id: 'old-only', name: '旧口令登记人', kind: 'character', aliases: [], summary: '', firstFloor: 0, lastFloor: 0 });
      deltas[2].evidenceSpans = [{ id: 'cross-boundary', floorId: 2, swipeId: 0, role: 'assistant', speaker: '',
        text: '踏青时记下第1楼旧口令松柏', entityIds: ['old-only'], eventIds: ['event-1', 'event-2'] }];
      await f.storage.saveDelta(deltas[0]); await f.storage.saveDelta(deltas[2]);
      const preset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, rerankPresets: [preset], activeRerankPresetId: preset.id }));
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      const snapshot = await f.controller.runRecallPreview();
      expect(f.complete).toHaveBeenCalledTimes(2);
      const rewrite = JSON.parse(f.complete.mock.calls[0][1][1].content);
      expect(rewrite.entityRegistry.map((entity: { id: string }) => entity.id)).not.toContain('old-only');
      expect(rerank).toHaveBeenCalledOnce();
      for (const payload of [f.complete.mock.calls, rerank.mock.calls, snapshot!.wireText]) expect(JSON.stringify(payload)).not.toContain('第1楼旧口令');
      expect(snapshot!.activatedEventIds).toContain('event-2');
      expect(snapshot!.excludedItems).toContainEqual({ id: 'cross-boundary', nodeType: 'span', reason: 'before fromFloor 2' });
    } finally { await f.finish(); }
  });

  it.each(['safe', 'mixed', 'unwitnessed', 'copied'] as const)('checks whole recent floor prose and every event before rewrite and Decision (%s)', async recent => {
    const queryText = '从林辞的视角回忆踏青';
    const f = await restrictedFixture(queryText, recent);
    try {
      const snap = await f.controller.runRecallPreview();
      expect(f.complete).toHaveBeenCalledTimes(2);
      const [rewrite, decision] = f.complete.mock.calls.map(([, messages]) => JSON.parse(messages[1].content));
      for (const payload of [rewrite, decision]) {
        expect(payload.recentTexts).toEqual(recent === 'safe' ? ['林辞公开回程', queryText] : [queryText]);
        expect(JSON.stringify(payload)).not.toContain('乌木黑匣');
        expect(JSON.stringify(payload)).not.toContain('暗号松柏');
        expect(JSON.stringify(payload)).not.toContain('秘密井底');
        expect(payload.recentTexts).not.toContain('守门人密谋改装木匣');
      }
      expect(rewrite.entityRegistry.find((entity: { id: string }) => entity.id === 'box').name).toBe('木匣');
      expect(decision.activeEntityNames).toContain('木匣');
      expect(decision.candidates.events.find((event: { id: string }) => event.id === 'event-2').storyTime).toBe('P2·D1');
      expect(snap!.wireText).not.toContain('暗号松柏');
    } finally { await f.finish(); }
  });

  it.each(['两人', '两个人'].flatMap(modifier => ['视角', '角度', '立场'].map(suffix => ({ modifier, suffix }))))('restricts both actors for coordinated $modifier的$suffix requests', async ({ modifier, suffix }) => {
    const queryText = `从林辞${modifier === '两人' ? '以及' : '和'}沈墨${modifier}的${suffix}回忆踏青`, f = await restrictedFixture(queryText);
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      deltas[0].upsertEntities.push({ id: 'shen', name: '沈墨', kind: 'character', firstFloor: 0, lastFloor: 0, aliases: [], summary: '' });
      deltas[0].upsertEdges.push({ id: 'shared', kind: 'KNOWS', fromId: 'shen', toId: 'event-2', label: '共同知情',
        sourceFloor: 0, sourceSwipeId: 0, validFromFloor: 0, weight: 1 });
      await f.storage.saveDelta(deltas[0]);
      const snapshot = await f.controller.runRecallPreview();
      expect(snapshot!.wireText).toContain('POV: "viewer,shen" (restricted)');
      expect(snapshot!.wireText).toContain('林辞踏青');
      expect(snapshot!.wireText).not.toContain('暗号松柏');
      const payloads = f.complete.mock.calls.map(([, messages]) => JSON.parse(messages[1].content));
      expect(payloads).toHaveLength(2);
      for (const payload of payloads) expect(JSON.stringify(payload)).not.toContain('暗号松柏');
    } finally { await f.finish(); }
  });

  it.each(['紫砂令', '南枝', 'nightingale', 'ＮＩＧＨＴＩＮＧＡＬＥ', 'WEIẞ'])('removes public event and recent prose copies of hidden entity text %s before all recall outputs', async secret => {
    const queryText = '从林辞的视角回忆踏青', f = await restrictedFixture(queryText);
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      deltas[0].upsertEntities.push({ id: 'hidden-item', name: '紫砂令', aliases: ['南枝', 'Nightingale', 'Weiß'], kind: 'item', summary: '', firstFloor: 0, lastFloor: 0 });
      deltas[1].upsertEdges.push({ id: 'hide-item', kind: 'CONCEALS', fromId: 'keeper', toId: 'hidden-item', label: '隐瞒',
        sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 });
      deltas[2].upsertEvents[0].atom = `公开笔记提到${secret}`;
      f.context.chat![4].mes += `，楼层旁注${secret}`;
      deltas[4].proseHash = hashText(f.context.chat![4].mes);
      for (const delta of deltas) await f.storage.saveDelta(delta);
      const rerankPreset = { ...createDefaultRerankPreset(), topN: 20, scoreThreshold: 0 };
      await f.controller.updateSettings(s => ({ ...s, rerankPresets: [rerankPreset], activeRerankPresetId: rerankPreset.id }));
      const rerank = vi.spyOn(f.controller['rerank'], 'rerank').mockImplementation(async (_preset, _query, documents) =>
        documents.map((_, index) => ({ index, relevanceScore: 1 })));
      const snapshot = await f.controller.runRecallPreview();
      expect(f.complete).toHaveBeenCalledTimes(2);
      for (const [, messages] of f.complete.mock.calls) {
        const payload = JSON.parse(messages[1].content);
        expect(payload.recentTexts).toEqual([queryText]);
        expect(JSON.stringify(payload)).not.toContain(secret);
      }
      expect(rerank).toHaveBeenCalledOnce();
      expect(JSON.stringify(rerank.mock.calls)).not.toContain(secret);
      expect(snapshot!.wireText).not.toContain(secret);
      expect(snapshot!.activatedEventIds).not.toContain('event-2');
    } finally { await f.finish(); }
  });

  it('rejects an uppercase hidden alias used only as a span speaker', async () => {
    const f = await restrictedFixture('从林辞的视角回忆踏青');
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      deltas[0].upsertEntities.push({ id: 'hidden-item', name: '密印', aliases: ['Nightingale'], kind: 'item', summary: '', firstFloor: 0, lastFloor: 0 });
      deltas[1].upsertEdges.push({ id: 'hide-item', kind: 'CONCEALS', fromId: 'keeper', toId: 'hidden-item', label: '隐瞒',
        sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 });
      deltas[2].evidenceSpans = [{ id: 'hidden-speaker', floorId: 2, swipeId: 0, role: 'assistant', speaker: 'NIGHTINGALE',
        text: '踏青公开记录', eventIds: ['event-2'], entityIds: [] }];
      for (const delta of [deltas[0], deltas[1], deltas[2]]) await f.storage.saveDelta(delta);
      const snapshot = await f.controller.runRecallPreview();
      expect(f.complete).toHaveBeenCalledTimes(2);
      expect(snapshot!.activatedEventIds).toContain('event-2');
      expect(snapshot!.activatedSpanIds).not.toContain('hidden-speaker');
      expect(JSON.stringify(f.complete.mock.calls)).not.toContain('NIGHTINGALE');
      expect(snapshot!.wireText).not.toContain('NIGHTINGALE');
    } finally { await f.finish(); }
  });

  it('ignores a hidden alias from inactive swipe 1 while recalling public facts from active swipe 0', async () => {
    const f = await restrictedFixture('从林辞的视角回忆踏青');
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      const hiddenItem = { id: 'hidden-item', name: '密印', aliases: [] as string[], kind: 'item' as const, summary: '', firstFloor: 0, lastFloor: 0 };
      deltas[0].upsertEntities.push(hiddenItem);
      deltas[1].upsertEdges.push({ id: 'hide-item', kind: 'CONCEALS', fromId: 'keeper', toId: 'hidden-item', label: '隐瞒',
        sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 });
      await f.storage.saveDelta(deltas[0]); await f.storage.saveDelta(deltas[1]);
      await f.storage.saveDelta({ ...deltas[1], key: `${f.host.chatId}::1::1`, swipeId: 1, extractedAt: deltas[1].extractedAt + 1,
        upsertEntities: [{ ...hiddenItem, aliases: ['林辞'] }], upsertEvents: [], upsertEdges: [], evidenceSpans: [] });
      const snapshot = await f.controller.runRecallPreview();
      expect(f.complete).toHaveBeenCalledTimes(2);
      const decision = JSON.parse(f.complete.mock.calls[1][1][1].content);
      expect(decision.candidates.events.map((event: { id: string }) => event.id)).toContain('event-2');
      expect(decision.recentTexts).toContain('林辞公开回程');
      expect(snapshot!.activatedEventIds).toContain('event-2');
      expect(snapshot!.wireText).toContain('林辞踏青');
    } finally { await f.finish(); }
  });

  it('excludes original mixed recent prose after a hidden event is manually deleted', async () => {
    const queryText = '从林辞的视角回忆踏青', f = await restrictedFixture(queryText, 'mixed');
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      f.context.chat![4].mes += '，第二辆马车北上';
      deltas[4].proseHash = hashText(f.context.chat![4].mes);
      deltas[4].upsertEvents.find(event => event.id === 'mixed-hidden')!.atom = '第二辆马车北上';
      await f.storage.saveDelta(deltas[4]);
      await f.controller.applyManualOverride({ type: 'delete_event', eventId: 'mixed-hidden' });
      const snapshot = await f.controller.runRecallPreview();
      expect(f.controller.getState().projectedGraph!.events.has('event-4')).toBe(true);
      expect(f.controller.getState().projectedGraph!.events.has('mixed-hidden')).toBe(false);
      expect(f.complete).toHaveBeenCalledTimes(2);
      for (const [, messages] of f.complete.mock.calls) {
        const payload = JSON.parse(messages[1].content);
        expect(payload.recentTexts).toEqual([queryText]);
        expect(JSON.stringify(payload)).not.toContain('第二辆马车北上');
      }
      expect(snapshot!.wireText).not.toContain('第二辆马车北上');
    } finally { await f.finish(); }
  });

  it('chooses the query only from sent floors on a Swipe without user messages', async () => {
    const f = setup(5);
    try {
      f.context.chat![3].mes = '回忆铜钥匙来历';
      f.context.chat![4].mes = '被排除的末楼旧回复';
      await f.controller.ready;
      await f.controller.extractFloor(1);
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: true, decisionEnabled: true },
        budget: { ...s.budget, bridgeMaxFloors: 0 } }));
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockImplementation(async (_preset, messages) =>
        JSON.parse(messages[1].content).candidates ? '{"selectedEventIds":[]}' : '{"queries":["铜钥匙"],"entityIds":[],"loopIds":[]}');
      await f.controller.generateInterceptor(f.host.chat.slice(0, -1).map((message, index) => ({ ...message, index })), 'swipe');
      const snapshot = f.controller.getState().lastRecall!;
      expect(snapshot.truncationPlan.sentFloorIds).toEqual([3]);
      expect(snapshot.truncationPlan.truncatedFloorIds).toEqual([0, 1, 2]);
      expect(snapshot.queryText).toBe('回忆铜钥匙来历');
      expect(complete).toHaveBeenCalledTimes(2);
      for (const [, messages] of complete.mock.calls) {
        const payload = JSON.parse(messages[1].content);
        expect(payload.recentTexts).toEqual(['回忆铜钥匙来历']);
        expect(JSON.stringify(payload)).not.toContain('被排除的末楼旧回复');
      }
    } finally { await f.finish(); }
  });

  it.each(['deleted', 'secret', 'empty'] as const)('sanitizes an assistant query floor on a no-user Swipe (%s)', async scenario => {
    const f = setup(5);
    try {
      f.context.chat![1].mes = '林辞公开散步';
      f.context.chat![3].mes = scenario === 'empty' ? '' : '从林辞的视角第1楼到第3楼回忆散步。林辞公开回程，第二辆马车北上';
      f.context.chat![4].mes = '末楼旧回复不应外发';
      await f.controller.ready;
      vi.mocked(f.extractor.extract).mockImplementation(async input => createFloorDelta(input, JSON.stringify({
        entities: [{ id: 'viewer', name: '林辞', kind: 'character', aliases: [], summary: '' }],
        events: [
          { id: 'public', modality: 'FACT', atom: input.floorId === 1 ? '林辞公开散步' : '林辞公开回程',
            actorIds: ['viewer'], targetIds: [], verbatimQuotes: [], salience: 1 },
          ...(input.floorId === 3 ? [{ id: 'unbound', modality: 'FACT', atom: '另队沿北线离城',
            actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 }] : []),
        ], edges: [],
      })));
      await f.controller.extractFloor(1);
      if (scenario !== 'empty') await f.controller.extractFloor(3);
      if (scenario === 'deleted') {
        const deleted = [...f.controller.getState().projectedGraph!.events.values()].find(event => event.atom === '另队沿北线离城')!;
        await f.controller.applyManualOverride({ type: 'delete_event', eventId: deleted.id });
      }
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: true, decisionEnabled: true },
        budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockImplementation(async (_preset, messages) =>
        JSON.parse(messages[1].content).candidates ? '{"selectedEventIds":[]}' : '{"queries":["散步"],"entityIds":[],"loopIds":[]}');
      await f.controller.generateInterceptor(f.host.chat.slice(0, -1).map((message, index) => ({ ...message, index })), 'swipe');
      expect(complete).toHaveBeenCalledTimes(2);
      const [rewrite, decision] = complete.mock.calls.map(([, messages]) => JSON.parse(messages[1].content));
      expect(rewrite.recentTexts).toEqual([]);
      expect(decision.recentTexts).toEqual([]);
      expect(decision.queryText).toBe('');
      expect(JSON.stringify(complete.mock.calls)).not.toContain('第二辆马车北上');
      const snapshot = f.controller.getState().lastRecall!;
      expect(snapshot.queryText).toBe('');
      expect(snapshot.truncationPlan.sentFloorIds).toEqual([3]);
      if (scenario !== 'empty') {
        expect(snapshot.wireText).toContain('(restricted)');
        expect(snapshot.intent!.timeConstraint).toEqual({ fromFloor: 1, toFloor: 3, historical: true });
      }
    } finally { await f.finish(); }
  });

  it('excludes a kept opening below fromFloor while retaining event, edge and span entity references inside the range', async () => {
    const queryText = '第2楼到第2楼回忆踏青', f = await restrictedFixture(queryText);
    try {
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, alwaysKeepFloor0: true, keepRecentFloors: 2 } }));
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      deltas[0].upsertEntities.push(...['edge-left', 'edge-right', 'span-only'].map(id => ({
        id, name: id, kind: 'item' as const, firstFloor: 0, lastFloor: 0, summary: '', aliases: [],
      })));
      deltas[2].upsertEdges = [{ id: 'inside-edge', fromId: 'edge-left', toId: 'edge-right', kind: 'STATE', label: '同箱保存',
        sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2, weight: 1 }];
      deltas[2].evidenceSpans = [{ id: 'inside-span', floorId: 2, swipeId: 0, role: 'assistant', speaker: '', text: '踏青拾物',
        eventIds: ['event-2'], entityIds: ['span-only'] }];
      await f.storage.saveDelta(deltas[0]); await f.storage.saveDelta(deltas[2]);
      const snap = await f.controller.runRecallPreview();
      expect(snap!.truncationPlan.sentFloorIds).toEqual([0, 4, 5]);
      const [rewrite, decision] = f.complete.mock.calls.map(([, messages]) => JSON.parse(messages[1].content));
      for (const payload of [rewrite, decision]) expect(payload.recentTexts).toEqual([queryText]);
      expect(rewrite.entityRegistry.map((entity: { id: string }) => entity.id).sort()).toEqual(['box', 'edge-left', 'edge-right', 'span-only', 'viewer']);
    } finally { await f.finish(); }
  });

  async function chapterGenerationFixture(mode: 'interceptor' | 'regex') {
    const f = setup(3);
    f.context.chat![2].mes = '帮我总结钥匙章节'; f.context.chat![2].is_user = true;
    await f.controller.ready; await f.controller.extractFloor(0);
    await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode },
      retrieval: { ...s.retrieval, queryRewriteEnabled: false, decisionEnabled: false },
      budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
    const graph = f.controller.getState().projectedGraph!, deltas = await f.storage.getDeltas(f.host.chatId!);
    const chapter = createChapterSummary(f.host.chatId!, 0, 0, graph.activeFloorSwipes, deltas, graph,
      JSON.stringify({ title: '钥匙章节', summary: '删后不可发送的章节正文：林保管铜钥匙', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
    expect(chapter.id).toBe('CH_0_0');
    await f.storage.saveChapter(chapter); await f.controller['refresh']();
    const copy = f.host.chat.map((message, index) => ({ ...message, index,
      mes: mode === 'regex' && index < 2 ? '' : message.mes }));
    return { ...f, chapter, copy };
  }

  it('stops generation before Decision and persistence when the latest deletion refresh fails to read chapters', async () => {
    const f = await chapterGenerationFixture('interceptor'), entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: true, decisionEnabled: true } }));
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockImplementation(async () => {
        entered.resolve(); await release.promise; return '{"queries":["钥匙章节"],"entityIds":[],"loopIds":[]}';
      });
      const saved = vi.spyOn(f.storage, 'saveRecall'), memory = vi.spyOn(f.host, 'setMemoryPrompt');
      const pending = f.controller.generateInterceptor(f.copy).then(() => undefined, error => error);
      await entered.promise;
      await f.storage.deleteChapter(f.host.chatId!, f.chapter.id);
      const error = new Error('latest getChapters failed');
      vi.spyOn(f.storage, 'getChapters').mockRejectedValue(error);
      await expect(f.controller['refresh']()).rejects.toBe(error);
      expect(f.controller['latestRefresh']).toBeUndefined();
      expect(f.controller['refreshRevision']).not.toBe(f.controller['publishedRefreshRevision']);
      release.resolve();
      expect(await pending).toBe(error);
      expect(complete).toHaveBeenCalledOnce();
      expect(saved).not.toHaveBeenCalled();
      expect(await f.storage.getLatestRecall(f.host.chatId!)).toBeNull();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
    } finally { release.resolve(); await f.finish(); }
  });

  it.each(['sync', 'microtask'] as const)('waits for MESSAGE_SENT refresh from a %s lastRecall subscriber and rolls back the stale chapter snapshot before injection', async timing => {
    const f = await chapterGenerationFixture('regex'), entered = deferred<void>(), release = deferred<void>();
    let off: (() => void) | undefined, deleting: Promise<void> | undefined, pending: Promise<void> | undefined;
    try {
      vi.spyOn(f.host, 'countTokens').mockResolvedValue(1);
      const saved = vi.spyOn(f.storage, 'saveRecall'), rollback = vi.spyOn(f.storage, 'rollbackRecall'), memory = vi.spyOn(f.host, 'setMemoryPrompt');
      let publishedId: string | undefined, settled = false;
      off = f.controller.subscribe(state => {
        if (publishedId || !state.lastRecall?.activatedChapterIds?.includes(f.chapter.id)) return;
        publishedId = state.lastRecall.id;
        deleting = f.storage.deleteChapter(f.host.chatId!, f.chapter.id);
        const getChapters = f.storage.getChapters.bind(f.storage);
        vi.spyOn(f.storage, 'getChapters').mockImplementationOnce(async (...args) => {
          await deleting;
          const chapters = await getChapters(...args);
          entered.resolve(); await release.promise; return chapters;
        });
        if (timing === 'microtask') queueMicrotask(() => f.events.get('MESSAGE_SENT')!(2));
        else f.events.get('MESSAGE_SENT')!(2);
      });
      pending = f.controller.generateInterceptor(f.copy).finally(() => { settled = true; });
      await entered.promise;
      expect(publishedId).toBeDefined();
      expect(f.controller['refreshRevision']).not.toBe(f.controller['publishedRefreshRevision']);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(saved).toHaveBeenCalledOnce();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
      release.resolve(); await pending;
      expect(rollback).toHaveBeenCalledWith(publishedId, []);
      const persisted = await f.storage.getLatestRecall(f.host.chatId!);
      expect(persisted!.id).not.toBe(publishedId);
      expect(persisted!.activatedChapterIds).not.toContain(f.chapter.id);
      expect(f.controller.getState().lastRecall!.activatedChapterIds).not.toContain(f.chapter.id);
      expect(memory.mock.calls.filter(([wire]) => wire).every(([wire]) => !wire.includes(f.chapter.id))).toBe(true);
    } finally { off?.(); release.resolve(); await deleting; await pending; await f.finish(); }
  });

  it('rolls back a published preview snapshot when its lastRecall subscriber synchronously starts a chapter deletion refresh', async () => {
    const f = await chapterGenerationFixture('interceptor'), entered = deferred<void>(), release = deferred<void>();
    let off: (() => void) | undefined, deleting: Promise<void> | undefined, pending: Promise<Awaited<ReturnType<typeof f.controller.runRecallPreview>>> | undefined;
    try {
      vi.spyOn(f.host, 'countTokens').mockResolvedValue(1);
      const rollback = vi.spyOn(f.storage, 'rollbackRecall');
      let publishedId: string | undefined, settled = false;
      off = f.controller.subscribe(state => {
        if (publishedId || !state.lastRecall?.activatedChapterIds?.includes(f.chapter.id)) return;
        publishedId = state.lastRecall.id;
        deleting = f.storage.deleteChapter(f.host.chatId!, f.chapter.id);
        const getChapters = f.storage.getChapters.bind(f.storage);
        vi.spyOn(f.storage, 'getChapters').mockImplementationOnce(async (...args) => {
          await deleting; const chapters = await getChapters(...args);
          entered.resolve(); await release.promise; return chapters;
        });
        f.events.get('MESSAGE_SENT')!(2);
      });
      pending = f.controller.runRecallPreview('帮我总结钥匙章节').finally(() => { settled = true; });
      await entered.promise;
      expect(publishedId).toBeDefined();
      expect(f.controller['refreshRevision']).not.toBe(f.controller['publishedRefreshRevision']);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      release.resolve();
      const frozen = (await pending)!;
      expect(frozen.id).toBe(publishedId);
      expect(frozen.activatedChapterIds).toContain(f.chapter.id);
      expect(frozen.wireText).toContain('删后不可发送的章节正文');
      expect(rollback).toHaveBeenCalledWith(publishedId, []);
      expect(await f.storage.getLatestRecall(f.host.chatId!)).toBeNull();
      expect(f.controller.getState().lastRecall).toBeNull();
    } finally { off?.(); release.resolve(); await deleting; await pending; await f.finish(); }
  });

  it.each(['countTokens', 'saveRecall'] as const)('returns a frozen preview without publishing or retaining it when deletion refresh is pending during %s', async stage => {
    const f = await chapterGenerationFixture('interceptor');
    const entered = deferred<void>(), release = deferred<void>(), refreshEntered = deferred<void>(), releaseRefresh = deferred<void>();
    let refreshing: Promise<void> | undefined;
    try {
      const state = f.controller.getState();
      const baseline = recall(state.projectedGraph!, { queryText: '铜钥匙', recentTexts: [], truncationPlan: state.truncationPlan!, budget: state.settings.budget });
      await f.storage.saveRecall(baseline); f.controller['setState']({ lastRecall: baseline });
      const save = f.storage.saveRecall.bind(f.storage);
      const saved = vi.spyOn(f.storage, 'saveRecall'), rollback = vi.spyOn(f.storage, 'rollbackRecall');
      const count = vi.spyOn(f.host, 'countTokens').mockResolvedValue(1);
      if (stage === 'countTokens') count.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return 1; });
      else saved.mockImplementationOnce(async (...args) => {
        const evicted = await save(...args);
        entered.resolve(); await release.promise; return evicted;
      });
      let settled = false;
      const pending = f.controller.runRecallPreview('帮我总结钥匙章节').finally(() => { settled = true; });
      await entered.promise;
      expect(count.mock.calls[0][0]).toContain(f.chapter.id);
      await f.storage.deleteChapter(f.host.chatId!, f.chapter.id);
      const getChapters = f.storage.getChapters.bind(f.storage);
      vi.spyOn(f.storage, 'getChapters').mockImplementationOnce(async (...args) => {
        const chapters = await getChapters(...args);
        refreshEntered.resolve(); await releaseRefresh.promise; return chapters;
      });
      refreshing = f.controller['refresh']();
      await refreshEntered.promise; release.resolve();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(saved).toHaveBeenCalledTimes(stage === 'countTokens' ? 0 : 1);
      expect(f.controller.getState().lastRecall).toBe(baseline);
      releaseRefresh.resolve(); await refreshing;
      const frozen = await pending;
      expect(frozen!.activatedChapterIds).toContain(f.chapter.id);
      expect(frozen!.wireText).toContain(f.chapter.id);
      expect(f.controller.getState().lastRecall).toBe(baseline);
      expect(await f.storage.getLatestRecall(f.host.chatId!)).toEqual(baseline);
      expect(saved).toHaveBeenCalledTimes(stage === 'countTokens' ? 0 : 1);
      if (stage === 'saveRecall') expect(rollback).toHaveBeenCalledWith(frozen!.id, []);
      else expect(rollback).not.toHaveBeenCalled();
    } finally { release.resolve(); releaseRefresh.resolve(); await refreshing; await f.finish(); }
  });

  it('cancels a preview waiting for an unpublished refresh without waiting for chapter reads to finish', async () => {
    const f = await chapterGenerationFixture('interceptor'), entered = deferred<void>(), release = deferred<void>(), refreshEntered = deferred<void>(), releaseRefresh = deferred<void>();
    let refreshing: Promise<void> | undefined;
    try {
      vi.spyOn(f.host, 'countTokens').mockImplementationOnce(async () => { entered.resolve(); await release.promise; return 1; });
      const saved = vi.spyOn(f.storage, 'saveRecall');
      const pending = f.controller.runRecallPreview('帮我总结钥匙章节');
      await entered.promise;
      await f.storage.deleteChapter(f.host.chatId!, f.chapter.id);
      const getChapters = f.storage.getChapters.bind(f.storage);
      vi.spyOn(f.storage, 'getChapters').mockImplementationOnce(async (...args) => {
        const chapters = await getChapters(...args);
        refreshEntered.resolve(); await releaseRefresh.promise; return chapters;
      });
      refreshing = f.controller['refresh'](); await refreshEntered.promise; release.resolve();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      f.controller['cancelRecallLane']('preview');
      await expect(pending).resolves.toBeNull();
      expect(saved).not.toHaveBeenCalled();
      expect(f.controller['refreshRevision']).not.toBe(f.controller['publishedRefreshRevision']);
    } finally { release.resolve(); releaseRefresh.resolve(); await refreshing; await f.finish(); }
  });

  it('clears lastRecall when a deleted chapter remains only in seedScores', async () => {
    const f = await chapterGenerationFixture('interceptor');
    try {
      const snapshot = (await f.controller.runRecallPreview('钥匙章节'))!;
      expect(snapshot.seedScores.some(score => score.nodeType === 'chapter' && score.nodeId === f.chapter.id)).toBe(true);
      f.controller['setState']({ lastRecall: { ...snapshot, activatedChapterIds: [], wireText: '' } });
      await f.storage.deleteChapter(f.host.chatId!, f.chapter.id); await f.controller['refresh']();
      expect(f.controller.getState().lastRecall).toBeNull();
    } finally { await f.finish(); }
  });

  it('restores every Regex-cleared floor from the current chat copy when cancelled during the first refresh after an append', async () => {
    const f = setup(3), entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready;
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex', keepRecentFloors: 1 } }));
      expect(f.controller.getState().truncationPlan!.truncatedFloorIds).toEqual([0, 1]);
      f.context.chat!.push({ mes: '新追加的第3楼' });
      f.events.get('GENERATION_AFTER_COMMANDS')!('normal');
      const original = structuredClone(f.host.chat);
      const copy = f.host.chat.map((message, index) => ({ ...message, index, mes: index < 3 ? '' : message.mes }));
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async (...args) => {
        entered.resolve(); await release.promise; return getDeltas(...args);
      });
      const saved = vi.spyOn(f.storage, 'saveRecall'), memory = vi.spyOn(f.host, 'setMemoryPrompt');
      const pending = f.controller.generateInterceptor(copy);
      await entered.promise;
      expect(copy.slice(0, 3).map(message => message.mes)).toEqual(['', '', '']);
      expect(f.controller.getState().truncationPlan!.truncatedFloorIds).toEqual([0, 1]);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, keepRecentFloors: 4 } }));
      release.resolve(); await pending;
      expect(copy.map(message => message.mes)).toEqual(original.map(message => message.mes));
      expect(f.host.chat).toEqual(original);
      expect(saved).not.toHaveBeenCalled();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
    } finally { release.resolve(); await f.finish(); }
  });

  it.each([false, true])('waits for a refresh started at truncation-plan publication before computeRecall sends remote requests (Rewrite: %s)', async rewrite => {
    const f = await chapterGenerationFixture('interceptor'), entered = deferred<void>(), release = deferred<void>();
    let refreshing: Promise<void> | undefined, off: (() => void) | undefined;
    try {
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, queryRewriteEnabled: rewrite, decisionEnabled: true } }));
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockImplementation(async (_preset, messages) =>
        JSON.parse(messages[1].content).candidates ? '{"selectedEventIds":[]}' : '{"queries":["钥匙章节"],"entityIds":[],"loopIds":[]}');
      let previous = f.controller.getState(), started = false;
      off = f.controller.subscribe(state => {
        const planPublished = state.projectedGraph === previous.projectedGraph && state.truncationPlan !== previous.truncationPlan;
        previous = state;
        if (!planPublished || started) return;
        started = true;
        const deleting = f.storage.deleteChapter(f.host.chatId!, f.chapter.id);
        const getChapters = f.storage.getChapters.bind(f.storage);
        vi.spyOn(f.storage, 'getChapters').mockImplementationOnce(async (...args) => {
          await deleting;
          const chapters = await getChapters(...args);
          entered.resolve(); await release.promise; return chapters;
        });
        refreshing = f.controller['refresh']();
      });
      const saved = vi.spyOn(f.storage, 'saveRecall');
      const pending = f.controller.generateInterceptor(f.copy);
      await entered.promise;
      expect(f.controller['refreshRevision']).not.toBe(f.controller['publishedRefreshRevision']);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(complete).not.toHaveBeenCalled();
      expect(saved).not.toHaveBeenCalled();
      release.resolve(); await refreshing; await pending;
      const decisions = complete.mock.calls.map(([, messages]) => JSON.parse(messages[1].content)).filter(input => input.candidates);
      expect(decisions).toHaveLength(1);
      expect(decisions[0].candidates.chapters).toEqual([]);
      expect(JSON.stringify(complete.mock.calls)).not.toContain('删后不可发送的章节正文');
      expect(f.controller.getState().lastRecall!.activatedChapterIds).not.toContain(f.chapter.id);
      expect(f.controller['publishedRefreshRevision']).toBe(f.controller['refreshRevision']);
      expect(f.controller['latestRefresh']).toBeUndefined();
    } finally { off?.(); release.resolve(); await refreshing; await f.finish(); }
  });

  it.each(['countTokens', 'saveRecall'] as const)('waits for an unpublished deletion refresh started during %s before publishing or injecting', async stage => {
    const f = await chapterGenerationFixture('regex');
    const entered = deferred<void>(), release = deferred<void>(), refreshEntered = deferred<void>(), releaseRefresh = deferred<void>();
    let refreshing: Promise<void> | undefined;
    try {
      const save = f.storage.saveRecall.bind(f.storage);
      const saved = vi.spyOn(f.storage, 'saveRecall'), rollback = vi.spyOn(f.storage, 'rollbackRecall');
      const count = vi.spyOn(f.host, 'countTokens').mockResolvedValue(1);
      if (stage === 'countTokens') count.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return 1; });
      else saved.mockImplementationOnce(async (...args) => {
        const evicted = await save(...args);
        entered.resolve(); await release.promise; return evicted;
      });
      const memory = vi.spyOn(f.host, 'setMemoryPrompt');
      let settled = false;
      const pending = f.controller.generateInterceptor(f.copy).finally(() => { settled = true; });
      await entered.promise;
      expect(count.mock.calls[0][0]).toContain(f.chapter.id);
      await f.storage.deleteChapter(f.host.chatId!, f.chapter.id);
      const getChapters = f.storage.getChapters.bind(f.storage);
      vi.spyOn(f.storage, 'getChapters').mockImplementationOnce(async (...args) => {
        const chapters = await getChapters(...args);
        refreshEntered.resolve(); await releaseRefresh.promise; return chapters;
      });
      refreshing = f.controller['refresh']();
      await refreshEntered.promise;
      release.resolve();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(saved).toHaveBeenCalledTimes(stage === 'countTokens' ? 0 : 1);
      expect(f.controller.getState().lastRecall).toBeNull();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
      releaseRefresh.resolve(); await refreshing; await pending;
      expect(saved).toHaveBeenCalledTimes(stage === 'countTokens' ? 1 : 2);
      if (stage === 'saveRecall') expect(rollback).toHaveBeenCalledWith(saved.mock.calls[0][0].id, []);
      else expect(rollback).not.toHaveBeenCalled();
      const persisted = await f.storage.getLatestRecall(f.host.chatId!);
      expect(persisted!.activatedChapterIds).not.toContain(f.chapter.id);
      expect(f.controller.getState().lastRecall!.activatedChapterIds).not.toContain(f.chapter.id);
      expect(memory.mock.calls.filter(([wire]) => wire).every(([wire]) => !wire.includes('删后不可发送的章节正文'))).toBe(true);
      expect(f.copy[0].mes).toBe('');
    } finally { release.resolve(); releaseRefresh.resolve(); await refreshing; await f.finish(); }
  });

  it('restores Regex prose when a subscriber deletes the chapter after lastRecall publication and before injection', async () => {
    const f = await chapterGenerationFixture('regex');
    let deleting: Promise<void> | undefined, off: (() => void) | undefined;
    try {
      f.host.chat[0].extra = { display_text: 'Regex临时正文', other: 'keep' };
      f.copy[0].extra = f.host.chat[0].extra;
      const original = structuredClone(f.host.chat);
      vi.spyOn(f.host, 'countTokens').mockResolvedValue(1);
      const memory = vi.spyOn(f.host, 'setMemoryPrompt');
      let published = false;
      off = f.controller.subscribe(state => {
        if (!state.lastRecall?.activatedChapterIds?.includes(f.chapter.id) || published) return;
        published = true;
        deleting = f.controller.deleteChapterSummary(f.chapter.id);
      });
      await f.controller.generateInterceptor(f.copy); await deleting;
      expect(published).toBe(true);
      expect(f.copy.map(message => message.mes)).toEqual(original.map(message => message.mes));
      expect(f.copy[0].extra).toEqual({ other: 'keep' });
      expect(f.host.chat).toEqual(original);
      expect(f.controller.getState().chapters).toEqual([]);
      expect(f.controller.getState().lastRecall).toBeNull();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
    } finally { off?.(); await deleting; await f.finish(); }
  });

  it.each(['regex', 'disabled'] as const)('restores the original Regex truncation plan after keepRecentFloors changes from 1 to 3 (new mode: %s)', async mode => {
    const f = setup(3);
    try {
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex' } }));
      f.host.chat[0].extra = { display_text: 'Regex临时正文', other: 'keep' };
      const original = structuredClone(f.host.chat);
      const copy = f.host.chat.map((message, index) => ({ ...message, index, mes: index < 2 ? '' : message.mes }));
      const memory = vi.spyOn(f.host, 'setMemoryPrompt'), saved = vi.spyOn(f.storage, 'saveRecall');
      vi.spyOn(f.host, 'countTokens').mockImplementationOnce(async () => {
        expect(f.controller.getState().truncationPlan!.truncatedFloorIds).toEqual([0, 1]);
        await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, keepRecentFloors: 3, mode } }));
        expect(f.controller.getState().truncationPlan!.truncatedFloorIds).toEqual([]);
        return 1;
      });
      await f.controller.generateInterceptor(copy);
      expect(copy.map(message => message.mes)).toEqual(original.map(message => message.mes));
      expect(copy[0].extra).toEqual({ other: 'keep' });
      expect(f.host.chat).toEqual(original);
      expect(saved).not.toHaveBeenCalled();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
      expect(f.controller.getState().lastRecall).toBeNull();
    } finally { await f.finish(); }
  });

  it.each(['interceptor', 'regex'] as const)('invalidates a pending %s snapshot when an external chapter deletion is refreshed', async mode => {
    const f = setup(3);
    const entered = deferred<void>(), release = deferred<void>();
    try {
      f.context.chat![2].mes = '帮我总结钥匙章节';
      f.context.chat![2].is_user = true;
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode }, budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const graph = f.controller.getState().projectedGraph!, deltas = await f.storage.getDeltas(f.host.chatId!);
      const chapter = createChapterSummary(f.host.chatId!, 1, 1, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙章节', summary: '待删除章节正文：林保管铜钥匙', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      expect(chapter.id).toBe('CH_1_1');
      await f.storage.saveChapter(chapter);
      const internal = f.controller as unknown as { refresh(): Promise<void>; graphContentVersion: number };
      await internal.refresh();
      const originalVersion = internal.graphContentVersion;
      const count = vi.spyOn(f.host, 'countTokens').mockResolvedValue(1).mockImplementationOnce(async () => {
        entered.resolve(); await release.promise; return 1;
      });
      const saved = vi.spyOn(f.storage, 'saveRecall'), memory = vi.spyOn(f.host, 'setMemoryPrompt');
      const copy = f.host.chat.map((message, index) => ({ ...message, index, mes: mode === 'regex' && index < 2 ? '' : message.mes }));
      const pending = f.controller.generateInterceptor(copy);
      await entered.promise;
      expect(count.mock.calls[0][0]).toContain('待删除章节正文');
      await f.storage.deleteChapter(f.host.chatId!, chapter.id);
      await internal.refresh();
      expect(internal.graphContentVersion).toBeGreaterThan(originalVersion);
      release.resolve(); await pending;
      expect(count).toHaveBeenCalledTimes(2);
      expect(saved).toHaveBeenCalledOnce();
      expect(saved.mock.calls[0][0].activatedChapterIds).not.toContain(chapter.id);
      expect(memory.mock.calls.filter(([wire]) => wire).every(([wire]) => !wire.includes('待删除章节正文'))).toBe(true);
      expect(f.controller.getState().lastRecall!.wireText).not.toContain('待删除章节正文');
    } finally { release.resolve(); await f.finish(); }
  });

  it.each([
    { mode: 'interceptor', pendingRefresh: false, cancel: false },
    { mode: 'regex', pendingRefresh: false, cancel: false },
    { mode: 'interceptor', pendingRefresh: true, cancel: false },
    { mode: 'regex', pendingRefresh: true, cancel: false },
    { mode: 'regex', pendingRefresh: true, cancel: true },
  ] as const)('waits for an already-started refresh before post-Rewrite remote calls ($mode, pending=$pendingRefresh, cancel=$cancel)', async ({ mode, pendingRefresh, cancel }) => {
    const f = setup(3), entered = deferred<void>(), release = deferred<void>(), refreshEntered = deferred<void>(), releaseRefresh = deferred<void>();
    try {
      f.context.chat![2].mes = '帮我总结钥匙章节'; f.context.chat![2].is_user = true;
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode },
        retrieval: { ...s.retrieval, queryRewriteEnabled: true, decisionEnabled: true },
        budget: { ...s.budget, bridgeMaxFloors: 0, totalTokens: 12000 } }));
      const graph = f.controller.getState().projectedGraph!, deltas = await f.storage.getDeltas(f.host.chatId!);
      const chapter = createChapterSummary(f.host.chatId!, 1, 1, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙章节', summary: '删后不可发送的章节正文', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      await f.storage.saveChapter(chapter);
      let enteredOnce = false;
      const complete = vi.spyOn(LlmClient.prototype, 'complete').mockImplementation(async (_preset, messages) => {
        const input = JSON.parse(messages[1].content);
        if (input.candidates) return '{"selectedEventIds":[]}';
        if (!enteredOnce) { enteredOnce = true; entered.resolve(); await release.promise; }
        return '{"queries":["钥匙"],"entityIds":[],"loopIds":[]}';
      });
      const saved = vi.spyOn(f.storage, 'saveRecall');
      const copy = f.host.chat.map((message, index) => ({ ...message, index, mes: mode === 'regex' && index < 2 ? '' : message.mes }));
      const pending = f.controller.generateInterceptor(copy);
      await entered.promise;
      await f.storage.deleteChapter(f.host.chatId!, chapter.id);
      if (pendingRefresh) {
        const getChapters = f.storage.getChapters.bind(f.storage);
        vi.spyOn(f.storage, 'getChapters').mockImplementationOnce(async (...args) => {
          const chapters = await getChapters(...args);
          refreshEntered.resolve(); await releaseRefresh.promise; return chapters;
        });
        const contentVersion = f.controller['graphContentVersion'];
        const refreshing = f.controller['refresh']();
        await refreshEntered.promise;
        expect(f.controller['graphContentVersion']).toBe(contentVersion);
        release.resolve();
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        expect(complete).toHaveBeenCalledOnce();
        if (cancel) {
          f.controller['cancelAllRecalls']();
          await pending;
          expect(saved).not.toHaveBeenCalled();
          expect(copy.map(message => message.mes)).toEqual(f.host.chat.map(message => message.mes));
          expect(f.controller.getState().lastRecall).toBeNull();
        }
        releaseRefresh.resolve(); await refreshing;
        if (cancel) return;
      } else {
        await f.controller['refresh']();
        release.resolve();
      }
      await pending;
      const payloads = complete.mock.calls.map(([, messages]) => JSON.parse(messages[1].content));
      expect(payloads.filter(payload => !payload.candidates)).toHaveLength(2);
      const decisions = payloads.filter(payload => payload.candidates);
      expect(decisions).toHaveLength(1);
      expect(JSON.stringify(decisions[0])).not.toContain('删后不可发送的章节正文');
      expect(decisions[0].candidates.chapters).toEqual([]);
      expect(saved).toHaveBeenCalledOnce();
      expect(f.controller.getState().lastRecall!.wireText).not.toContain('删后不可发送的章节正文');
    } finally { release.resolve(); releaseRefresh.resolve(); await f.finish(); }
  });

  it('changes chapter content keys for every requested chapter field and list addition/deletion', async () => {
    const f = setup();
    try {
      await f.controller.ready;
      const chapter: ChapterSummaryNode = { id: 'CH_1_1', chatId: f.host.chatId!, floorStart: 1, floorEnd: 1, createdAt: 1000,
        status: 'ok', title: '章节', storyTimeSpan: 'D1', summary: '摘要', netStateChanges: ['变化'], keyEntityIds: ['lin'],
        milestoneEventIds: ['ev'], embedding: [1, 0], sourceDeltaHash: '', swipeSignature: '' };
      const internal = f.controller as unknown as { computeDeltaOverrideContentKey(chatId: string, chapters: ChapterSummaryNode[]): string };
      const key = (chapters: ChapterSummaryNode[]) => internal.computeDeltaOverrideContentKey(f.host.chatId!, chapters);
      const original = key([chapter]);
      const patches: Partial<ChapterSummaryNode>[] = [{ id: 'CH_2_2' }, { status: 'stale' }, { floorStart: 0 }, { floorEnd: 2 },
        { createdAt: 1000.00001 }, { title: '新标题' }, { storyTimeSpan: 'D2' }, { summary: '新摘要' }, { netStateChanges: ['新变化'] },
        { keyEntityIds: ['other'] }, { milestoneEventIds: ['other'] }];
      for (const patch of patches) expect(key([{ ...chapter, ...patch }]), JSON.stringify(patch)).not.toBe(original);
      expect(key([])).not.toBe(original); expect(key([chapter, { ...chapter, id: 'CH_2_2' }])).not.toBe(original);
    } finally { await f.finish(); }
  });

  it('increments content versions on chapter vector bit changes and keeps refresh and historical cache keys consistent', async () => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(1);
      const internal = f.controller as unknown as { refresh(): Promise<void>; graphContentVersion: number;
        lastGraphContentKey: string; computeDeltaOverrideContentKey(chatId: string): string; chapterEmbeddingHashes: Map<string, string> };
      const graph = f.controller.getState().projectedGraph!, deltas = await f.storage.getDeltas(f.host.chatId!);
      let chapter = createChapterSummary(f.host.chatId!, 1, 1, graph.activeFloorSwipes, deltas, graph,
        JSON.stringify({ title: '钥匙', summary: '章节内容', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }));
      let version = internal.graphContentVersion;
      let previousCache: ReturnType<typeof f.controller['getOrBuildHistoricalGraph']> | undefined;
      for (const patch of [{ embedding: [1, 0] }, { embedding: [1, 0.5] }, { embedding: [-1, -0.5] }, { embedding: [0, 1] },
        { embedding: [1e-40, 1] }, { summary: '外部改写内容' }, { embedding: [1, 0, 0] }, { embedding: undefined }]) {
        chapter = { ...chapter, ...patch };
        await f.storage.saveChapter(chapter); await internal.refresh();
        expect(internal.graphContentVersion).toBeGreaterThan(version);
        expect(internal.computeDeltaOverrideContentKey(f.host.chatId!)).toBe(internal.lastGraphContentKey);
        expect(f.controller.getState().chapters[0]).not.toHaveProperty('embedding');
        expect([...internal.chapterEmbeddingHashes.values()].every(hash => typeof hash === 'string')).toBe(true);
        const state = f.controller.getState();
        const cache = f.controller['getOrBuildHistoricalGraph'](state.projectedGraph!, state.truncationPlan!);
        if (previousCache) expect(cache).not.toBe(previousCache);
        version = internal.graphContentVersion;
        await internal.refresh();
        expect(internal.graphContentVersion).toBe(version);
        expect(f.controller['getOrBuildHistoricalGraph'](f.controller.getState().projectedGraph!, state.truncationPlan!)).toBe(cache);
        if (chapter.embedding?.some(value => value === 0)) {
          await f.storage.saveChapter({ ...chapter, embedding: chapter.embedding.map(value => value === 0 ? -0 : value) });
          await internal.refresh();
          expect(internal.graphContentVersion).toBe(version);
          expect(f.controller['getOrBuildHistoricalGraph'](f.controller.getState().projectedGraph!, state.truncationPlan!)).toBe(cache);
        }
        previousCache = cache;
      }
      await f.storage.saveChapter({ ...chapter, embedding: [1, 0] }); await internal.refresh();
      expect(internal.chapterEmbeddingHashes.size).toBe(1);
      f.context.chatId = 'other-room';
      await internal.refresh();
      expect(internal.chapterEmbeddingHashes.size).toBe(0);
    } finally { await f.finish(); }
  });

  it.each([
    { mode: 'interceptor', attachments: false, substring: false }, { mode: 'regex', attachments: false, substring: false },
    { mode: 'regex', attachments: true, substring: false }, { mode: 'regex', attachments: true, substring: true },
  ] as const)('preserves history and attachments after all three $mode retries become stale (attachments=$attachments, substring=$substring)', async ({ mode, attachments, substring }) => {
    const f = setup(5);
    try {
      if (substring) f.context.chat![1].mes = '收到';
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode, alwaysKeepFloor0: true },
        budget: { ...s.budget, bridgeMaxFloors: 0 } }));
      f.context.chat![1].extra = { display_text: '临时替代显示', other: 'keep' };
      f.context.chat![2].is_system = true; // ST coreChat indices differ from persisted floor IDs.
      const original = structuredClone(f.host.chat);
      const attachmentFor = (index: number) => substring && index === 1 ? '附件记录：昨天收到回执。' : `附件段落 ${index}`;
      const copy = f.host.chat.filter(message => !message.is_system).map((message, index) => ({
        ...message, index, mes: mode === 'regex' && index > 0 && index < 3 ? (attachments ? attachmentFor(index) : '') : message.mes,
      }));
      const saved = vi.spyOn(f.storage, 'saveRecall'), memory = vi.spyOn(f.host, 'setMemoryPrompt');
      const internal = f.controller as unknown as { refresh(): Promise<void> };
      let attempts = 0;
      vi.spyOn(f.host, 'countTokens').mockImplementation(async () => {
        const deltas = await f.storage.getDeltas(f.host.chatId!);
        const delta = deltas.find(delta => delta.floorId === 1)!;
        delta.upsertEvents[0].atom = `刷新事实 ${++attempts}`;
        await f.storage.saveDelta(delta); await internal.refresh();
        return 1;
      });
      await f.controller.generateInterceptor(copy);
      expect(attempts).toBe(3);
      expect(copy.map(message => message.mes)).toEqual(original.filter(message => !message.is_system)
        .map((message, index) => attachments && index > 0 && index < 3 ? `${message.mes}\n${attachmentFor(index)}` : message.mes));
      if (mode === 'regex') {
        expect(copy[1].extra).toEqual({ other: 'keep' });
        expect(copy[1].extra).not.toBe(f.host.chat[1].extra);
      }
      expect(f.host.chat).toEqual(original);
      expect(saved).not.toHaveBeenCalled();
      expect(memory.mock.calls.every(([wire]) => wire === '')).toBe(true);
      expect(f.controller.getState().lastRecall).toBeNull();
    } finally { await f.finish(); }
  });

  it.each(['superseded', 'chat-changed'] as const)('leaves an old Regex copy empty after its generation is %s', async scenario => {
    const f = setup(), entered = deferred<void>(), release = deferred<void>();
    try {
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex' } }));
      const makeCopy = () => f.host.chat.map((message, index) => ({ ...message, index, mes: index < 2 ? '' : message.mes }));
      const copy = makeCopy();
      vi.spyOn(f.host, 'countTokens').mockResolvedValue(1).mockImplementationOnce(async () => {
        entered.resolve(); await release.promise; return 1;
      });
      const pending = f.controller.generateInterceptor(copy);
      await entered.promise;
      if (scenario === 'superseded') {
        const currentCopy = makeCopy();
        await f.controller.generateInterceptor(currentCopy);
        expect(currentCopy[0].mes).toBe(''); expect(currentCopy[1].mes).toBe('');
        expect(f.controller.getState().lastRecall!.wireText).not.toBe('');
      } else {
        f.context.chat![0].mes += '正文已编辑';
        f.controller['cancelAllRecalls']();
      }
      expect(f.controller['activeGeneration']).toBeUndefined();
      const snapshot = f.controller.getState().lastRecall;
      release.resolve(); await pending;
      expect(copy[0].mes).toBe(''); expect(copy[1].mes).toBe('');
      expect(f.controller.getState().lastRecall).toBe(snapshot);
    } finally { release.resolve(); await f.finish(); }
  });

  it('leaves already empty Regex copies alone after the generation is cancelled', async () => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode: 'regex' } }));
      const copy = f.host.chat.map((message, index) => ({ ...message, index, mes: index < 2 ? '' : message.mes }));
      const original = structuredClone(f.host.chat), saved = vi.spyOn(f.storage, 'saveRecall');
      vi.spyOn(f.host, 'countTokens').mockImplementation(async () => { f.controller.dispose(); return 1; });
      await f.controller.generateInterceptor(copy);
      expect(copy[0].mes).toBe(''); expect(copy[1].mes).toBe('');
      expect(f.host.chat).toEqual(original); expect(saved).not.toHaveBeenCalled();
    } finally { await f.finish(); }
  });
});

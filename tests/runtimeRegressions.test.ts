import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { GraphStorage } from '../src/core/storage';
import { Extractor, createFloorDelta } from '../src/core/extractor';
import { EmbeddingClient } from '../src/core/llmClient';
import { createDefaultSettings, createDefaultLlmPreset, createDefaultEmbeddingPreset, MANAGED_TRUNCATION_REGEX_ID } from '../src/types/settings';
import { createEmptyManualOverrides, type FloorDelta } from '../src/types/graph';
import { syncQuickReplies } from '../src/st/commands';

const model = (atom = '林保管铜钥匙', summary = '旧摘要') => JSON.stringify({ entities: [{ id: 'lin', name: '林', kind: 'character', aliases: [], summary }], events: [{ id: 'ev', modality: 'FACT', atom, actorIds: ['lin'], targetIds: [], verbatimQuotes: [], salience: 1, openLoop: { description: '交还钥匙', triggerCondition: '见面', status: 'open' } }], edges: [] });
const empty = '{"entities":[],"events":[],"edges":[]}';
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(success => { resolve = success; }); return { promise, resolve }; }
function setup(count = 3, legacyDeveloper = false) {
  const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false;
  settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false;
  settings.llmPresets = [createDefaultLlmPreset()]; settings.activeExtractPresetId = settings.llmPresets[0].id;
  if (legacyDeveloper) delete (settings as Partial<typeof settings>).developer;
  const events = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = { currentUser: { handle: 'alice' }, chatId: 'room', chat: Array.from({ length: count }, (_, id) => ({ mes: `第${id}楼：林保管铜钥匙`, variables: { x: 1 } })), extensionSettings: { memograph: settings }, setExtensionPrompt: vi.fn(), saveSettingsDebounced: vi.fn(), chatMetadata: {}, eventSource: { on: (name, fn) => { events.set(name, fn); }, off: name => { events.delete(name); } } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const host = new HostBridge(), storage = new GraphStorage('runtime-regressions', new IDBFactory());
  const extractor = new Extractor(); extractor.extract = vi.fn(async input => createFloorDelta(input, model()));
  const embeddings = new EmbeddingClient();
  const controller = new MemoGraphRuntimeController(host, storage, { extractor, embeddings });
  return { controller, host, storage, extractor, embeddings, context, settings, events, finish: async () => { controller.dispose(); await storage.close(); } };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('runtime audit regressions', () => {
  it.each(['CHAT_CHANGED', 'CHAT_DELETED'])('clears loaded overrides synchronously on %s and rejects concurrent writes', async event => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const id = [...f.controller.getState().projectedGraph!.entities.keys()][0];
    await f.controller.applyManualOverride({ type: 'patch_entity', entityId: id, patch: { summary: '仅旧聊天' } });
    const gate = deferred<FloorDelta[]>(), original = f.storage.getDeltas.bind(f.storage);
    vi.spyOn(f.storage, 'getDeltas').mockImplementation(chatId => chatId.endsWith('new') ? gate.promise : original(chatId));
    f.context.chatId = 'new'; f.events.get(event)!();
    expect(f.controller.getState()).toMatchObject({ chatId: null, projectedGraph: null, chronicle: [], truncationPlan: null, lastRecall: null });
    const save = vi.spyOn(f.storage, 'saveOverrides');
    await expect(f.controller.applyManualOverride({ type: 'patch_entity', entityId: id, patch: { name: '污染' } })).rejects.toThrow('拒绝写入');
    expect(save).not.toHaveBeenCalled();
    gate.resolve([]); await f.controller.runRecallPreview();
    expect(await f.storage.getOverrides(f.host.chatId!)).toEqual(createEmptyManualOverrides());
    await f.finish();
  });

  it('continues with BM25/PPR on embedding timeout and injects even if snapshot storage fails', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const preset = createDefaultEmbeddingPreset();
    await f.controller.updateSettings(settings => ({ ...settings, embeddingPresets: [preset], activeEmbeddingPresetId: preset.id }));
    vi.spyOn(f.embeddings, 'embed').mockRejectedValue(new DOMException('embedding timeout', 'TimeoutError'));
    vi.spyOn(f.storage, 'saveRecall').mockRejectedValue(new Error('quota exceeded'));
    const copy = structuredClone(f.context.chat!); await expect(f.controller.generateInterceptor(copy)).resolves.toBeUndefined();
    expect(copy).toHaveLength(1);
    expect(f.controller.getState().lastRecall).toMatchObject({ usedEmbedding: false, wireText: expect.stringContaining('铜钥匙') });
    expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('铜钥匙'), 1, 1, false, 0);
    expect(f.controller.getState().toasts.filter(toast => toast.level === 'warning')).toHaveLength(2);
    await f.finish();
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

  it('marks downstream stale when a forced re-extraction changes graph facts', async () => {
    const f = setup(4); await f.controller.ready;
    for (let id = 0; id < 4; id++) await f.controller.extractFloor(id);
    f.extractor.extract = vi.fn(async input => createFloorDelta(input, model('林将铜钥匙交给顾')));
    await f.controller.reextractFloor(0);
    expect(f.controller.getState().chronicle.slice(1).map(row => row.status)).toEqual(['stale_edit', 'stale_edit', 'stale_edit']); await f.finish();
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
    expect(snapshot!.wireText).not.toMatch(/仅活跃窗口|resolved|f1\)/); await f.finish();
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

  it('checks QR registration and jumps through host pagination while closing the workbench', async () => {
    const f = setup(); await f.controller.ready; const execute = vi.fn(async () => ({})); f.context.executeSlashCommandsWithOptions = execute;
    expect(await syncQuickReplies(f.host)).toEqual({ ok: false, message: '未检测到 Quick Reply 扩展或命令未启用' }); expect(execute).not.toHaveBeenCalled();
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
  expect(snapshot!.wireText).not.toMatch(/ACTIVE_ONLY_SUMMARY|活跃更新|resolved|f4\)/); expect(snapshot!.activatedEventIds).toEqual([old.upsertEvents[0].id]); expect(snapshot!.activatedEdgeIds).toEqual(expect.arrayContaining(old.upsertEdges.map(edge => edge.id)));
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

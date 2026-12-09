import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { EmbeddingClient, LlmClient } from '../src/core/llmClient';
import { cleanTags } from '../src/core/tagCleaner';
import { hashText } from '../src/core/hash';
import { encodeWire, estimateTokens, wrapWireForGuards } from '../src/core/wireEncoder';
import { Extractor, createFloorDelta } from '../src/core/extractor';
import { GraphStorage } from '../src/core/storage';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createDefaultSettings, createDefaultLlmPreset, createDefaultEmbeddingPreset } from '../src/types/settings';

const messages = [{ role: 'user' as const, content: 'Return JSON' }];
const llmPreset = () => ({ ...createDefaultLlmPreset(), baseUrl: 'https://models.test/v1', apiKey: 'test-key', stream: false });
const embedPreset = () => ({ ...createDefaultEmbeddingPreset(), baseUrl: 'https://models.test/v1', apiKey: 'test-key' });
const reply = (input: unknown): Response => String(input).endsWith('/models')
  ? Response.json({ data: [{ id: 'test-model' }] })
  : String(input).endsWith('/embeddings')
    ? Response.json({ data: [{ index: 0, embedding: [1, 0] }] })
    : Response.json({ choices: [{ message: { content: 'OK' } }] });
const bypassSymbols = [Symbol.for('ar6.bypass'), Symbol.for('lk.memo.internal-fetch')];
function assertBypass(init: RequestInit | undefined, enabled: boolean): void {
  for (const symbol of bypassSymbols) {
    expect(Object.getOwnPropertyDescriptor(init, symbol)).toEqual(enabled ? { value: true, enumerable: false, configurable: false, writable: false } : undefined);
  }
  expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ 'content-type': 'application/json', authorization: 'Bearer test-key' });
  expect(Object.getOwnPropertySymbols(init!)).toHaveLength(enabled ? 2 : 0);
}
function mockBrowser(fetcher: typeof fetch | undefined) {
  const iframe = { style: { display: '' }, setAttribute: vi.fn(), contentWindow: { fetch: fetcher }, remove: vi.fn() };
  const document = { baseURI: 'https://tavern.test/chat', querySelector: vi.fn(() => null), createElement: vi.fn(() => iframe), documentElement: { appendChild: vi.fn() } };
  vi.stubGlobal('document', document);
  return { iframe, document };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Gemini helper fetch compatibility', () => {
  it.each([true, false])('preserves injected fetchers, symbols and headers with bypass=%s across all requests', async enabled => {
    const fetcher = vi.fn<typeof fetch>(async input => reply(input));
    const browser = mockBrowser(vi.fn());
    const options = { bypassHostFetchHooks: () => enabled };
    const llm = new LlmClient(new HostBridge(), fetcher, undefined, options);
    const embeddings = new EmbeddingClient(fetcher, undefined, options);
    try {
      expect(await llm.complete(llmPreset(), messages)).toBe('OK');
      expect(await llm.fetchModels(llmPreset())).toEqual(['test-model']);
      expect(await embeddings.embed(embedPreset(), ['林'])).toEqual([[1, 0]]);
      expect(await embeddings.fetchModels(embedPreset())).toEqual(['test-model']);
      expect(fetcher).toHaveBeenCalledTimes(4);
      for (const [, init] of fetcher.mock.calls) assertBypass(init, enabled);
      expect(browser.document.createElement).not.toHaveBeenCalled();
    } finally { llm.dispose(); embeddings.dispose(); }
  });

  it('adds bypass symbols by default without requiring a browser', async () => {
    const fetcher = vi.fn<typeof fetch>(async input => reply(input));
    const llm = new LlmClient(new HostBridge(), fetcher);
    const embeddings = new EmbeddingClient(fetcher);
    await llm.complete(llmPreset(), messages); await embeddings.embed(embedPreset(), ['林']);
    for (const [, init] of fetcher.mock.calls) assertBypass(init, true);
    llm.dispose(); embeddings.dispose();
  });

  it('shares a lazy clean iframe for direct API/embedding/model requests, toggles live and disposes it', async () => {
    const hookedFetch = vi.fn<typeof fetch>(async input => reply(input));
    let cleanRealm: unknown;
    const cleanFetch = vi.fn<typeof fetch>(async function (this: unknown, input) { cleanRealm = this; return reply(input); });
    const { iframe, document } = mockBrowser(cleanFetch);
    vi.stubGlobal('fetch', hookedFetch);
    let bypass = true;
    const options = { bypassHostFetchHooks: () => bypass };
    const llm = new LlmClient(new HostBridge(), undefined, undefined, options);
    const embeddings = new EmbeddingClient(undefined, undefined, options);
    try {
      expect(document.createElement).not.toHaveBeenCalled();
      await llm.complete(llmPreset(), messages);
      await embeddings.embed(embedPreset(), ['林']);
      await llm.fetchModels(llmPreset()); await embeddings.fetchModels(embedPreset());
      expect(cleanFetch).toHaveBeenCalledTimes(4); expect(hookedFetch).not.toHaveBeenCalled();
      expect(cleanRealm).toBe(iframe.contentWindow);
      expect(document.createElement).toHaveBeenCalledExactlyOnceWith('iframe');
      expect(document.documentElement.appendChild).toHaveBeenCalledExactlyOnceWith(iframe);
      expect(iframe.style.display).toBe('none'); expect(iframe.setAttribute).toHaveBeenCalledWith('aria-hidden', 'true');
      bypass = false;
      await llm.complete(llmPreset(), messages); await embeddings.embed(embedPreset(), ['林']);
      expect(hookedFetch).toHaveBeenCalledTimes(2);
      for (const [, init] of hookedFetch.mock.calls) assertBypass(init, false);
      bypass = true;
      await llm.complete({ ...llmPreset(), baseUrl: '/api/direct' }, messages);
      expect(hookedFetch).toHaveBeenCalledTimes(3); assertBypass(hookedFetch.mock.calls[2][1], true);
      llm.dispose(); expect(iframe.remove).not.toHaveBeenCalled();
      await embeddings.embed(embedPreset(), ['仍可使用']);
      expect(document.createElement).toHaveBeenCalledTimes(1);
      embeddings.dispose(); expect(iframe.remove).toHaveBeenCalledTimes(1);
    } finally { llm.dispose(); embeddings.dispose(); }
  });

  it.each([1, 2])('aborts disposal during a 503 body read without retrying a batch of %s', async batchSize => {
    let bodyStarted!: () => void, finishBody!: () => void;
    const entered = new Promise<void>(resolve => { bodyStarted = resolve; });
    const body = new Promise<string>(resolve => { finishBody = () => resolve('unavailable'); });
    const response = new Response('unavailable', { status: 503 });
    vi.spyOn(response, 'text').mockImplementation(() => { bodyStarted(); return body; });
    const cleanFetch = vi.fn<typeof fetch>(async () => response);
    const { iframe, document } = mockBrowser(cleanFetch);
    const embeddings = new EmbeddingClient();
    try {
      const result = batchSize === 1 ? embeddings.testPreset(embedPreset()) : embeddings.embed(embedPreset(), ['林', '钥匙']);
      const settled = batchSize === 1
        ? expect(result).resolves.toMatchObject({ ok: false, detail: expect.stringContaining('AbortError') })
        : expect(result).rejects.toMatchObject({ name: 'AbortError' });
      await entered;
      const requestSignal = cleanFetch.mock.calls[0][1]!.signal!;
      embeddings.dispose(); embeddings.dispose();
      expect(requestSignal.aborted).toBe(true);
      await settled;
      finishBody();
      await expect(embeddings.embed(embedPreset(), ['再次调用'])).rejects.toMatchObject({ name: 'AbortError' });
      await expect(embeddings.fetchModels(embedPreset())).rejects.toMatchObject({ name: 'AbortError' });
      expect(cleanFetch).toHaveBeenCalledTimes(1);
      expect(document.createElement).toHaveBeenCalledTimes(1);
      expect(iframe.remove).toHaveBeenCalledTimes(1);
    } finally { finishBody(); embeddings.dispose(); }
  });

  it.each(['clean', 'custom', 'host'])('rejects all requests after disposal without invoking %s fetch or creating an iframe', async kind => {
    const fetcher = vi.fn<typeof fetch>(async input => reply(input));
    const { document } = mockBrowser(fetcher); vi.stubGlobal('fetch', fetcher);
    const options = { bypassHostFetchHooks: () => kind !== 'host' };
    const llm = new LlmClient(new HostBridge(), kind === 'custom' ? fetcher : undefined, undefined, options);
    const embeddings = new EmbeddingClient(kind === 'custom' ? fetcher : undefined, undefined, options);
    llm.dispose(); embeddings.dispose();
    await expect(llm.complete(llmPreset(), messages)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(llm.fetchModels(llmPreset())).rejects.toMatchObject({ name: 'AbortError' });
    await expect(embeddings.embed(embedPreset(), ['林'])).rejects.toMatchObject({ name: 'AbortError' });
    await expect(embeddings.fetchModels(embedPreset())).rejects.toMatchObject({ name: 'AbortError' });
    await expect(llm.testPreset(llmPreset())).resolves.toMatchObject({ ok: false });
    await expect(embeddings.testPreset(embedPreset())).resolves.toMatchObject({ ok: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(document.createElement).not.toHaveBeenCalled();
  });

  it.each(['complete', 'embed', 'llmModels', 'embeddingModels'] as const)('immediately aborts an in-flight %s on disposal', async method => {
    const fetcher = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const llm = new LlmClient(new HostBridge(), fetcher);
    const embeddings = new EmbeddingClient(fetcher);
    const request = method === 'complete' ? llm.complete(llmPreset(), messages)
      : method === 'embed' ? embeddings.embed(embedPreset(), ['林'])
        : method === 'llmModels' ? llm.fetchModels(llmPreset()) : embeddings.fetchModels(embedPreset());
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    llm.dispose(); embeddings.dispose();
    await rejected;
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][1]!.signal!.aborted).toBe(true);
  });

  it('does not send a profile request when disposed while waiting for the connection service', async () => {
    const service = { sendRequest: vi.fn(async () => 'OK') };
    let resolveService!: (value: typeof service) => void;
    const pendingService = new Promise<typeof service>(resolve => { resolveService = resolve; });
    const host = new HostBridge();
    const getConnectionService = vi.spyOn(host, 'getConnectionService').mockReturnValue(pendingService);
    const llm = new LlmClient(host);
    try {
      const result = llm.testPreset({ ...llmPreset(), protocol: 'st_profile', stProfileId: 'profile-1' });
      expect(getConnectionService).toHaveBeenCalledOnce();
      llm.dispose();
      await expect(result).resolves.toMatchObject({ ok: false });
      resolveService(service);
      await pendingService;
      await Promise.resolve();
      expect(service.sendRequest).toHaveBeenCalledTimes(0);
    } finally { resolveService(service); llm.dispose(); }
  });

  it('creates no iframe when bypass is disabled from the start', async () => {
    const hookedFetch = vi.fn<typeof fetch>(async input => reply(input));
    const { document } = mockBrowser(vi.fn()); vi.stubGlobal('fetch', hookedFetch);
    const llm = new LlmClient(new HostBridge(), undefined, undefined, { bypassHostFetchHooks: () => false });
    try { await llm.complete(llmPreset(), messages); expect(hookedFetch).toHaveBeenCalledOnce(); expect(document.createElement).not.toHaveBeenCalled(); }
    finally { llm.dispose(); }
  });

  it.each(['no-document', 'no-fetch', 'blocked-iframe'])('falls back to the host fetch with %s', async kind => {
    const hookedFetch = vi.fn<typeof fetch>(async input => reply(input)); vi.stubGlobal('fetch', hookedFetch);
    const browser = kind === 'no-document' ? undefined : mockBrowser(undefined);
    if (kind === 'blocked-iframe') browser!.document.createElement.mockImplementation(() => { throw new Error('blocked'); });
    const llm = new LlmClient();
    try {
      expect(await llm.complete(llmPreset(), messages)).toBe('OK');
      expect(hookedFetch).toHaveBeenCalledOnce(); assertBypass(hookedFetch.mock.calls[0][1], true);
      if (kind === 'no-fetch') expect(browser!.iframe.remove).toHaveBeenCalledOnce();
    } finally { llm.dispose(); }
  });
});

const model = JSON.stringify({ entities: [{ id: 'lin', name: '林', kind: 'character', aliases: [], summary: '保管钥匙' }], events: [{ id: 'key', modality: 'FACT', actorIds: ['lin'], targetIds: [], atom: '林保管铜钥匙', verbatimQuotes: ['钥匙在第二格。'], salience: 1 }], edges: [] });
function runtimeFixture(saved = createDefaultSettings()) {
  const events = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = { chatId: 'chat', chat: [{ mes: '林\u2800说：钥匙在第二格。\u200B', swipe_id: 0 }, { mes: '铜钥匙在哪里？', is_user: true }], extensionSettings: { memograph: saved }, chatMetadata: {}, setExtensionPrompt: vi.fn(), eventSource: { on: (name, callback) => { events.set(name, callback); }, off: name => { events.delete(name); } } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const host = new HostBridge(), storage = new GraphStorage('gemini-compat', new IDBFactory());
  const extractor = new Extractor(); extractor.extract = vi.fn(async input => createFloorDelta(input, model));
  const controller = new MemoGraphRuntimeController(host, storage, { extractor });
  return { controller, storage, context, events, extractor, host, finish: async () => { controller.dispose(); await storage.close(); } };
}
const runtimeSettings = () => {
  const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false;
  settings.llmPresets = [llmPreset()]; settings.activeExtractPresetId = settings.llmPresets[0].id;
  settings.trigger.autoWaitMvu = false;
  settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false;
  return settings;
};
function synced(controller: MemoGraphRuntimeController): Promise<void> {
  return new Promise(resolve => {
    const unsubscribe = controller.subscribe(state => { if (state.chronicle[0]?.status === 'ok') { unsubscribe(); resolve(); } });
  });
}

describe('invisible character normalization and automatic settling', () => {
  it('applies runtime bypass settings to both default clients and releases their shared iframe', async () => {
    const cleanFetch = vi.fn<typeof fetch>(async input => reply(input));
    const hookedFetch = vi.fn<typeof fetch>(async input => reply(input));
    const { iframe } = mockBrowser(cleanFetch); vi.stubGlobal('fetch', hookedFetch);
    const f = runtimeFixture(runtimeSettings());
    try {
      await f.controller.ready;
      await f.controller.fetchModelsForLlmPreset(llmPreset());
      await f.controller.fetchModelsForEmbeddingPreset(embedPreset());
      expect(cleanFetch).toHaveBeenCalledTimes(2); expect(hookedFetch).not.toHaveBeenCalled();
      await f.controller.updateSettings(s => ({ ...s, compatibility: { ...s.compatibility, bypassHostFetchHooks: false } }));
      await f.controller.fetchModelsForLlmPreset(llmPreset());
      await f.controller.fetchModelsForEmbeddingPreset(embedPreset());
      expect(hookedFetch).toHaveBeenCalledTimes(2);
      for (const [, init] of hookedFetch.mock.calls) assertBypass(init, false);
      f.controller.dispose(); expect(iframe.remove).toHaveBeenCalledOnce();
    } finally { await f.finish(); }
  });

  it('strips all helper placeholders from the copy and routes lk_status into the status channel', () => {
    const raw = '林\u2800\u200B\u200C\u200D\uFEFF说话<lk_status>好\u2800感 3</lk_status>';
    const result = cleanTags(raw);
    expect(result.raw).toBe(raw); expect(result.cleanedProse).toBe('林说话'); expect(result.channels.status).toEqual(['好感 3']);
    expect(cleanTags(raw, [], { stripInvisibleChars: false }).cleanedProse).toBe(raw);
    expect(hashText(result.cleanedProse)).toBe(hashText(cleanTags(raw.replace(/[\u2800\u200B]/g, '')).cleanedProse));
  });

  it('waits 350ms before extracting once after the helper sanitizes at 120ms, preserving proseHash', async () => {
    const settings = runtimeSettings(); settings.trigger.mode = 'auto_async';
    const f = runtimeFixture(settings);
    try {
      await f.controller.ready; vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const before = hashText(f.controller.previewTagCleaning(f.context.chat![0].mes).cleanedProse);
      const done = synced(f.controller);
      f.events.get('MESSAGE_RECEIVED')!(0);
      setTimeout(() => { f.context.chat![0].mes = f.context.chat![0].mes.replace(/[\u2800\u200B]/g, ''); }, 120);
      await vi.advanceTimersByTimeAsync(120);
      expect(hashText(f.controller.previewTagCleaning(f.context.chat![0].mes).cleanedProse)).toBe(before);
      await vi.advanceTimersByTimeAsync(229); expect(f.extractor.extract).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1); await done;
      expect(f.extractor.extract).toHaveBeenCalledOnce();
      expect((await f.storage.getDeltas(f.host.chatId!))[0]).toMatchObject({ status: 'ok', proseHash: before });
      await f.controller.runRecallPreview(); expect(f.controller.getState().chronicle[0].status).toBe('ok');
      expect(f.controller.getState().toasts.some(toast => toast.level === 'error')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await f.finish(); }
  });

  it.each(['CHAT_CHANGED', 'CHAT_DELETED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'cancelActiveJobs', 'dispose'])('cancels pending settlement immediately on %s', async event => {
    const settings = runtimeSettings(); settings.trigger.mode = 'auto_async';
    const f = runtimeFixture(settings);
    try {
      await f.controller.ready; vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      f.events.get('MESSAGE_RECEIVED')!(0); expect(vi.getTimerCount()).toBe(1);
      if (event === 'cancelActiveJobs') f.controller.cancelActiveJobs();
      else if (event === 'dispose') f.controller.dispose();
      else {
        if (event === 'CHAT_CHANGED') f.context.chatId = 'other';
        if (event === 'MESSAGE_SWIPED') f.context.chat![0].swipe_id = 1;
        f.events.get(event)!(0);
      }
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.extractor.extract).not.toHaveBeenCalled();
      expect(await f.storage.getDeltas(f.host.chatId!)).toHaveLength(0);
    } finally { await f.finish(); }
  });

  it('rejects a floor replaced during settlement even without a host cancellation event', async () => {
    const settings = runtimeSettings(); settings.trigger.mode = 'auto_async';
    const f = runtimeFixture(settings);
    try {
      await f.controller.ready; vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      f.events.get('MESSAGE_RECEIVED')!(0);
      f.context.chat![0] = { mes: '另一条消息', swipe_id: 0 };
      await vi.advanceTimersByTimeAsync(350); await f.controller.runRecallPreview();
      expect(f.extractor.extract).not.toHaveBeenCalled();
    } finally { await f.finish(); }
  });

  it('does not mark an already extracted floor stale when placeholders are later removed', async () => {
    const f = runtimeFixture(runtimeSettings());
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      f.context.chat![0].mes = f.context.chat![0].mes.replace(/[\u2800\u200B]/g, '');
      await f.controller.runRecallPreview(); expect(f.controller.getState().chronicle[0].status).toBe('ok');
      await f.controller.updateSettings(settings => ({ ...settings, compatibility: { ...settings.compatibility, stripInvisibleChars: false } }));
      expect(f.controller.previewTagCleaning('林\u2800\u200B说话').cleanedProse).toBe('林\u2800\u200B说话');
      f.context.chat![0].mes += '\u2800'; await f.controller.runRecallPreview();
      expect(f.controller.getState().chronicle[0].status).toBe('stale_edit');
    } finally { await f.finish(); }
  });

  it('accepts a helper sanitizing in place during an ongoing extraction', async () => {
    const f = runtimeFixture(runtimeSettings());
    let started!: () => void, finishModel!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { finishModel = resolve; });
    f.extractor.extract = vi.fn(async input => { started(); await gate; return createFloorDelta(input, model); });
    try {
      await f.controller.ready;
      const extraction = f.controller.extractFloor(0);
      await entered;
      f.context.chat![0].mes = f.context.chat![0].mes.replace(/[\u2800\u200B]/g, '');
      finishModel(); await extraction;
      expect(f.controller.getState().chronicle[0].status).toBe('ok');
      expect(f.controller.getState().toasts.some(toast => toast.level === 'error')).toBe(false);
    } finally { finishModel(); await f.finish(); }
  });

  it('merges missing and partial legacy compatibility without replacing saved tag rules', async () => {
    const settings = runtimeSettings();
    delete (settings as Partial<typeof settings>).compatibility;
    settings.tagRules = [{ id: 'custom-lk', name: '保留状态正文', enabled: true, mode: 'tag_name', tagName: 'lk_status', action: 'unwrap_keep', order: 1 }];
    const f = runtimeFixture(settings);
    try {
      await f.controller.ready;
      expect(f.controller.getState().settings.compatibility).toEqual(createDefaultSettings().compatibility);
      expect(f.controller.getState().settings.tagRules).toEqual(settings.tagRules);
      expect(f.controller.previewTagCleaning('正文<lk_status>自定状态</lk_status>').cleanedProse).toBe('正文自定状态');
      expect(f.controller.previewTagCleaning('正文<lk_status>状态</lk_status>', []).cleanedProse).toBe('正文<lk_status>状态</lk_status>');
      await f.controller.updateSettings(s => ({ ...s, compatibility: { bypassHostFetchHooks: false } as typeof s.compatibility }));
      expect(f.controller.getState().settings.compatibility).toEqual({ ...createDefaultSettings().compatibility, bypassHostFetchHooks: false });
      await f.controller.extractFloor(0); expect(f.controller.getState().chronicle[0].status).toBe('ok');
    } finally { await f.finish(); }
  });
});

describe('optional Wire guard fences and hard budgets', () => {
  const LK_STRUCT_SAFE_RE = /(```[\s\S]*?```|`[^`\n]*`|<\/?[A-Za-z_\u4e00-\u9fff][^>\n]{0,198}>)/gm;
  function assertProtected(wire: string): void {
    const segments = wire.split(LK_STRUCT_SAFE_RE);
    expect(segments.filter((_, index) => index % 2 === 0).join('').trim()).toBe('');
    expect(segments[3]).toBe(wire.slice('<memograph_memory>\n'.length, -'\n</memograph_memory>'.length));
  }
  it('wraps nonempty Wire precisely and matches the Luke structural code-fence guard', () => {
    expect(wrapWireForGuards('')).toBe('');
    expect(wrapWireForGuards('@ENT\nE1="林"')).toBe('<memograph_memory>\n```memograph\n@ENT\nE1="林"\n```\n</memograph_memory>');
    expect(wrapWireForGuards('@ENT\nE1="林"').match(LK_STRUCT_SAFE_RE)).toEqual(['<memograph_memory>', '```memograph\n@ENT\nE1="林"\n```', '</memograph_memory>']);
  });

  it.each([3, 4, 5, 6, 9])('protects %s consecutive backticks and closing tags without changing unfenced Wire', length => {
    const text = `林${'`'.repeat(length)}</memograph_memory>钥匙`;
    const encoded = encodeWire({
      sentFloorIds: [], truncatedFloorIds: [0],
      entities: [{ id: 'E1', name: '林', kind: 'character', aliases: [], summary: text, firstFloor: 0, lastFloor: 0 }],
      bridgeEvents: [],
      recalledEvents: [{ id: 'EV1', floorId: 0, swipeId: 0, modality: 'FACT', actorIds: ['E1'], targetIds: [], atom: text, verbatimQuotes: [text], salience: 1 }],
      edges: [], verbatimQuotes: [{ floorId: 0, text }],
      budget: { totalTokens: 10000, bridgeRatio: 0, graphRatio: 0.7, quoteRatio: 0.3 },
    });
    expect(encoded.wireText).toContain(`E1="林" character ${JSON.stringify(text)}`);
    expect(encoded.wireText).toContain(`EV1 f0/s0 FACT [E1]->[] ${JSON.stringify(text)}`);
    expect(encoded.wireText).toContain(`@VERBATIM\nf0: ${JSON.stringify(text)}`);
    const wrapped = wrapWireForGuards(encoded.wireText);
    assertProtected(wrapped);
    const protectedBody = wrapped.split(LK_STRUCT_SAFE_RE)[3];
    for (const marker of ['@RECALLED_CHAIN', 'EV1', '@VERBATIM']) expect(protectedBody).toContain(marker);
    expect(protectedBody.slice('```memograph\n'.length, -3)).not.toContain('```');
    const summary = protectedBody.split('\n').find(line => line.startsWith('E1='))!.slice('E1="林" character '.length);
    expect(JSON.parse(summary)).toBe(text);
  });

  it('keeps backtick-bearing recall fully protected within the hard budget', async () => {
    const settings = runtimeSettings(); settings.compatibility.fenceWireForGuards = true;
    const f = runtimeFixture(settings);
    const text = '林```钥匙````引文``````</memograph_memory>';
    const quote = `“${text}”`;
    const output = JSON.parse(model);
    output.entities[0].summary = text;
    output.events[0].atom = text;
    output.events[0].verbatimQuotes = [quote];
    f.extractor.extract = vi.fn(async input => createFloorDelta(input, JSON.stringify(output)));
    f.context.chat![0].mes = quote;
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const countTokens = vi.spyOn(f.host, 'countTokens').mockImplementation(async wire => estimateTokens(wire) + 50);
      const generous = (await f.controller.runRecallPreview('林 钥匙'))!;
      expect(generous.wireText).toContain('``\\u0060');
      expect(generous.wireText).toContain('@VERBATIM');
      assertProtected(generous.wireText);
      const budget = estimateTokens(generous.wireText) + 10;
      await f.controller.updateSettings(s => ({ ...s, budget: { ...s.budget, totalTokens: budget } }));
      countTokens.mockClear();
      const tight = (await f.controller.runRecallPreview('林 钥匙'))!;
      expect(countTokens.mock.calls.length).toBeGreaterThan(1);
      expect(tight.wireText).not.toBe('');
      expect(await f.host.countTokens(tight.wireText)).toBeLessThanOrEqual(budget);
      expect(tight.tokenUsage.totalUsed).toBeLessThanOrEqual(budget);
      assertProtected(tight.wireText);
      for (const [wire] of countTokens.mock.calls) assertProtected(wire);
    } finally { await f.finish(); }
  });

  it.each([false, true])('stores and injects budgeted Wire with fencing=%s, including host tokenizer overhead', async fence => {
    const settings = runtimeSettings(); settings.compatibility.fenceWireForGuards = fence;
    const f = runtimeFixture(settings);
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const countTokens = vi.spyOn(f.host, 'countTokens').mockImplementation(async text => estimateTokens(text) + 50);
      const generous = (await f.controller.runRecallPreview('林 钥匙'))!;
      expect(generous.wireText).toContain('MemoGraph Wire v1');
      if (fence) {
        expect(generous.wireText).toMatch(/^<memograph_memory>\n```memograph\n[\s\S]*\n```\n<\/memograph_memory>$/);
        assertProtected(generous.wireText);
      } else expect(generous.wireText).not.toContain('<memograph_memory>');
      const tightBudget = estimateTokens(generous.wireText) + 10;
      await f.controller.updateSettings(s => ({ ...s, budget: { ...s.budget, totalTokens: tightBudget } }));
      countTokens.mockClear();
      const tight = (await f.controller.runRecallPreview('林 钥匙'))!;
      expect(countTokens.mock.calls.length).toBeGreaterThan(1);
      expect(estimateTokens(tight.wireText)).toBeLessThanOrEqual(tightBudget);
      if (tight.wireText) expect(await f.host.countTokens(tight.wireText)).toBeLessThanOrEqual(tightBudget);
      expect(tight.tokenUsage.totalUsed).toBeLessThanOrEqual(tightBudget);
      if (fence) for (const [text] of countTokens.mock.calls) expect(text).toMatch(/^<memograph_memory>/);
      await f.controller.generateInterceptor(structuredClone(f.context.chat!));
      expect(f.context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', f.controller.getState().lastRecall!.wireText, 1, 1, false, 0);
      expect((await f.storage.getLatestRecall(f.host.chatId!))!.wireText).toBe(f.controller.getState().lastRecall!.wireText);
      await f.controller.updateSettings(s => ({ ...s, budget: { ...s.budget, totalTokens: 1 } }));
      expect((await f.controller.runRecallPreview('林'))!.wireText).toBe('');
    } finally { await f.finish(); }
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLlmPayload, EmbeddingClient, excludeParams, LlmClient, readSse } from '../src/core/llmClient';
import { createDefaultEmbeddingPreset, createDefaultLlmPreset, THINKING_EFFORT_OPTIONS } from '../src/types/settings';
import { HostBridge } from '../src/st/hostBridge';
import { DevLogger } from '../src/core/devLogger';
const messages = [{ role: 'user' as const, content: 'Return JSON' }];
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
describe('LLM protocol client', () => {
  it('uses all ten preset options at their request or runtime boundaries', async () => {
    const preset = { ...createDefaultLlmPreset(), name: '副模型', baseUrl: 'https://example.test/v1/', apiKey: 'test-key', model: 'model-a', temperature: 0.4, maxTokens: 4000, timeoutSec: 2, thinkingEffort: 'high' as const, stream: false, excludedParams: 'temperature' };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: '{"ok":true}', reasoning_content: 'private' } }] }));
    const text = await new LlmClient(new HostBridge(), fetcher).complete(preset, messages);
    expect(text).toBe('{"ok":true}');
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe('https://example.test/v1/chat/completions');
    expect(options!.headers).toMatchObject({ Authorization: 'Bearer test-key' });
    expect(JSON.parse(options!.body as string)).toEqual({ model: 'model-a', messages, max_completion_tokens: 4000, stream: false, reasoning_effort: 'high' });
    expect(options!.signal).toBeInstanceOf(AbortSignal);
  });
  it.each(['gpt-6.1-sol', 'GPT-5-mini', 'gpt-9', 'o3', 'O4-mini'])('uses max_completion_tokens automatically for %s and allows excluding it', model => {
    const preset = { ...createDefaultLlmPreset(), model, thinkingEffort: 'auto' as const, maxTokens: 1234 };
    const payload = buildLlmPayload(preset, messages);
    expect(payload).toHaveProperty('max_completion_tokens', 1234);
    expect(payload).not.toHaveProperty('max_tokens');
    expect(payload).not.toHaveProperty('reasoning_effort');
    const excluded = buildLlmPayload({ ...preset, excludedParams: 'max_completion_tokens' }, messages);
    expect(excluded).not.toHaveProperty('max_completion_tokens');
    expect(excluded).not.toHaveProperty('max_tokens');
  });
  it.each(['gpt-4o-mini', 'deepseek-chat'])('keeps max_tokens for classic %s with automatic thinking', model => {
    const preset = { ...createDefaultLlmPreset(), model, thinkingEffort: 'auto' as const };
    expect(buildLlmPayload(preset, messages)).toHaveProperty('max_tokens', preset.maxTokens);
    expect(buildLlmPayload(preset, messages)).not.toHaveProperty('max_completion_tokens');
    expect(buildLlmPayload({ ...preset, excludedParams: 'max_tokens' }, messages)).not.toHaveProperty('max_tokens');
    const explicitThinking = buildLlmPayload({ ...preset, thinkingEffort: 'high' }, messages);
    expect(explicitThinking).toHaveProperty('max_completion_tokens', preset.maxTokens);
    expect(explicitThinking).not.toHaveProperty('max_tokens');
  });
  it('maps every thinking strength across protocols and respects auto', () => {
    for (const thinkingEffort of THINKING_EFFORT_OPTIONS) {
      for (const protocol of ['openai', 'gemini', 'anthropic'] as const) {
        const payload = buildLlmPayload({ ...createDefaultLlmPreset(), protocol, maxTokens: 40000, thinkingEffort }, messages);
        if (protocol === 'openai') expect(payload.reasoning_effort).toBe(thinkingEffort === 'auto' ? undefined : thinkingEffort);
        if (protocol === 'gemini') expect((payload.generationConfig as Record<string, unknown>).thinkingConfig === undefined).toBe(thinkingEffort === 'auto');
        if (protocol === 'anthropic') {
          expect(payload.thinking === undefined).toBe(thinkingEffort === 'auto');
          if (thinkingEffort !== 'auto') expect(payload.thinking).toMatchObject({ type: 'enabled' });
        }
      }
    }
    const payload = buildLlmPayload({ ...createDefaultLlmPreset(), protocol: 'gemini', temperature: null }, messages);
    expect(payload.generationConfig).not.toHaveProperty('temperature');
  });
  it('removes exact recursive keys or explicit nested paths before serialization', () => {
    const original = { temperature: 1, generationConfig: { temperature: 2, thinkingConfig: { thinkingBudget: 3 }, maxOutputTokens: 7 }, thinking: { enabled: true }, messages: [{ content: 'thinking' }], reasoning_effort: 'high', my_temperature: 4 };
    expect(excludeParams(original, 'temperature, thinking,reasoning_effort,generationConfig.thinkingConfig')).toEqual({ generationConfig: { maxOutputTokens: 7 }, messages: [{ content: 'thinking' }], my_temperature: 4 });
    expect(original).toHaveProperty('thinking');
  });
  it('joins fragmented UTF-8 SSE data and filters reasoning across protocols', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"secret"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"钥匙"}}]}\r\n\r\n',
      'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"private"}}\n\n',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"入抽屉"}}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"隐私","thought":true},{"text":"。"}]}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const bytes = new TextEncoder().encode(sse);
    const stream = new ReadableStream<Uint8Array>({ start(controller) { for (let index = 0; index < bytes.length; index += 7) controller.enqueue(bytes.slice(index, index + 7)); controller.close(); } });
    expect(await readSse(new Response(stream))).toBe('钥匙入抽屉。');
  });
  it('aborts the request at timeout and supports external cancellation', async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | null | undefined;
    const fetcher = vi.fn<typeof fetch>(async (_url, options) => {
      requestSignal = options?.signal;
      return new Promise<Response>((_resolve, reject) => requestSignal?.addEventListener('abort', () => reject(requestSignal!.reason)));
    });
    const client = new LlmClient(new HostBridge(), fetcher);
    const request = client.complete({ ...createDefaultLlmPreset(), timeoutSec: 1 }, messages);
    const assertion = expect(request).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(requestSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const cancel = new AbortController();
    const pending = client.complete(createDefaultLlmPreset(), messages, cancel.signal);
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    cancel.abort(); await cancelled;
  });
  it('uses the ST Connection Manager with overrides and cumulative streaming output', async () => {
    const sendRequest = vi.fn(async (..._args: unknown[]) => async function* () { yield { text: 'O', reasoning: 'hidden' }; yield { text: 'OK' }; });
    vi.stubGlobal('SillyTavern', { getContext: () => ({ ConnectionManagerRequestService: { sendRequest } }) });
    const client = new LlmClient();
    expect(await client.complete({ ...createDefaultLlmPreset(), protocol: 'st_profile', stProfileId: 'profile-1', excludedParams: 'temperature' }, messages)).toBe('OK');
    expect(sendRequest.mock.calls[0]).toHaveLength(5);
    expect(sendRequest.mock.calls[0][0]).toBe('profile-1');
  });
  it('checks HTTP failures, lists sorted models and tests connectivity', async () => {
    const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: 'z' }, { id: 'a' }, { id: 'a' }] }) : new Response('bad key', { status: 401 }));
    const client = new LlmClient(new HostBridge(), fetcher);
    expect(await client.fetchModels(createDefaultLlmPreset())).toEqual(['a', 'z']);
    expect(await client.testPreset(createDefaultLlmPreset())).toMatchObject({ ok: false, detail: expect.stringContaining('401') });
  });
});
describe('embedding client', () => {
  it('remembers the reduced batch limit for later calls on the same channel', async () => {
    const input = Array.from({ length: 14 }, (_, index) => String(index));
    const sizes: number[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      sizes.push(input.length);
      if (input.length > 3) return new Response('Gateway Timeout', { status: 504 });
      return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
    });
    const client = new EmbeddingClient(fetcher);
    expect(await client.embed(createDefaultEmbeddingPreset(), input)).toEqual(input.map(text => [Number(text)]));
    expect(sizes.slice(0, 3)).toEqual([6, 6, 2]);
    expect(sizes.slice(3)).toEqual([3, 3, 3, 3]);
    sizes.length = 0;
    expect(await client.embed(createDefaultEmbeddingPreset(), input.slice(0, 6))).toEqual(input.slice(0, 6).map(text => [Number(text)]));
    expect(sizes).toEqual([3, 3]);
  });
  it('normalizes channel URLs and isolates batch limits by URL, model and dimensions', async () => {
    const preset = createDefaultEmbeddingPreset();
    const input = ['0', '1', '2', '3', '4', '5'];
    let degrade = true;
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      if (degrade && input.length > 3) return new Response('Gateway Timeout', { status: 504 });
      return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
    });
    const client = new EmbeddingClient(fetcher);
    await client.embed(preset, input);
    degrade = false;
    fetcher.mockClear();
    await client.embed({ ...preset, id: 'renamed', name: 'renamed', baseUrl: `${preset.baseUrl}///` }, input);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([3, 3]);
    for (const channel of [
      { ...preset, baseUrl: 'https://other.test/v1' },
      { ...preset, model: 'another-model' },
      { ...preset, dimensions: 2 },
    ]) {
      fetcher.mockClear();
      await client.embed(channel, input);
      expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([6]);
    }
    fetcher.mockClear();
    await client.embed(preset, input);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([3, 3]);
  });
  it('restores the maximum batch size after ten minutes without refreshing the TTL on cache hits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const preset = createDefaultEmbeddingPreset();
    const input = ['0', '1', '2', '3', '4', '5'];
    let degrade = true;
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      if (degrade && input.length > 3) return new Response('Gateway Timeout', { status: 504 });
      return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
    });
    const client = new EmbeddingClient(fetcher);
    await client.embed(preset, input);
    degrade = false;
    vi.setSystemTime(Date.now() + 10 * 60 * 1000 - 1);
    fetcher.mockClear();
    await client.embed(preset, input);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([3, 3]);
    vi.setSystemTime(Date.now() + 2);
    fetcher.mockClear();
    await client.embed(preset, input);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([6]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('remembers smaller batches after a request timeout and aborts the timed-out request before retrying', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const input = ['0', '1', '2', '3', '4', '5'];
    const preset = { ...createDefaultEmbeddingPreset(), timeoutSec: 1 };
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      if (input.length > 3) return new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      expect(signals[0].aborted).toBe(true);
      return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
    });
    const client = new EmbeddingClient(fetcher);
    const request = client.embed(preset, input);
    const assertion = expect(request).resolves.toEqual(input.map(text => [Number(text)]));
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([6, 3, 3]);
    fetcher.mockClear();
    await client.embed(preset, input);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([3, 3]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['batches', 'split', 'mixed'])('runs %s concurrently within one shared limit and preserves out-of-order results', async mode => {
    vi.useFakeTimers();
    const input = Array.from({ length: mode === 'split' ? 6 : 25 }, (_, index) => String(index));
    let active = 0, peak = 0;
    const completed: number[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      active++; peak = Math.max(peak, active);
      try {
        const split = mode !== 'batches' && input.length > 2;
        await new Promise(resolve => setTimeout(resolve, split ? 1 : 100 - Number(input[0])));
        if (split) return new Response('Gateway Timeout', { status: 504 });
        completed.push(Number(input[0]));
        return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })).reverse() });
      } finally { active--; }
    });
    const request = new EmbeddingClient(fetcher).embed(createDefaultEmbeddingPreset(), input);
    const assertion = expect(request).resolves.toEqual(input.map(text => [Number(text)]));
    await vi.runAllTimersAsync();
    await assertion;
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect(active).toBe(0);
    expect(completed).not.toEqual([...completed].sort((a, b) => a - b));
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['batches', 'split'])('shares three request permits across simultaneous embed calls with %s', async mode => {
    vi.useFakeTimers();
    const inputs = [0, 100].map(start => Array.from({ length: 18 }, (_, index) => String(start + index)));
    let active = 0, peak = 0;
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      active++; peak = Math.max(peak, active);
      try {
        const split = mode === 'split' && input.length > 2;
        await new Promise(resolve => setTimeout(resolve, split ? 1 : 100 - Number(input[0]) % 100));
        if (split) return new Response('Gateway Timeout', { status: 504 });
        return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })).reverse() });
      } finally { active--; }
    });
    const client = new EmbeddingClient(fetcher);
    const requests = inputs.map(input => client.embed(createDefaultEmbeddingPreset(), input));
    const assertion = expect(Promise.all(requests)).resolves.toEqual(inputs.map(input => input.map(text => [Number(text)])));
    expect(fetcher).toHaveBeenCalledTimes(3);
    await vi.runAllTimersAsync();
    await assertion;
    expect(peak).toBe(3);
    expect(active).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('immediately cancels a queued embed call without releasing another call\'s permits or leaking listeners', async () => {
    vi.useFakeTimers();
    const inputs = [0, 100, 200].map(start => Array.from({ length: 18 }, (_, index) => String(start + index)));
    const signals: AbortSignal[] = [];
    let active = 0, peak = 0;
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      signals.push(init!.signal!);
      active++; peak = Math.max(peak, active);
      try {
        await new Promise(resolve => setTimeout(resolve, 100));
        return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
      } finally { active--; }
    });
    const client = new EmbeddingClient(fetcher);
    const first = client.embed(createDefaultEmbeddingPreset(), inputs[0]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const added = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    const removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    const abort = new AbortController(), original = new Error('cancel queued embedding');
    const queued = client.embed(createDefaultEmbeddingPreset(), inputs[1], abort.signal);
    const cancelled = expect(queued).rejects.toBe(original);
    expect(fetcher).toHaveBeenCalledTimes(3);
    abort.abort(original);
    await cancelled;
    expect(active).toBe(3);
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    for (const [index, [type, listener]] of added.mock.calls.entries()) {
      expect(removed.mock.calls.some(([removedType, removedListener], removedIndex) => removedType === type && removedListener === listener && removed.mock.contexts[removedIndex] === added.mock.contexts[index])).toBe(true);
    }
    const subsequent = client.embed(createDefaultEmbeddingPreset(), inputs[2]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const completed = expect(Promise.all([first, subsequent])).resolves.toEqual([inputs[0], inputs[2]].map(input => input.map(text => [Number(text)])));
    await vi.runAllTimersAsync();
    await completed;
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(peak).toBe(3);
    expect(active).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['fatal', 'http', 'dimensions'])('aborts in-flight siblings immediately on %s errors and preserves the original error', async mode => {
    const original = new Error('embedding fatal');
    const requests: Array<{ signal: AbortSignal; resolve: (response: Response) => void; reject: (error: unknown) => void }> = [];
    const input = Array.from({ length: mode === 'dimensions' ? 18 : 30 }, (_, index) => String(index));
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => new Promise<Response>((resolve, reject) => {
      const signal = init!.signal!;
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(new DOMException('内部请求已取消', 'AbortError'));
      };
      signal.addEventListener('abort', abort, { once: true });
      requests.push({ signal, resolve: response => { signal.removeEventListener('abort', abort); resolve(response); }, reject: error => { signal.removeEventListener('abort', abort); reject(error); } });
      if (requests.length === 3) ready();
    }));
    const client = new EmbeddingClient(fetcher);
    const request = client.embed(createDefaultEmbeddingPreset(), input);
    const assertion = mode === 'fatal' ? expect(request).rejects.toBe(original) : expect(request).rejects.toThrow(mode === 'http' ? 'API HTTP 401: bad key' : 'Embedding 分批返回维度不一致');
    await started;
    if (mode === 'fatal') requests[1].reject(original);
    else if (mode === 'http') requests[1].resolve(new Response('bad key', { status: 401 }));
    else {
      requests[0].resolve(Response.json({ data: Array.from({ length: 6 }, (_, index) => ({ index, embedding: [index] })) }));
      requests[1].resolve(Response.json({ data: Array.from({ length: 6 }, (_, index) => ({ index, embedding: [index, 0] })) }));
    }
    await assertion;
    expect(requests[2].signal.aborted).toBe(true);
    if (mode !== 'dimensions') expect(requests[0].signal.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
    // A fatal call must not dispose the client or poison subsequent calls.
    fetcher.mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: [1] }] }));
    expect(await client.embed(createDefaultEmbeddingPreset(), ['a'])).toEqual([[1]]);
  });
  it.each(['abort', 'dispose'])('cancels in-flight and queued split requests on %s and removes every abort listener', async action => {
    vi.useFakeTimers();
    const added = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    const removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    const abort = new AbortController();
    const signals: AbortSignal[] = [];
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      if (input.length > 2) return new Response('Gateway Timeout', { status: 504 });
      return new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        const onAbort = () => {
          signal.removeEventListener('abort', onAbort);
          reject(new DOMException('内部请求已取消', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        signals.push(signal);
        if (signals.length === 3) ready();
      });
    });
    const client = new EmbeddingClient(fetcher);
    const original = new Error('cancel embedding');
    const request = client.embed(createDefaultEmbeddingPreset(), Array<string>(30).fill('a'), abort.signal);
    const assertion = action === 'abort' ? expect(request).rejects.toBe(original) : expect(request).rejects.toThrow('客户端已销毁');
    await started;
    const attempts = fetcher.mock.calls.length;
    if (action === 'abort') abort.abort(original);
    else client.dispose();
    await assertion;
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(signals).toHaveLength(3);
    expect(fetcher).toHaveBeenCalledTimes(attempts);
    for (const [index, [type, listener]] of added.mock.calls.entries()) {
      expect(removed.mock.calls.some(([removedType, removedListener], removedIndex) => removedType === type && removedListener === listener && removed.mock.contexts[removedIndex] === added.mock.contexts[index])).toBe(true);
    }
    expect(vi.getTimerCount()).toBe(0);
  });
  it('limits embedding requests to six inputs and preserves output ordering', async () => {
    const input = Array.from({ length: 13 }, (_, index) => String(index));
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
    });
    expect(await new EmbeddingClient(fetcher).embed(createDefaultEmbeddingPreset(), input)).toEqual(input.map(text => [Number(text)]));
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([6, 6, 1]);
  });
  it('recursively splits batches on fetch TypeError and recovers all vectors in order', async () => {
    const sizes: number[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      sizes.push(input.length);
      if (input.length > 2) throw new TypeError('Failed to fetch');
      return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
    });
    expect(await new EmbeddingClient(fetcher).embed(createDefaultEmbeddingPreset(), ['0', '1', '2', '3', '4', '5'])).toEqual([[0], [1], [2], [3], [4], [5]]);
    expect(sizes).toEqual([6, 3, 3, 2, 1, 2, 1]);
  });
  it('splits batches on cross-realm fetch TypeError and recovers vectors in order', async () => {
    const { runInNewContext } = await vi.importActual<{ runInNewContext(source: string): unknown }>('node:vm');
    const error = runInNewContext('new TypeError("Failed to fetch")');
    expect(error).not.toBeInstanceOf(TypeError);
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      if (input.length > 1) throw error;
      return Response.json({ data: [{ index: 0, embedding: [Number(input[0])] }] });
    });
    expect(await new EmbeddingClient(fetcher).embed(createDefaultEmbeddingPreset(), ['1', '2'])).toEqual([[1], [2]]);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input)).toEqual([['1', '2'], ['1'], ['2']]);
  });
  it('rejects invalid URLs before fetching without splitting or retrying', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const logger = new DevLogger();
    const log = vi.spyOn(logger, 'log');
    const client = new EmbeddingClient(fetcher, logger);
    await expect(client.embed({ ...createDefaultEmbeddingPreset(), baseUrl: 'http://[' }, ['a', 'b'])).rejects.toThrow('Invalid URL');
    expect(fetcher).not.toHaveBeenCalled();
    expect(log.mock.calls.some(([level]) => level === 'warn')).toBe(false);
  });
  it.each(['split', 'concurrent'])('rejects inconsistent vector dimensions across %s batches', async mode => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      if (mode === 'split' && input.length > 1) return new Response('Gateway Timeout', { status: 504 });
      return Response.json({ data: input.map((text, index) => ({ index, embedding: text === 'b' ? [2, 3] : [1] })) });
    });
    const input = mode === 'split' ? ['a', 'b'] : [...Array<string>(6).fill('a'), 'b'];
    await expect(new EmbeddingClient(fetcher).embed(createDefaultEmbeddingPreset(), input)).rejects.toThrow('Embedding 分批返回维度不一致');
    expect(fetcher).toHaveBeenCalledTimes(mode === 'split' ? 3 : 2);
  });
  it('retries a single fetch TypeError once and stops on repeated failure', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1] }] }));
    const client = new EmbeddingClient(fetcher);
    expect(await client.embed(createDefaultEmbeddingPreset(), ['a'])).toEqual([[1]]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockReset().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(client.embed(createDefaultEmbeddingPreset(), ['a'])).rejects.toThrow('Failed to fetch');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each(['abort', 'dispose'])('does not retry fetch TypeError after %s', async action => {
    const abort = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async () => {
      if (action === 'abort') abort.abort();
      else client.dispose();
      throw new TypeError('Failed to fetch');
    });
    const client = new EmbeddingClient(fetcher);
    await expect(client.embed(createDefaultEmbeddingPreset(), ['a', 'b'], abort.signal)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('supports batched input, dimension overrides, exclusions and ordered output', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }));
    const preset = { ...createDefaultEmbeddingPreset(), dimensions: 2, excludedParams: 'model' };
    expect(await new EmbeddingClient(fetcher).embed(preset, ['a', 'b'])).toEqual([[1, 0], [0, 1]]);
    expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ input: ['a', 'b'], dimensions: 2 });
  });
  it('rejects malformed vectors and reports model/test results', async () => {
    const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: 'embed' }] }) : Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
    const client = new EmbeddingClient(fetcher);
    expect(await client.fetchModels(createDefaultEmbeddingPreset())).toEqual(['embed']);
    expect(await client.testPreset(createDefaultEmbeddingPreset())).toMatchObject({ ok: true, dimensions: 3 });
    await expect(client.embed(createDefaultEmbeddingPreset(), ['a', 'b'])).rejects.toThrow('格式或维度');
  });
  it('splits embedding batch in half on HTTP 504 gateway timeout and preserves vector ordering', async () => {
    const seenSizes: number[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      seenSizes.push(input.length);
      if (input.length >= 4) return new Response('504 Gateway Timeout', { status: 504 });
      return Response.json({ data: input.map((text, index) => ({ index, embedding: [text.charCodeAt(0), index] })) });
    });
    const vectors = await new EmbeddingClient(fetcher).embed(createDefaultEmbeddingPreset(), ['a', 'b', 'c', 'd']);
    expect(seenSizes).toEqual([4, 2, 2]);
    expect(vectors).toEqual([[97, 0], [98, 1], [99, 0], [100, 1]]);
  });
  it('does not retry embedding batch when explicitly cancelled via AbortSignal', async () => {
    const abort = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async () => {
      abort.abort();
      return new Response('504 Gateway Timeout', { status: 504 });
    });
    await expect(new EmbeddingClient(fetcher).embed(createDefaultEmbeddingPreset(), ['a', 'b'], abort.signal)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

it('parses SSE lone CR, CRCR, CRLF and split CRLF line endings', async () => {
  const { readSse } = await import('../src/core/llmClient');
  const chunks = ['data: {"choices":[{"delta":{"content":"甲"}}]}\r', '\r', 'data: {"choices":[{"delta":{"content":"乙"}}]}\r', '\n\r', '\n', 'data: {"choices":[{"delta":{"content":"丙"}}]}\n\n', 'data: [DONE]\r\r'];
  const stream = new ReadableStream({ start(controller) { for (const text of chunks) controller.enqueue(new TextEncoder().encode(text)); controller.close(); } });
  expect(await readSse(new Response(stream))).toBe('甲乙丙');
});

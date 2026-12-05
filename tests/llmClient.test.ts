import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLlmPayload, EmbeddingClient, excludeParams, LlmClient, readSse } from '../src/core/llmClient';
import { createDefaultEmbeddingPreset, createDefaultLlmPreset, THINKING_EFFORT_OPTIONS } from '../src/types/settings';
import { HostBridge } from '../src/st/hostBridge';
const messages = [{ role: 'user' as const, content: 'Return JSON' }];
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DevLogger, redact, redactText, registerSecrets } from '../src/core/devLogger';
import { LlmClient, EmbeddingClient } from '../src/core/llmClient';
import { HostBridge } from '../src/st/hostBridge';
import { Extractor } from '../src/core/extractor';
import { projectGraph } from '../src/core/ledger';
import { createDefaultLlmPreset, createDefaultEmbeddingPreset } from '../src/types/settings';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('redacts a JSON credential with a newline before the colon inside thinking', () => {
  const raw = '<think>{"apiKey"\n: "TEST_PRIVATE", "status":"ok"}</think>';
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'llm', raw);
  for (const output of [logger.exportText(), logger.exportJson()]) {
    expect(output).not.toContain('TEST_PRIVATE');
    expect(output).toContain('status');
    expect(output).toContain('ok');
    expect(output).toContain('[REDACTED]');
  }
});

it('redacts an unquoted credential after a newline', () => {
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'runtime', 'apiKey=\n TEST_PRIVATE');
  for (const output of [logger.exportText(), logger.exportJson()]) {
    expect(output).not.toContain('TEST_PRIVATE');
    expect(output).toContain('[REDACTED]');
  }
});

it('redacts a quoted JSON credential after a newline inside thinking', () => {
  const raw = '<think>{"apiKey":\n  "TEST_PRIVATE", "status":"ok"}</think>';
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'llm', raw);
  for (const output of [redactText(raw), logger.exportText(), JSON.parse(logger.exportJson())[0].message]) {
    expect(output).not.toContain('TEST_PRIVATE');
    expect(output).toContain('"status":"ok"');
    expect(output).toContain('[REDACTED]');
  }
  expect(logger.exportJson()).not.toContain('TEST_PRIVATE');
});

it('redacts a credential with a newline inside its quoted value', () => {
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'runtime', 'apiKey="\n  TEST_PRIVATE"\nstatus=ok');
  for (const output of [logger.exportText(), logger.exportJson()]) {
    expect(output).not.toContain('TEST_PRIVATE');
    expect(output).toContain('status=ok');
    expect(output).toContain('[REDACTED]');
  }
  expect(logger.getEntries()[0].message).toBe('apiKey=[REDACTED]\nstatus=ok');
});

it('redacts unclosed quoted credentials without leaking credentials on the next line', () => {
  const raw = 'apiKey="broken\nauthorization="SECOND_PRIVATE"';
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'runtime', raw);
  for (const output of [redactText(raw), logger.exportText(), logger.exportJson()]) {
    expect(output).not.toContain('broken');
    expect(output).not.toContain('SECOND_PRIVATE');
  }
});

it('redacts an unclosed quoted credential starting on the next line while preserving the following field', () => {
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'runtime', 'apiKey="\n  TEST_PRIVATE\nstatus=ok');
  for (const output of [logger.exportText(), logger.exportJson()]) {
    expect(output).not.toContain('TEST_PRIVATE');
    expect(output).toContain('status=ok');
    expect(output).toContain('[REDACTED]');
  }
});

it('redacts a multiline quoted credential followed by another sensitive field inside the value', () => {
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'runtime', 'apiKey="\n  TEST_PRIVATE authorization=value"\nstatus=ok');
  for (const output of [logger.exportText(), logger.exportJson()]) {
    expect(output).not.toContain('TEST_PRIVATE');
    expect(output).not.toContain('value');
    expect(output).toContain('status=ok');
    expect(output).toContain('[REDACTED]');
  }
});

it('redacts an entire closed multiline credential containing a sensitive assignment and comma', () => {
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'runtime', 'apiKey="\n  TEST_PRIVATE authorization=value,TAIL_PRIVATE"\nstatus=ok');
  for (const output of [logger.exportText(), logger.exportJson()]) {
    expect(output).not.toContain('TEST_PRIVATE');
    expect(output).not.toContain('value');
    expect(output).not.toContain('TAIL_PRIVATE');
    expect(output).toContain('status=ok');
  }
  expect(logger.getEntries()[0].message).toBe('apiKey=[REDACTED]\nstatus=ok');
});

it('redacts an unclosed credential followed by a quoted sensitive key on the next line', () => {
  const logger = new DevLogger({ mirrorToConsole: false });
  logger.log('info', 'runtime', 'apiKey="broken\n"authorization": "SECOND_PRIVATE"');
  for (const output of [logger.exportText(), logger.exportJson()]) {
    expect(output).not.toContain('broken');
    expect(output).not.toContain('SECOND_PRIVATE');
  }
});

it('preserves the next line after an empty unquoted credential', () => {
  expect(redactText('apiKey=\nstatus=ok')).toBe('apiKey=\nstatus=ok');
  expect(redactText('apiKey=\n"authorization": "SECOND_PRIVATE"')).not.toContain('SECOND_PRIVATE');
  expect(redactText('apiKey=, ok=1; authorization=secret')).toBe('apiKey=, ok=1; authorization=[REDACTED]');
});

describe('structured developer logger', () => {
  it('recursively redacts sensitive keys, embedded JSON, headers, Bearer and query strings before every output', async () => {
    const logger = new DevLogger({ mirrorToConsole: true }); const mirrored = vi.spyOn(console, 'error').mockImplementation(() => undefined); const received = vi.fn(); logger.subscribe(received);
    const secretValues = ['api-secret', 'snake-secret', 'auth-secret', 'header-secret', 'bearer-secret', 'query-secret', 'second-secret', 'json-secret', 'basic-secret', 'escaped-secret'];
    const detail = { apiKey: secretValues[0], nested: [{ api_key: secretValues[1], AUTHORIZATION: secretValues[2], 'x-api-key': secretValues[3], text: `Bearer ${secretValues[4]} https://test.invalid/?key=${secretValues[5]}&key=${secretValues[6]}&mode=ok` }], json: JSON.stringify({ apiKey: secretValues[7] }), error: new Error(`Authorization: Basic ${secretValues[8]}`), escaped: 'apiKey="escaped-secret\\"suffix"' };
    logger.log('error', 'llm', 'api_key=message-secret', detail);
    await Promise.resolve();
    const entry = logger.getEntries()[0];
    expect(entry.detail).toMatchObject({ apiKey: '[REDACTED]', nested: [{ api_key: '[REDACTED]', AUTHORIZATION: '[REDACTED]', 'x-api-key': '[REDACTED]' }], error: { name: 'Error', stack: expect.any(String) } });
    expect(entry.message).toBe('api_key=[REDACTED]');
    for (const output of [logger.exportText(), logger.exportJson(), JSON.stringify(received.mock.calls), JSON.stringify(mirrored.mock.calls)]) {
      for (const value of [...secretValues, 'message-secret', 'suffix']) expect(output).not.toContain(value);
      expect(output).toContain('[REDACTED]');
    }
    expect(mirrored.mock.calls[0][0]).toBe('[ChronoWeave][llm]');
    expect(detail.apiKey).toBe('api-secret');
  });

  it('bounds the ring, filters debug, applies config immediately, and notifies on clear', () => {
    const logger = new DevLogger({ mirrorToConsole: false, debugLogging: false, maxLogEntries: 3 }); const listener = vi.fn(); const off = logger.subscribe(listener);
    logger.log('debug', 'runtime', 'filtered'); expect(logger.getEntries()).toEqual([]);
    for (let i = 0; i < 5; i++) logger.log('info', 'runtime', `item-${i}`);
    expect(logger.getEntries().map(entry => entry.message)).toEqual(['item-2', 'item-3', 'item-4']);
    logger.configure({ mirrorToConsole: false, debugLogging: true, maxLogEntries: 2 }); logger.log('debug', 'runtime', 'visible');
    expect(logger.getEntries().map(entry => entry.message)).toEqual(['item-4', 'visible']); expect(new Set(logger.getEntries().map(entry => entry.id)).size).toBe(2);
    const external = logger.getEntries(); expect(() => { external[0].message = 'mutated'; }).toThrow(TypeError); expect(logger.exportText()).not.toContain('mutated');
    logger.clear(); expect(listener).toHaveBeenLastCalledWith([]); expect(logger.exportText()).toBe(''); expect(logger.exportJson()).toBe('[]'); off(); const count = listener.mock.calls.length;
    logger.log('warn', 'runtime', 'detached'); expect(listener).toHaveBeenCalledTimes(count);
  });

  it('defaults to 500 entries and safely redacts cyclic details', () => {
    const logger = new DevLogger({ mirrorToConsole: false }); for (let i = 0; i < 501; i++) logger.log('info', 'host', `${i}`);
    expect(logger.getEntries()).toHaveLength(500); expect(logger.getEntries()[0].message).toBe('1');
    const cyclic: Record<string, unknown> = { authorization: 'never-expose' }; cyclic.self = cyclic;
    expect(redact(cyclic)).toEqual({ authorization: '[REDACTED]', self: '[Circular]' });
  });
});

describe('request and extraction diagnostics', () => {
  it.each(['openai', 'gemini', 'anthropic', 'st_profile'] as const)('logs %s channel/model/options/status/duration/response length without credentials', async protocol => {
    const logger = new DevLogger({ mirrorToConsole: false });
    const preset = { ...createDefaultLlmPreset(), name: 'review channel', protocol, apiKey: 'actual-private-key', stream: false, thinkingEffort: 'high' as const, maxTokens: 4096, excludedParams: 'temperature', stProfileId: 'profile' };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(protocol === 'gemini' ? { candidates: [{ content: { parts: [{ text: 'OK' }] } }] } : protocol === 'anthropic' ? { content: [{ type: 'text', text: 'OK' }] } : { choices: [{ message: { content: 'OK' } }] }));
    vi.stubGlobal('SillyTavern', { getContext: () => ({ ConnectionManagerRequestService: { sendRequest: async () => 'OK' } }) });
    expect(await new LlmClient(new HostBridge(), fetcher, logger).complete(preset, [{ role: 'user', content: 'do not log prose' }])).toBe('OK');
    const entries = logger.getEntries(); expect(entries[0]).toMatchObject({ scope: 'llm', detail: { channel: 'review channel', protocol, model: preset.model, stream: false, thinkingEffort: 'high', excludedParams: 'temperature' } });
    expect(entries.at(-1)).toMatchObject({ message: 'LLM 请求完成', detail: { durationMs: expect.any(Number), responseLength: 2, ...(protocol === 'st_profile' ? {} : { httpStatus: 200 }) } });
    expect(logger.exportJson()).not.toContain('actual-private-key'); expect(logger.exportText()).not.toContain('do not log prose');
  });

  it.each([
    ['http', () => new Response('Authorization: Bearer response-secret', { status: 401 })],
    ['json', () => new Response('not JSON', { headers: { 'content-type': 'application/json' } })],
    ['sse', () => new Response('data: malformed\n\n', { headers: { 'content-type': 'text/event-stream' } })],
  ] as const)('logs %s failures with stage/status/stack and keeps error credentials out of logs', async (phase, response) => {
    const logger = new DevLogger({ mirrorToConsole: false }); const client = new LlmClient(new HostBridge(), vi.fn(async () => response()), logger);
    await expect(client.complete({ ...createDefaultLlmPreset(), stream: phase !== 'json' }, [{ role: 'user', content: 'x' }])).rejects.toThrow();
    expect(logger.getEntries().at(-1)).toMatchObject({ scope: 'llm', level: 'error', detail: { phase, durationMs: expect.any(Number), httpStatus: phase === 'http' ? 401 : 200, error: { stack: expect.any(String) } } });
    expect(logger.exportJson()).not.toContain('response-secret');
  });

  it('records stream-to-JSON fallback and Embedding response metadata and malformed JSON', async () => {
    const logger = new DevLogger({ mirrorToConsole: false, debugLogging: true });
    const llm = new LlmClient(new HostBridge(), vi.fn(async () => Response.json({ choices: [{ message: { content: 'ok' } }] })), logger);
    await llm.complete(createDefaultLlmPreset(), [{ role: 'user', content: 'x' }]); expect(logger.getEntries()).toContainEqual(expect.objectContaining({ level: 'warn', scope: 'llm' }));
    const embed = new EmbeddingClient(vi.fn(async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] })), logger);
    await embed.embed(createDefaultEmbeddingPreset(), ['x']); expect(logger.getEntries()).toContainEqual(expect.objectContaining({ scope: 'embed', detail: expect.objectContaining({ httpStatus: 200, responseLength: expect.any(Number) }) }));
    expect(logger.getEntries().at(-1)).toMatchObject({ message: 'Embedding 请求完成', detail: { channel: '默认 Embedding 渠道', model: 'text-embedding-3-small', durationMs: expect.any(Number), vectors: 1, dimensions: 2 } });
    const broken = new EmbeddingClient(vi.fn(async () => new Response('invalid')), logger); await expect(broken.embed(createDefaultEmbeddingPreset(), ['x'])).rejects.toThrow(); expect(logger.getEntries().at(-1)).toMatchObject({ level: 'error', scope: 'embed', detail: { httpStatus: 200, error: { stack: expect.any(String) } } });
  });

  it('records extraction input counts and one-to-one ID-match counts', async () => {
    const logger = new DevLogger({ mirrorToConsole: false, debugLogging: true });
    const response = JSON.stringify({ entities: [], events: [{ id: 'event', atom: 'Bell before alarm', modality: 'FACT', actorIds: [], targetIds: [], verbatimQuotes: ['Bell'] }], edges: [] });
    const llm = new LlmClient(new HostBridge(), vi.fn(async () => Response.json({ choices: [{ message: { content: response } }] })), logger);
    const extractor = new Extractor(llm, new EmbeddingClient(undefined, logger), logger);
    const input = { chatId: 'a', floorId: 0, swipeId: 0, cleanedProse: 'Bell before alarm', previousProse: ['previous'], mvuSnapshot: null, graph: projectGraph('a', [], []), role: 'assistant' as const, speaker: '' };
    const first = await extractor.extract(input, { ...createDefaultLlmPreset(), stream: false }); await extractor.extract({ ...input, previousDelta: first }, { ...createDefaultLlmPreset(), stream: false });
    expect(logger.getEntries()).toContainEqual(expect.objectContaining({ scope: 'extract', detail: expect.objectContaining({ cleanedChars: 17, contextEntities: 0, historicalEvents: 0, previousFloors: 1 }) }));
    expect(logger.getEntries().at(-1)).toMatchObject({ scope: 'extract', detail: { entities: 0, events: 1, edges: 0, quotes: 1, spans: 1, matchedEvents: 1, newEvents: 0, matchedEdges: 0 } });
  });
});

it('redacts credentials inside multiply serialized JSON in both messages and detail strings', () => {
  const logger = new DevLogger({ mirrorToConsole: false });
  const nested = JSON.stringify({ payload: JSON.stringify({ apiKey: 'escaped-private-key', authorization: 'Basic escaped-authorization', inner: [{ api_key: 'inner-private-key' }] }) });
  logger.log('warn', 'llm', nested, { nested });
  for (const output of [logger.exportJson(), logger.exportText()]) { expect(output).toContain('[REDACTED]'); expect(output).not.toMatch(/escaped-private-key|escaped-authorization|inner-private-key/); }
});

it('logs model-list HTTP status/response size and extraction JSON validation errors', async () => {
  const logger = new DevLogger({ mirrorToConsole: false });
  const llm = new LlmClient(new HostBridge(), vi.fn(async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: 'a' }] }) : Response.json({ choices: [{ message: { content: 'not JSON' } }] })), logger);
  await llm.fetchModels(createDefaultLlmPreset()); expect(logger.getEntries().at(-1)).toMatchObject({ scope: 'llm', detail: { httpStatus: 200, responseLength: expect.any(Number), durationMs: expect.any(Number), models: 1 } });
  const extractor = new Extractor(llm, new EmbeddingClient(undefined, logger), logger);
  await expect(extractor.extract({ chatId: 'a', floorId: 0, swipeId: 0, cleanedProse: 'x', previousProse: [], mvuSnapshot: null, graph: projectGraph('a', [], []), role: 'user', speaker: '' }, { ...createDefaultLlmPreset(), stream: false })).rejects.toThrow('JSON');
  expect(logger.getEntries().at(-1)).toMatchObject({ level: 'error', scope: 'extract', message: '抽取 JSON 校验失败', detail: { floorId: 0, responseLength: 8, error: { stack: expect.any(String) } } });
});

it('redacts registered literal keys and common provider errors, including keys without a known prefix', async () => {
  const literal = 'private.literal+$key/with:punctuation';
  registerSecrets([literal, '', '   ']);
  const plain = 'Incorrect API key provided: unknown-value. sk-123456secret AIza1234567890secret key-abcdefsecret';
  const logger = new DevLogger({ mirrorToConsole: false });
  const preset = { ...createDefaultLlmPreset(), apiKey: literal, stream: false };
  const client = new LlmClient(new HostBridge(), vi.fn(async () => new Response(`${literal} ${plain} Bearer other-credential`, { status: 401 })), logger);
  let failure = '';
  try { await client.complete(preset, [{ role: 'user', content: 'x' }]); }
  catch (error) { failure = String(error); }
  expect(failure).toContain('HTTP 401'); expect(failure).toContain('[REDACTED]');
  for (const output of [failure, logger.exportJson(), redactText(`${literal} ${literal} ${plain}`)]) {
    expect(output).not.toMatch(/private\.literal|unknown-value|sk-123456secret|AIza1234567890secret|key-abcdefsecret|other-credential/);
  }
  // Redact before applying the response-size limit, so a key cannot be partially persisted.
  const longKey = 'credential-' + 'z'.repeat(600);
  const longClient = new LlmClient(new HostBridge(), vi.fn(async () => new Response(longKey, { status: 401 })), logger);
  await expect(longClient.complete({ ...preset, apiKey: longKey }, [])).rejects.toThrow('API HTTP 401: [REDACTED]');
});

it('redacts literal, JSON-escaped and URL-encoded keys from HTTP 401 errors and logs', async () => {
  const secret = 'opaque\\"credential/+with?punctuation';
  const escaped = JSON.stringify(secret).slice(1, -1), encoded = encodeURIComponent(secret);
  registerSecrets([secret]);
  expect(redactText(`${secret} ${escaped} ${encoded}`)).toBe('[REDACTED] [REDACTED] [REDACTED]');
  const body = JSON.stringify({ error: { message: `Rejected ${secret}; encoded ${encoded}` } });
  const logger = new DevLogger({ mirrorToConsole: false });
  const client = new LlmClient(new HostBridge(), vi.fn(async () => new Response(body, { status: 401 })), logger);
  const preset = { ...createDefaultLlmPreset(), apiKey: secret, stream: false };
  await expect(client.complete(preset, [])).rejects.toThrow(`API HTTP 401: ${redactText(body)}`);
  const result = await client.testPreset(preset);
  expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('[REDACTED]') });
  for (const output of [result.detail, logger.exportJson(), logger.exportText()]) expect(output).not.toContain('credential');
});

it('isolates throwing subscribers and console methods throughout a real LLM request', async () => {
  const logger = new DevLogger({ mirrorToConsole: true });
  const broken = vi.fn(() => { throw new Error('diagnostic subscriber failed'); });
  const healthy = vi.fn();
  expect(() => logger.subscribe(broken)).not.toThrow(); logger.subscribe(healthy);
  vi.spyOn(console, 'info').mockImplementation(() => { throw new Error('console failed'); });
  const fetcher = vi.fn(async () => Response.json({ choices: [{ message: { content: 'OK' } }] }));
  await expect(new LlmClient(new HostBridge(), fetcher, logger).complete({ ...createDefaultLlmPreset(), stream: false }, [])).resolves.toBe('OK');
  await Promise.resolve();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(healthy).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ message: 'LLM 请求完成' })]));
  expect(() => logger.clear()).not.toThrow(); expect(healthy).toHaveBeenLastCalledWith([]);
});

it('batches 1500 log writes without cloning the 500-entry buffer and exposes immutable snapshots', async () => {
  const logger = new DevLogger({ mirrorToConsole: false, debugLogging: true });
  const listener = vi.fn(); logger.subscribe(listener);
  const clone = vi.spyOn(globalThis, 'structuredClone');
  const started = performance.now();
  for (let i = 0; i < 1500; i++) logger.log('debug', 'mvu', 'batch', { i, nested: { value: 'x'.repeat(200) } });
  const duration = performance.now() - started;
  expect(clone).not.toHaveBeenCalled(); expect(listener).toHaveBeenCalledTimes(1);
  const snapshot = logger.getEntries(); expect(snapshot).toHaveLength(500);
  expect(Object.isFrozen(snapshot)).toBe(true); expect(Object.isFrozen(snapshot[0].detail)).toBe(true);
  expect(() => { (snapshot[0].detail as any).nested.value = 'modified'; }).toThrow(TypeError);
  await Promise.resolve(); expect(listener).toHaveBeenCalledTimes(2); expect(listener).toHaveBeenLastCalledWith(snapshot);
  logger.log('debug', 'mvu', 'next'); expect(snapshot.at(-1)!.message).toBe('batch');
  expect(duration).toBeLessThan(250);
});

it('redacts URLSearchParams-encoded and JSON slash-escaped registered secrets', () => {
  const secret = 'demo/opaque+token~xyz';
  registerSecrets([secret]);
  const formEncoded = new URLSearchParams({ k: secret }).toString().slice(2);
  const slashEscaped = secret.replace(/\//g, '\\/');
  expect(redactText(`err: ${formEncoded} and ${slashEscaped}`)).toBe('err: [REDACTED] and [REDACTED]');
});

it.each([1, 2, 3])('redacts quoted and trailing-backslash secrets serialized %i times inside thinking', depth => {
  for (const secret of ['foo"suffix', 'bar\\']) {
    let serialized = JSON.stringify({ apiKey: secret, unrelated: 'keep-visible' });
    for (let layer = 1; layer < depth; layer++) serialized = JSON.stringify(serialized);
    const raw = `<think>${serialized}</think>`;
    const logger = new DevLogger({ mirrorToConsole: false });
    logger.log('info', 'llm', raw, { raw });
    for (const output of [redactText(raw), logger.exportText(), logger.exportJson()]) {
      expect(output).not.toMatch(/foo|suffix|bar/);
      expect(output).toContain('[REDACTED]');
      expect(output).toContain('unrelated');
      expect(output).toContain('keep-visible');
    }
  }
});

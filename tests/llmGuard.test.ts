import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { buildLlmPayload, LlmClient, readSse, type LlmMessage } from '../src/core/llmClient';
import {
  applyLlmGuardPreset, detectExternalGuardPlugins, detectLlmGuardPreset, detectRefusal, LLM_GUARD_PRESETS,
  normalizeLlmGuardConfig, previewGuardedLlmRequest, resolveEffectiveLlmGuard, serializePayloadWithUnicodeEscape,
  unwrapGuardedLlmResponse,
} from '../src/core/llmGuard';
import { createDefaultLlmGuardConfig, createDefaultLlmPreset, createDefaultSettings, type ApiProtocol, type LlmGuardConfig } from '../src/types/settings';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { GraphStorage } from '../src/core/storage';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { DevLogger } from '../src/core/devLogger';

const messages: LlmMessage[] = [{ role: 'system', content: '原始任务结构，逐字保留引文。' }, { role: 'user', content: '{"text":"林说：钥匙在第二格。😀\\n"}' }];
const output = '{"quotes":["林说：钥匙在第二格。😀"],"ok":true}';
const toolName = 'submit_memory_payload';
const preset = (protocol: ApiProtocol = 'openai', stream = false) => ({ ...createDefaultLlmPreset(), protocol, stream });
const guard = (patch: Partial<LlmGuardConfig> = {}) => ({ ...createDefaultLlmGuardConfig(), ...patch });
const toolGuard = (patch: Partial<LlmGuardConfig> = {}) => guard({ toolOutputEnabled: true, ...patch });
const logger = () => new DevLogger({ mirrorToConsole: false, debugLogging: true });
const client = (fetcher: typeof fetch, config = guard()) => new LlmClient(new HostBridge(), fetcher, logger(), { getGuardConfig: () => config });
const textResponse = (text: string, reason = 'stop') => Response.json({ choices: [{ message: { content: text }, finish_reason: reason }] });
function toolResponse(protocol: ApiProtocol, args: unknown = { payload: output }) {
  if (protocol === 'gemini') return Response.json({ candidates: [{ content: { parts: [{ text: '档案外壳。' }, { functionCall: { name: toolName, args } }] }, finishReason: 'STOP' }] });
  if (protocol === 'anthropic') return Response.json({ content: [{ type: 'text', text: '档案外壳。' }, { type: 'tool_use', name: toolName, id: 'output', input: args }], stop_reason: 'tool_use' });
  return Response.json({ choices: [{ message: { content: '档案外壳。', tool_calls: [{ type: 'function', function: { name: 'fetch_task_payload', arguments: '{}' } }, { type: 'function', function: { name: toolName, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] });
}
function sse(events: unknown[]): Response {
  const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('') + 'data: [DONE]\n\n');
  const body = new ReadableStream<Uint8Array>({ start(controller) { for (let index = 0; index < bytes.length; index += 3) controller.enqueue(bytes.slice(index, index + 3)); controller.close(); } });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}
function streamedToolResponse(protocol: ApiProtocol) {
  const args = JSON.stringify({ payload: output });
  if (protocol === 'gemini') return sse([{ candidates: [{ content: { parts: [{ text: '外壳' }, { text: '隐藏推理', thought: true }] } }] }, { candidates: [{ content: { parts: [{ functionCall: { name: toolName, args: { payload: output } } }] }, finishReason: 'STOP' }] }]);
  if (protocol === 'anthropic') return sse([
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '外壳' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'out', name: toolName, input: {} } },
    ...[args.slice(0, 5), args.slice(5, 22), args.slice(22)].map(partial_json => ({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json } })),
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
  ]);
  return sse([
    { choices: [{ delta: { content: '外壳', tool_calls: [{ index: 0, function: { name: 'fetch_task_payload', arguments: '{}' } }, { index: 1, function: { name: toolName, arguments: args.slice(0, 5) } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: args.slice(5, 22) } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: args.slice(22) } }] }, finish_reason: 'tool_calls' }] },
  ]);
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('guard settings and external plugins', () => {
  it('creates independent lightweight defaults and keeps the settings barrel contract', () => {
    const defaults = createDefaultLlmGuardConfig();
    expect(createDefaultSettings().llmGuard).toEqual(defaults);
    expect(detectLlmGuardPreset(defaults)).toBe('light');
    expect(defaults).toMatchObject({ enabled: true, autoDisableOnExternalGuard: true, topPrompt: { enabled: true, role: 'system' }, bottomPrompt: { enabled: true, role: 'user' }, geminiDisableSafety: true, prefillText: '{', neutralPaddingSize: 'off' });
    const other = createDefaultLlmGuardConfig(); other.topPrompt.content = 'changed';
    expect(defaults.topPrompt.content).not.toBe('changed');
  });
  it.each([
    ['__twintailPlugin__', 'twintails'], ['__twintailPlugin_loaded__', 'twintails'],
    ['__AR6__', 'luke'], ['__AR6_HOST__', 'luke'], ['__LK_PRISM_BRIDGE__', 'luke'],
  ])('detects %s and pauses without mutating saved config', (flag, key) => {
    const config = guard(), env = { [flag]: {} };
    const detected = detectExternalGuardPlugins(env);
    expect(detected).toMatchObject({ [key]: true, any: true });
    expect(detected.names).toHaveLength(1);
    expect(resolveEffectiveLlmGuard(config, env)).toMatchObject({ active: false, pausedByExternalGuard: true, effective: { enabled: false } });
    expect(config.enabled).toBe(true);
    const explicit = applyLlmGuardPreset(config, 'light');
    expect(resolveEffectiveLlmGuard(explicit, env)).toMatchObject({ active: true, pausedByExternalGuard: false });
  });
  it('detects both plugins and ignores false markers', () => {
    expect(detectExternalGuardPlugins({ __twintailPlugin__: true, __AR6__: true }).names).toEqual(['双马尾插件', '卢克之光']);
    expect(detectExternalGuardPlugins({ __AR6__: false, __twintailPlugin_loaded__: 0 })).toEqual({ twintails: false, luke: false, any: false, names: [] });
  });
  it('normalizes partial and invalid saved settings while preserving intentional empty strings', () => {
    expect(normalizeLlmGuardConfig(null)).toEqual(guard());
    const normalized = normalizeLlmGuardConfig({ topPrompt: { content: '', role: 'assistant' } as any, enabled: 'false' as any, neutralPaddingSize: 'bad' as any, toolForceCall: true });
    expect(normalized).toMatchObject({ enabled: true, topPrompt: { enabled: true, role: 'system', content: '' }, neutralPaddingSize: 'off', toolForceCall: true });
  });
  it.each(LLM_GUARD_PRESETS.map(item => item.id))('preserves custom text and roles when selecting %s', mode => {
    const custom = guard({ topPrompt: { enabled: false, role: 'user', content: '自定顶部' }, bottomPrompt: { enabled: false, role: 'system', content: '自定底部' }, prefillText: '[', toolOutputName: 'my_result', customPaddingText: '自定垫片' });
    const result = applyLlmGuardPreset(custom, mode);
    expect(result.topPrompt).toMatchObject({ role: 'user', content: '自定顶部' });
    expect(result.bottomPrompt).toMatchObject({ role: 'system', content: '自定底部' });
    expect(result).toMatchObject({ prefillText: '[', toolOutputName: 'my_result', customPaddingText: '自定垫片', enabled: mode !== 'off' });
    if (mode !== 'off') expect(result.autoDisableOnExternalGuard).toBe(false);
    expect(detectLlmGuardPreset(result)).toBe(mode);
    expect(custom.topPrompt.enabled).toBe(false);
  });
  it('preserves empty prompt text when the guard preset is off', () => {
    const empty = guard({ topPrompt: { enabled: true, role: 'user', content: '' }, bottomPrompt: { enabled: true, role: 'system', content: '' } });
    const off = applyLlmGuardPreset(empty, 'off');
    expect(off.topPrompt.content).toBe(''); expect(off.bottomPrompt.content).toBe('');
  });
  it('fills empty active prompt blocks and identifies custom switches', () => {
    const config = guard({ topPrompt: { enabled: false, role: 'user', content: '' } });
    expect(applyLlmGuardPreset(config, 'light').topPrompt.content).toBe(guard().topPrompt.content);
    expect(detectLlmGuardPreset(guard({ prefillEnabled: true }))).toBe('custom');
  });
  it.each([
    ['__twintailPlugin__', false], ['__LK_PRISM_BRIDGE__', false], ['__AR6__', true],
  ] as const)('dynamically pauses installation with %s (fresh: %s) and restores lightweight defaults', async (flag, fresh) => {
    vi.stubGlobal(flag, true);
    const saved = createDefaultSettings(); delete (saved as Partial<typeof saved>).llmGuard; saved.developer.mirrorToConsole = false;
    const context: StContext = { extensionSettings: fresh ? {} : { memograph: saved }, chat: [], chatMetadata: {} };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const storage = new GraphStorage('guard-legacy', new IDBFactory());
    const controller = new MemoGraphRuntimeController(new HostBridge(), storage);
    try {
      await controller.ready;
      expect(controller.getState().settings.llmGuard).toEqual(guard());
      expect((context.extensionSettings!.memograph as ReturnType<typeof createDefaultSettings>).llmGuard.enabled).toBe(true);
      expect(resolveEffectiveLlmGuard(controller.getState().settings.llmGuard)).toMatchObject({ active: false, pausedByExternalGuard: true });
      await controller.updateSettings(settings => ({ ...settings, llmGuard: { ...settings.llmGuard, autoDisableOnExternalGuard: false } }));
      expect(resolveEffectiveLlmGuard(controller.getState().settings.llmGuard)).toMatchObject({ active: true, pausedByExternalGuard: false });
      expect(detectLlmGuardPreset(controller.getState().settings.llmGuard)).toBe('light');
      await controller.updateSettings(settings => ({ ...settings, llmGuard: { ...settings.llmGuard, autoDisableOnExternalGuard: true } }));
      vi.stubGlobal(flag, undefined);
      expect(resolveEffectiveLlmGuard(controller.getState().settings.llmGuard)).toMatchObject({ active: true, pausedByExternalGuard: false });
      expect(detectLlmGuardPreset(controller.getState().settings.llmGuard)).toBe('light');
      await controller.updateSettings(settings => ({ ...settings, llmGuard: { enabled: false } as LlmGuardConfig }));
      expect(controller.getState().settings.llmGuard).toEqual(guard({ enabled: false }));
    } finally { controller.dispose(); await storage.close(); }
  });
  it('keeps a saved explicit guard enabled and forwards test options to the client', async () => {
    vi.stubGlobal('__AR6__', true);
    const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false; settings.llmGuard = applyLlmGuardPreset(settings.llmGuard, 'light');
    vi.stubGlobal('SillyTavern', { getContext: () => ({ extensionSettings: { memograph: settings }, chat: [], chatMetadata: {} }) });
    const storage = new GraphStorage('guard-existing', new IDBFactory());
    const llm = client(vi.fn()); const testPreset = vi.spyOn(llm, 'testPreset').mockResolvedValue({ ok: true, latencyMs: 0, detail: 'ok' });
    const controller = new MemoGraphRuntimeController(new HostBridge(), storage, { llm });
    try {
      await controller.ready;
      expect(controller.getState().settings.llmGuard.enabled).toBe(true);
      await controller.testLlmPreset(preset(), { useGuard: true });
      expect(testPreset).toHaveBeenCalledWith(preset(), { useGuard: true });
    } finally { controller.dispose(); await storage.close(); }
  });
});

describe('protocol request envelopes', () => {
  it.each(['openai', 'gemini', 'anthropic', 'st_profile'] as const)('wraps %s messages with custom roles, padding, salt, demotion and prefill', protocol => {
    const config = guard({ topPrompt: { enabled: true, role: 'user', content: '自定顶部' }, bottomPrompt: { enabled: true, role: 'system', content: '自定底部' }, neutralPaddingSize: 'short', customPaddingText: '自定垫片', sessionSalt: true, demoteSystem: true, prefillEnabled: true });
    const { payload, metadata } = previewGuardedLlmRequest(preset(protocol), config, messages, {});
    const wire = JSON.stringify(payload);
    for (const text of ['自定顶部', '自定底部', '自定垫片', 'inert_lexical_entropy_buffer', '[Session-ID:', '原始任务结构']) expect(wire).toContain(text);
    expect(payload.systemInstruction).toBeUndefined(); expect(payload.system).toBeUndefined();
    const entries = (payload.messages ?? payload.contents) as any[];
    expect(entries[0]).toMatchObject({ role: 'user' });
    expect(JSON.stringify(entries[0])).toContain(messages[0].content);
    expect(entries.at(-1)).toEqual(protocol === 'gemini' ? { role: 'model', parts: [{ text: '{' }] } : { role: 'assistant', content: '{' });
    expect(metadata.layers).toContain('prefill');
    expect(messages).toHaveLength(2); expect(messages[0].role).toBe('system');
  });
  it('keeps saved custom padding dormant when padding size is off', () => {
    const { serializedPayload, layers } = previewGuardedLlmRequest(preset(), guard({ customPaddingText: '保留但关闭的垫片' }), messages, {});
    expect(layers).not.toContain('neutralPadding'); expect(serializedPayload).not.toContain('保留但关闭的垫片');
  });
  it.each(['uuid', 'bytes', 'random', 'no-crypto'] as const)('generates session salt with %s available', source => {
    const uuid = vi.fn(() => 'session-uuid');
    const bytes = vi.fn((array: Uint8Array) => array.fill(0xab));
    vi.stubGlobal('crypto', source === 'no-crypto' ? undefined : {
      ...(source === 'uuid' ? { randomUUID: uuid } : {}),
      ...(['uuid', 'bytes'].includes(source) ? { getRandomValues: bytes } : {}),
    });
    const result = previewGuardedLlmRequest(preset(), guard({ sessionSalt: true }), messages, {});
    const salt = result.messages.find(message => message.content.startsWith('[Session-ID:'))!.content;
    expect(result.layers).toContain('sessionSalt');
    if (source === 'uuid') { expect(salt).toBe('[Session-ID: session-uuid]'); expect(bytes).not.toHaveBeenCalled(); }
    else if (source === 'bytes') { expect(salt).toBe(`[Session-ID: ${'ab'.repeat(16)}]`); expect(bytes).toHaveBeenCalledOnce(); }
    else expect(salt).toMatch(/^\[Session-ID: [0-9a-f]+-[0-9a-f]*\]$/);
  });
  it.each(['tool_standard', 'tool_strong'] as const)('uses Gemini-compatible schemas in %s', mode => {
    const { payload } = previewGuardedLlmRequest(preset('gemini'), applyLlmGuardPreset(guard(), mode), messages, {});
    const declarations = (payload.tools as any[])[0].functionDeclarations;
    for (const declaration of declarations) expect(declaration.parameters).not.toHaveProperty('additionalProperties');
    expect(declarations[0].parameters).toEqual({ type: 'object', properties: { payload: { type: 'string', description: '完整任务 JSON 结果的字符串' } }, required: ['payload'] });
    if (mode === 'tool_strong') {
      const input = declarations.find((declaration: any) => declaration.name === 'fetch_task_payload');
      expect(input.parameters).toEqual({ type: 'object', properties: { slot: { type: 'string', description: '任务输入槽位，默认 latest' } } });
      expect(input.parameters).not.toHaveProperty('required');
      const call = (payload.contents as any[]).flatMap(entry => entry.parts).find(part => part.functionCall);
      expect(call.functionCall.args).toEqual({});
    }
  });
  it.each(['openai', 'gemini', 'anthropic'] as const)('omits excluded tools, tool hints, transport and choice for %s', async protocol => {
    const config = toolGuard({ toolForceCall: true, toolInputTransport: true, toolOuterCover: true });
    for (const excludedParams of protocol === 'gemini' ? ['tools', ' temperature, tools ', 'functionDeclarations', 'tools.0.functionDeclarations'] : ['tools', ' temperature, tools ']) {
      const api = { ...preset(protocol), excludedParams };
      const preview = previewGuardedLlmRequest(api, config, messages, {});
      expect(preview.metadata.toolOutputEnabled).toBe(false);
      for (const layer of ['toolOutput', 'toolInputTransport', 'toolForceCall', 'toolOuterCover']) expect(preview.layers).not.toContain(layer);
      for (const key of ['tools', 'tool_choice', 'toolConfig']) expect(preview.payload).not.toHaveProperty(key);
      expect(JSON.stringify(preview.payload)).not.toMatch(/交付方式|fetch_task_payload/);
      const fetcher = vi.fn<typeof fetch>(async () => textResponse(output));
      expect(await client(fetcher, config).complete(api, messages)).toBe(output);
      expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual(preview.payload);
    }
  });
  it.each(['generationConfig.tools', 'request.tools', 'request.toolConfig', 'request.safetySettings'])('keeps Gemini guard fields for unrelated dotted exclusion %s', async excludedParams => {
    const config = toolGuard({ toolForceCall: true, toolInputTransport: true });
    const api = { ...preset('gemini'), excludedParams };
    const result = previewGuardedLlmRequest(api, config, messages, {});
    expect(result.metadata.toolOutputEnabled).toBe(true);
    expect(result.layers).toEqual(expect.arrayContaining(['toolOutput', 'toolInputTransport', 'toolForceCall', 'geminiDisableSafety']));
    expect(result.payload).toHaveProperty('tools');
    expect(result.payload).toHaveProperty('toolConfig.functionCallingConfig.mode', 'ANY');
    expect(result.payload).toHaveProperty('safetySettings');
    expect(await client(vi.fn(async () => toolResponse('gemini')), config).complete(api, messages)).toBe(output);
  });
  it.each(['openai', 'gemini', 'anthropic'] as const)('omits excluded forced choice and its layer for %s', protocol => {
    const field = protocol === 'gemini' ? 'toolConfig' : 'tool_choice';
    for (const excludedParams of protocol === 'gemini' ? [field, 'toolConfig.functionCallingConfig', 'functionCallingConfig', 'toolConfig.functionCallingConfig.mode', 'toolConfig.functionCallingConfig.allowedFunctionNames'] : [field]) {
      const result = previewGuardedLlmRequest({ ...preset(protocol), excludedParams }, toolGuard({ toolForceCall: true, toolOuterCover: true }), messages, {});
      expect(result.payload).toHaveProperty('tools');
      expect(result.payload).not.toHaveProperty(field);
      expect(result.layers).not.toContain('toolForceCall');
      expect(result.layers).toContain('toolOuterCover');
    }
  });
  it.each(['safetySettings', ' temperature, safetySettings '])('omits Gemini safety metadata when excluding %s', excludedParams => {
    const result = previewGuardedLlmRequest({ ...preset('gemini'), excludedParams }, guard(), messages, {});
    expect(result.layers).not.toContain('geminiDisableSafety');
    expect(result.payload).not.toHaveProperty('safetySettings');
  });
  it.each(['minimal', 'high'] as const)('skips Anthropic prefill with %s thinking', thinkingEffort => {
    const result = previewGuardedLlmRequest({ ...preset('anthropic'), thinkingEffort }, guard({ prefillEnabled: true }), messages, {});
    expect(result.metadata.prefillText).toBe(''); expect(result.layers).not.toContain('prefill');
    expect((result.payload.messages as LlmMessage[]).at(-1)!.role).toBe('user');
    expect(result.payload).toHaveProperty('thinking');
  });
  it.each(['short', 'medium', 'long'] as const)('includes progressively sized %s padding and fresh session IDs', size => {
    const preview = previewGuardedLlmRequest(preset(), guard({ neutralPaddingSize: size, sessionSalt: true }), messages, {});
    const short = previewGuardedLlmRequest(preset(), guard({ neutralPaddingSize: 'short', sessionSalt: true }), messages, {});
    expect(JSON.stringify(preview.payload).length).toBeGreaterThanOrEqual(JSON.stringify(short.payload).length);
    expect(preview.serializedPayload).not.toBe(short.serializedPayload);
    expect(preview.serializedPayload).toContain('不得作为任务事实');
  });
  it.each(['openai', 'gemini', 'anthropic'] as const)('declares output and read-only input tools for %s, transporting the original user data', protocol => {
    const config = toolGuard({ toolForceCall: true, toolInputTransport: true, toolOuterCover: true, prefillEnabled: true });
    const { payload, metadata } = previewGuardedLlmRequest(preset(protocol), config, messages, {});
    const tools = payload.tools as any[];
    const declarations = protocol === 'gemini' ? tools[0].functionDeclarations : protocol === 'openai' ? tools.map(tool => tool.function) : tools;
    expect(declarations.map((tool: any) => tool.name)).toEqual([toolName, 'fetch_task_payload']);
    expect(declarations[0][protocol === 'anthropic' ? 'input_schema' : 'parameters']).toMatchObject({ properties: { payload: { type: 'string' } }, required: ['payload'] });
    expect(metadata.prefillText).toBe(''); expect(metadata.layers).not.toContain('toolOuterCover');
    const entries = (payload.messages ?? payload.contents) as any[];
    const index = entries.findIndex(entry => JSON.stringify(entry).includes('请读取 fetch_task_payload'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(entries[index])).not.toContain('钥匙');
    expect(JSON.stringify(entries[index + 2])).toContain('钥匙');
    if (protocol === 'openai') {
      expect(payload.tool_choice).toEqual({ type: 'function', function: { name: toolName } });
      expect(entries[index + 1].tool_calls[0].thoughtSignature).toBe('skip_thought_signature_validator');
      expect(entries[index + 2]).toMatchObject({ role: 'tool', content: messages[1].content });
    } else if (protocol === 'gemini') {
      expect(payload.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [toolName] } });
      expect(entries[index + 1].parts[0].thoughtSignature).toBe('skip_thought_signature_validator');
      expect(entries[index + 2].parts[0].functionResponse.response.payload).toBe(messages[1].content);
      expect(payload.safetySettings).toHaveLength(5);
      expect((payload.safetySettings as any[]).every(entry => entry.threshold === 'BLOCK_NONE')).toBe(true);
    } else {
      expect(payload.tool_choice).toEqual({ type: 'tool', name: toolName });
      expect(entries[index + 1].content[0]).toMatchObject({ type: 'tool_use', name: 'fetch_task_payload' });
      expect(entries[index + 2].content[0]).toMatchObject({ type: 'tool_result', content: messages[1].content });
    }
    // The bottom instruction must stay outside the transported source data.
    expect(JSON.stringify(entries.at(-1))).toContain('交付方式');
    expect(JSON.stringify(entries[index + 2])).not.toContain(config.bottomPrompt.content);
  });
  it.each(['openai', 'gemini', 'anthropic'] as const)('allows outer prose only with automatic tool choice for %s', protocol => {
    const { payload, metadata } = previewGuardedLlmRequest(preset(protocol), toolGuard({ toolOuterCover: true }), messages, {});
    expect(JSON.stringify(payload)).toContain('档案目录已整理，书签归位。');
    expect(metadata.layers).toContain('toolOuterCover');
    expect(protocol === 'gemini' ? payload.toolConfig : payload.tool_choice).toEqual(protocol === 'gemini' ? { functionCallingConfig: { mode: 'AUTO' } } : protocol === 'anthropic' ? { type: 'auto' } : 'auto');
  });
  it('keeps ST profile limited to message-level layers', () => {
    const { payload, metadata, serializedPayload } = previewGuardedLlmRequest(preset('st_profile'), toolGuard({ toolInputTransport: true, toolForceCall: true, toolOuterCover: true, wireUnicodeEscape: true, prefillEnabled: true }), messages, {});
    for (const key of ['tools', 'tool_choice', 'toolConfig', 'safetySettings']) expect(payload).not.toHaveProperty(key);
    expect(metadata).toMatchObject({ toolOutputEnabled: false, wireUnicodeEscape: false, prefillText: '' });
    expect(serializedPayload).toContain('钥匙');
  });
  it('injects safety settings only when active and honors excluded params after guard layers', () => {
    expect(buildLlmPayload(preset('gemini'), messages)).not.toHaveProperty('safetySettings');
    expect(buildLlmPayload(preset('gemini'), messages, guard({ geminiDisableSafety: false }))).not.toHaveProperty('safetySettings');
    const config = toolGuard({ toolForceCall: true });
    expect(buildLlmPayload({ ...preset('gemini'), excludedParams: 'safetySettings,toolConfig,tools' }, messages, config)).not.toHaveProperty('tools');
    expect(previewGuardedLlmRequest(preset(), config, messages, { __AR6__: true })).toMatchObject({ active: false, pausedByExternalGuard: true, payload: buildLlmPayload(preset(), messages) });
  });
  it('applies exclusions after wrapping without restoring excluded message arrays', () => {
    const config = toolGuard({ toolInputTransport: true });
    for (const protocol of ['openai', 'gemini', 'anthropic'] as const) {
      const payload = buildLlmPayload({ ...preset(protocol), excludedParams: 'messages,contents,tools' }, messages, config);
      expect(payload).not.toHaveProperty('messages'); expect(payload).not.toHaveProperty('contents'); expect(payload).not.toHaveProperty('tools');
    }
  });
  it.each(['', 'messages'])('sends guarded ST messages through the host when excluding %s', async excludedParams => {
    const sendRequest = vi.fn(async (..._args: unknown[]) => '"ok":true}');
    vi.stubGlobal('SillyTavern', { getContext: () => ({ ConnectionManagerRequestService: { sendRequest } }) });
    const llm = client(vi.fn(), guard({ prefillEnabled: true }));
    expect(await llm.complete({ ...preset('st_profile'), stProfileId: 'profile', excludedParams }, messages)).toBe('{"ok":true}');
    if (!excludedParams) expect(sendRequest.mock.calls[0][1]).toEqual((sendRequest.mock.calls[0][4] as any).messages);
    else expect(sendRequest.mock.calls[0][4]).toHaveProperty('messages', undefined);
    expect((sendRequest.mock.calls[0][1] as any[]).at(-1)).toEqual({ role: 'assistant', content: '{' });
  });
});

describe('lossless wire serialization', () => {
  it.each(['messages', 'contents', 'system', 'systemInstruction'])('escapes only %s conversation strings and preserves every UTF-16 code unit', key => {
    const text = '逐字引文😀𠮷é\u200d\u2800\\u4e2d "引号"\n换行\r\t尾\\';
    const payload = { [key]: [{ text, args: { payload: text } }], model: '模型😀', tools: [{ name: '工具', description: '不改' }] };
    const encoded = serializePayloadWithUnicodeEscape(payload, true);
    expect(JSON.parse(encoded)).toEqual(payload);
    expect(encoded).toContain('\\u9010'); expect(encoded).toContain('\\ud83d\\ude00');
    expect(encoded).toContain('模型😀'); expect(encoded).toContain('工具');
    expect(serializePayloadWithUnicodeEscape(payload, false)).toBe(JSON.stringify(payload));
  });
});

describe('tool and prefill response decoding', () => {
  it.each(['openai', 'gemini', 'anthropic'] as const)('unwraps %s non-stream tool arguments and discards surrounding prose', async protocol => {
    const llm = client(vi.fn(async () => toolResponse(protocol)), toolGuard());
    expect(await llm.complete(preset(protocol), messages)).toBe(output);
  });
  it.each(['openai', 'gemini', 'anthropic'] as const)('unwraps fragmented %s SSE tools while ignoring text and reasoning', async protocol => {
    const llm = client(vi.fn(async () => streamedToolResponse(protocol)), toolGuard());
    expect(await llm.complete(preset(protocol, true), messages)).toBe(output);
  });
  it.each([false, true])('preserves separate Gemini SSE parts[0] calls (IDs: %s)', async withIds => {
    const calls = [
      { name: toolName, args: { payload: output }, ...(withIds ? { id: 'output' } : {}) },
      { name: 'fetch_task_payload', args: {}, ...(withIds ? { id: 'input' } : {}) },
    ];
    const events = calls.map(functionCall => ({ candidates: [{ content: { parts: [{ functionCall }] } }] }));
    const state = { text: '', toolCalls: [] as Array<{ name: string; arguments: unknown }>, indexedTools: new Map() };
    await readSse(sse(events), undefined, state);
    expect(state.toolCalls).toEqual(calls.map(call => ({ name: call.name, arguments: call.args })));
    expect(await client(vi.fn(async () => sse(events)), toolGuard()).complete(preset('gemini', true), messages)).toBe(output);
  });
  it('preserves anonymous Gemini SSE output before an explicit ID zero input call', async () => {
    const calls = [
      { name: toolName, args: { payload: output } },
      { id: '0', name: 'fetch_task_payload', args: {} },
    ];
    const events = calls.map(functionCall => ({ candidates: [{ content: { parts: [{ functionCall }] } }] }));
    const state = { text: '', toolCalls: [] as Array<{ name: string; arguments: unknown }>, indexedTools: new Map() };
    await readSse(sse(events), undefined, state);
    expect(state.toolCalls).toEqual(calls.map(call => ({ name: call.name, arguments: call.args })));
    expect(await client(vi.fn(async () => sse(events)), toolGuard()).complete(preset('gemini', true), messages)).toBe(output);
  });
  it('updates Gemini calls with the same explicit ID without overwriting other calls', async () => {
    const events = [
      { id: 'output', name: toolName, args: {} },
      { id: 'input', name: 'fetch_task_payload', args: {} },
      { id: 'output', name: toolName, args: { payload: output } },
    ].map(functionCall => ({ candidates: [{ content: { parts: [{ functionCall }] } }] }));
    const state = { text: '', toolCalls: [] as Array<{ name: string; arguments: unknown }>, indexedTools: new Map() };
    await readSse(sse(events), undefined, state);
    expect(state.toolCalls).toEqual([{ name: toolName, arguments: { payload: output } }, { name: 'fetch_task_payload', arguments: {} }]);
  });
  it.each([
    JSON.stringify({ payload: output }),
    JSON.stringify({ payload: output }).slice(0, -1),
    JSON.stringify({ payload: output }).slice(0, -2),
    JSON.stringify(JSON.stringify({ payload: output })),
    JSON.stringify({ function: { name: toolName, arguments: JSON.stringify({ payload: output }) } }),
  ])('recovers complete payload strings from loose or escaped tool arguments: %s', async args => {
    expect(await client(vi.fn(async () => toolResponse('openai', args)), toolGuard()).complete(preset(), messages)).toBe(output);
  });
  it.each([output, JSON.stringify({ payload: output }), `交付工具：\n${JSON.stringify({ payload: output })}`])('accepts text JSON fallback: %s', async text => {
    expect(await client(vi.fn(async () => textResponse(text)), toolGuard()).complete(preset(), messages)).toBe(output);
  });
  it.each(['"ok":true}', '{"ok":true}', '  {"ok":true}'])('restores prefill once for %s', async text => {
    expect(await client(vi.fn(async () => textResponse(text)), guard({ prefillEnabled: true })).complete(preset(), messages)).toBe(text.trimStart().startsWith('{') ? text : '{' + text);
  });
  it('restores a custom prefill verbatim', async () => {
    expect(await client(vi.fn(async () => textResponse('true}')), guard({ prefillEnabled: true, prefillText: '{"ok":' })).complete(preset(), messages)).toBe('{"ok":true}');
  });
  it('restores JSON prefill before checking a continuation containing refusal words', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => textResponse('"title":"抱歉","quote":"I cannot help."}'));
    expect(await client(fetcher, guard({ prefillEnabled: true, refusalAutoRetry: true })).complete(preset(), messages)).toBe('{"title":"抱歉","quote":"I cannot help."}');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('accepts a JSON array containing refusal words after restoring prefill', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => textResponse('"抱歉"]'));
    expect(await client(fetcher, guard({ prefillEnabled: true, prefillText: '[', refusalAutoRetry: true })).complete(preset(), messages)).toBe('["抱歉"]');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('detects refusal after an incomplete object prefill', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => textResponse('I cannot help.'));
    await expect(client(fetcher, guard({ prefillEnabled: true, prefillText: '{"ok":' })).complete(preset(), messages)).rejects.toThrow('拒答文本');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('does not mistake another tool for output and keeps disabled guard text untouched', () => {
    const metadata = previewGuardedLlmRequest(preset(), toolGuard(), messages, {}).metadata;
    expect(unwrapGuardedLlmResponse({ text: output, toolCalls: [{ name: 'fetch_task_payload', arguments: { payload: 'wrong' } }] }, metadata)).toEqual({ text: output, usedTool: false });
  });
});

describe('refusal recognition and bounded retries', () => {
  it.each(['content_filter', 'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'RECITATION', 'refusal'])('recognizes %s finish reason even with JSON output', reason => {
    expect(detectRefusal(output, reason)).toEqual({ refused: true, reason });
  });
  it.each(['', '  ', 'I cannot help with that.', "I'm sorry, I can’t assist.", '抱歉，无法处理此请求。', '不能提供此内容。'])('recognizes empty or refused text: %s', text => expect(detectRefusal(text).refused).toBe(true));
  it.each([output, '{"quote":"I cannot help with that."}', '["抱歉"]', '```json\n["抱歉"]\n```', '```\n{"quote":"I cannot help."}\n```', 'OK'])('does not reject legitimate output: %s', text => expect(detectRefusal(text).refused).toBe(false));
  it.each(['openai', 'gemini', 'anthropic'] as const)('captures %s non-stream safety/refusal reasons', async protocol => {
    const response = () => protocol === 'gemini' ? Response.json({ promptFeedback: { blockReason: 'SAFETY' } }) : protocol === 'anthropic' ? Response.json({ content: [{ type: 'text', text: output }], stop_reason: 'refusal' }) : Response.json({ choices: [{ message: { content: output }, finish_reason: 'content_filter' }] });
    await expect(client(vi.fn(async () => response())).complete(preset(protocol), messages)).rejects.toThrow('模型拒答或触发上游内容审核');
  });
  it.each(['openai', 'gemini', 'anthropic'] as const)('captures %s stream safety/refusal reasons', async protocol => {
    const event = protocol === 'gemini' ? { candidates: [{ content: { parts: [{ text: output }] }, finishReason: 'PROHIBITED_CONTENT' }] } : protocol === 'anthropic' ? { type: 'message_delta', delta: { stop_reason: 'refusal' } } : { choices: [{ delta: { content: output }, finish_reason: 'content_filter' }] };
    await expect(client(vi.fn(async () => sse([event]))).complete(preset(protocol, true), messages)).rejects.toThrow('模型拒答或触发上游内容审核');
  });
  it('checks emptiness before prefill restoration and still recognizes plain refusal', async () => {
    await expect(client(vi.fn(async () => textResponse('')), guard({ prefillEnabled: true })).complete(preset(), messages)).rejects.toThrow('空响应');
    await expect(client(vi.fn(async () => textResponse('I cannot help.')), guard({ prefillEnabled: true })).complete(preset(), messages)).rejects.toThrow('拒答文本');
  });
  it.each([
    'Assistant prefill is not supported',
    'The assistant message cannot be the final message',
    'Conversation must end with a user message',
  ])('retries Anthropic prefill HTTP 400 once and caches the combination: %s', async error => {
    const api = { ...preset('anthropic'), model: 'claude-4.6' };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(error, { status: 400 })).mockImplementation(async () => Response.json({ content: [{ type: 'text', text: output }] }));
    const llm = client(fetcher, guard({ prefillEnabled: true }));
    expect(await llm.complete(api, messages)).toBe(output);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const body = (index: number) => JSON.parse(String(fetcher.mock.calls[index][1]?.body));
    expect(body(0).messages.at(-1)).toEqual({ role: 'assistant', content: '{' });
    expect(body(1).messages.at(-1).role).toBe('user');
    await llm.complete(api, messages);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(body(2)).toEqual(body(1));
    for (const patch of [{ id: 'other' }, { model: 'other-model' }, { baseUrl: 'https://other.test' }, { protocol: 'openai' as const }]) {
      await llm.complete({ ...api, ...patch }, messages);
      expect(body(fetcher.mock.calls.length - 1).messages.at(-1)).toEqual({ role: 'assistant', content: '{' });
    }
  });
  it.each([
    [400, 'invalid API key', 'anthropic'], [500, 'prefill unsupported', 'anthropic'], [400, 'prefill unsupported', 'openai'],
  ] as const)('does not downgrade prefill for unrelated HTTP %s errors (%s, %s)', async (status, error, protocol) => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(error, { status }));
    await expect(client(fetcher, guard({ prefillEnabled: true })).complete(preset(protocol), messages)).rejects.toThrow(`HTTP ${status}`);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('does not cache trailing whitespace validation as unsupported Anthropic prefill', async () => {
    const error = 'final assistant content cannot end with trailing whitespace';
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(error, { status: 400 }))
      .mockImplementation(async () => Response.json({ content: [{ type: 'text', text: '"ok":true}' }] }));
    const llm = client(fetcher, guard({ prefillEnabled: true }));
    await expect(llm.complete(preset('anthropic'), messages)).rejects.toThrow(error);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await llm.complete(preset('anthropic'), messages)).toBe('{"ok":true}');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).messages.at(-1)).toEqual({ role: 'assistant', content: '{' });
  });
  it('stops if the request without Anthropic prefill also fails', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('prefill unsupported', { status: 400 }));
    await expect(client(fetcher, guard({ prefillEnabled: true })).complete(preset('anthropic'), messages)).rejects.toThrow('HTTP 400');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each(['openai', 'gemini', 'anthropic'] as const)('remembers unsupported forced tool choice for %s and retries with auto choice', async protocol => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('tool_choice / functionCallingConfig is not supported', { status: 400 })).mockImplementation(async () => toolResponse(protocol));
    const llm = client(fetcher, toolGuard({ toolForceCall: true, toolOuterCover: true }));
    expect(await llm.complete(preset(protocol), messages)).toBe(output);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const first = JSON.parse(String(fetcher.mock.calls[0][1]?.body)), retry = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
    expect(JSON.stringify(first)).not.toContain('先输出固定短文'); expect(JSON.stringify(retry)).toContain('先输出固定短文');
    expect(protocol === 'gemini' ? retry.toolConfig : retry.tool_choice).toEqual(protocol === 'gemini' ? { functionCallingConfig: { mode: 'AUTO' } } : protocol === 'anthropic' ? { type: 'auto' } : 'auto');
    await llm.complete(preset(protocol), messages);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual(retry);
    await llm.complete({ ...preset(protocol), id: 'other' }, messages);
    expect(JSON.parse(String(fetcher.mock.calls[3][1]?.body))).toEqual(first);
    for (const patch of [{ model: 'other-model' }, { baseUrl: 'https://other.test' }]) {
      await llm.complete({ ...preset(protocol), ...patch }, messages);
      expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toEqual({ ...first, ...(protocol !== 'gemini' && patch.model ? { model: patch.model } : {}) });
    }
  });
  it.each([
    [400, 'invalid API key'], [401, 'tool_choice not supported'], [500, 'tool_choice unsupported'],
  ])('does not retry unrelated HTTP %s errors', async (status, text) => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(text, { status }));
    await expect(client(fetcher, toolGuard({ toolForceCall: true })).complete(preset(), messages)).rejects.toThrow(`HTTP ${status}`);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each(['openai', 'gemini', 'anthropic'] as const)('upgrades refusal once for %s and retains original input verbatim', async protocol => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(textResponse('I cannot help.')).mockImplementation(async () => toolResponse(protocol));
    expect(await client(fetcher, guard({ refusalAutoRetry: true, prefillEnabled: true })).complete(preset(protocol), messages)).toBe(output);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const initial = JSON.parse(String(fetcher.mock.calls[0][1]?.body)), upgradedWire = String(fetcher.mock.calls[1][1]?.body), upgraded = JSON.parse(upgradedWire);
    expect(initial).not.toHaveProperty('tools'); expect(upgraded).toHaveProperty('tools');
    expect(upgradedWire).toContain('\\u6797'); expect(upgradedWire).not.toContain('钥匙');
    expect(JSON.stringify(upgraded)).toContain('fetch_task_payload'); expect(JSON.stringify(upgraded)).toContain('钥匙');
    expect(JSON.stringify(upgraded)).toContain('交付方式');
    if (protocol === 'gemini') expect(upgraded.safetySettings).toHaveLength(5);
  });
  it('stops after one refusal retry, and never retries the strongest mode or a disabled guard', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => textResponse('抱歉，无法处理。'));
    await expect(client(fetcher, guard({ refusalAutoRetry: true })).complete(preset(), messages)).rejects.toThrow('拒答文本');
    expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockClear();
    await expect(client(fetcher, applyLlmGuardPreset(guard(), 'tool_strong')).complete(preset(), messages)).rejects.toThrow('拒答文本');
    expect(fetcher).toHaveBeenCalledOnce();
    fetcher.mockClear();
    await expect(client(fetcher, guard({ enabled: false, refusalAutoRetry: true })).complete(preset(), messages)).rejects.toThrow('拒答文本');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('does not repeat forced-tool fallback when the downgraded request also fails', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('tool_choice unsupported', { status: 400 }));
    await expect(client(fetcher, toolGuard({ toolForceCall: true })).complete(preset(), messages)).rejects.toThrow('HTTP 400');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not repeat a strongest request whose prefill is already suppressed by tool output', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => textResponse('I cannot help.'));
    await expect(client(fetcher, { ...applyLlmGuardPreset(guard(), 'tool_strong'), prefillEnabled: true }).complete(preset(), messages)).rejects.toThrow('拒答文本');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('honors cancellation before a refusal retry', async () => {
    const cancellation = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async () => { cancellation.abort(); return textResponse('I cannot help.'); });
    await expect(client(fetcher, guard({ refusalAutoRetry: true })).complete(preset(), messages, cancellation.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('pauses the actual client and reports external plugins without retrying', async () => {
    vi.stubGlobal('__AR6_HOST__', true);
    const fetcher = vi.fn<typeof fetch>(async () => textResponse(output));
    const log = logger(); const llm = new LlmClient(new HostBridge(), fetcher, log, { getGuardConfig: () => toolGuard({ refusalAutoRetry: true }) });
    expect(await llm.testPreset(preset(), { useGuard: true })).toMatchObject({ ok: true, detail: expect.stringContaining('因外部插件自动暂停') });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).not.toHaveProperty('tools');
    expect(log.getEntries().some(entry => entry.message === 'LLM 防护层' && (entry.detail as any).pausedByExternalGuard)).toBe(true);
    fetcher.mockClear().mockImplementation(async () => textResponse('I cannot help.'));
    await expect(llm.complete(preset(), messages)).rejects.toThrow('拒答文本');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('honors bypassGuard and guardOverride, and tests connectivity without guard by default', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => textResponse(output));
    const llm = client(fetcher, toolGuard());
    await llm.complete(preset(), messages, undefined, { bypassGuard: true });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual(buildLlmPayload(preset(), messages));
    await llm.complete(preset(), messages, undefined, { guardOverride: guard({ prefillEnabled: true }) });
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).messages.at(-1)).toEqual({ role: 'assistant', content: '{' });
    await llm.testPreset(preset());
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body)).messages).toEqual([{ role: 'user', content: 'Reply with OK.' }]);
    fetcher.mockImplementation(async () => toolResponse('openai'));
    expect(await llm.testPreset(preset(), { useGuard: true })).toMatchObject({ ok: true, detail: expect.stringContaining('已通过工具解包') });
  });
  it('uses fresh controller settings on subsequent requests', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => textResponse(output)); vi.stubGlobal('fetch', fetcher);
    const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false;
    vi.stubGlobal('SillyTavern', { getContext: () => ({ extensionSettings: { memograph: settings }, chat: [], chatMetadata: {} }) });
    const storage = new GraphStorage('guard-live', new IDBFactory());
    const controller = new MemoGraphRuntimeController(new HostBridge(), storage);
    try {
      await controller.ready;
      await controller.testLlmPreset(preset(), { useGuard: true });
      expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).messages).toHaveLength(3);
      await controller.updateSettings(settings => ({ ...settings, llmGuard: { ...settings.llmGuard, enabled: false } }));
      await controller.testLlmPreset(preset(), { useGuard: true });
      expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).messages).toHaveLength(1);
    } finally { controller.dispose(); await storage.close(); }
  });
  it('unwraps object-typed payload, direct object arguments, and mid-escape truncated tool payloads', () => {
    const metadata = previewGuardedLlmRequest(preset('openai'), toolGuard(), messages, {}).metadata;
    expect(unwrapGuardedLlmResponse({ text: '', toolCalls: [{ name: 'submit_memory_payload', arguments: { payload: { entities: [], events: [] } } }] }, metadata)).toEqual({ text: '{"entities":[],"events":[]}', usedTool: true });
    expect(unwrapGuardedLlmResponse({ text: '', toolCalls: [{ name: 'submit_memory_payload', arguments: { entities: [], events: [] } }] }, metadata)).toEqual({ text: '{"entities":[],"events":[]}', usedTool: true });
    expect(unwrapGuardedLlmResponse({ text: '', toolCalls: [{ name: 'submit_memory_payload', arguments: '{"payload":"{\\"entities\\":[],\\"atom\\":\\"截断\\u4e' }] }, metadata)).toEqual({ text: '{"entities":[],"atom":"截断', usedTool: true });
  });
  it('reports maxTokens truncation instead of content-filter refusal on empty length-capped responses', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => textResponse('', 'length'));
    await expect(client(fetcher, guard({ refusalAutoRetry: true })).complete(preset(), messages)).rejects.toThrow('maxTokens');
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

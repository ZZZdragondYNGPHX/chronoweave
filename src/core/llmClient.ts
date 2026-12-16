import { hashJson } from './hash';
import type { VectorMetadata } from '../types/graph';
import type { MemoGraphSettings, ApiProtocol, EmbeddingApiPreset, LlmApiPreset, RerankApiPreset, ThinkingEffort, LlmGuardConfig } from '../types/settings';
import type { PresetTestResult } from '../types/runtime';
import { applyGuardToPayload, detectRefusal, prepareGuardedMessages, resolveEffectiveLlmGuard, serializePayloadWithUnicodeEscape, unwrapGuardedLlmResponse, type LlmGuardContext, type LlmResponseContent, type LlmToolCall } from './llmGuard';
import { HostBridge } from '../st/hostBridge';
import { devLogger, redactText, registerSecrets, requestErrorForLog, type DevLogger } from './devLogger';

export interface LlmMessage { role: 'system' | 'user' | 'assistant'; content: string }
type Payload = Record<string, unknown>;
const budgets: Record<Exclude<ThinkingEffort, 'auto'>, number> = { minimal: 128, low: 1024, medium: 4096, high: 8192, xhigh: 16384, max: 32768 };
export function excludeParams(payload: Payload, excluded: string): Payload {
  const result = structuredClone(payload);
  const keys = excluded.split(',').map(key => key.trim()).filter(Boolean);
  for (const key of keys) {
    const path = key.split('.');
    if (path.length > 1) {
      let parent: unknown = result;
      for (const segment of path.slice(0, -1)) parent = parent && typeof parent === 'object' ? (parent as Payload)[segment] : undefined;
      if (parent && typeof parent === 'object') delete (parent as Payload)[path.at(-1)!];
    } else {
      const remove = (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        if (!Array.isArray(value)) delete (value as Payload)[key];
        for (const [field, child] of Object.entries(value)) {
          // Never interpret conversational content as request configuration.
          if (field !== 'messages' && field !== 'contents' && field !== 'input') remove(child);
        }
      };
      remove(result);
    }
  }
  return result;
}
export function buildLlmPayload(preset: LlmApiPreset, messages: LlmMessage[], guard?: LlmGuardConfig | LlmGuardContext): Payload {
  if (guard) {
    const context: LlmGuardContext = 'config' in guard ? guard : { config: guard };
    const { effective } = resolveEffectiveLlmGuard(context.config, context.env);
    const prepared = prepareGuardedMessages(preset, messages, effective);
    context.metadata = prepared.metadata;
    context.messages = prepared.messages;
    const payload = buildLlmPayload({ ...preset, excludedParams: '' }, prepared.messages);
    return excludeParams(applyGuardToPayload(preset, payload, prepared.messages, effective, prepared.metadata), preset.excludedParams);
  }
  let payload: Payload;
  if (preset.protocol === 'gemini') {
    const config: Payload = { maxOutputTokens: preset.maxTokens };
    if (preset.temperature !== null) config.temperature = preset.temperature;
    if (preset.thinkingEffort !== 'auto') config.thinkingConfig = { thinkingBudget: budgets[preset.thinkingEffort] };
    payload = { contents: messages.filter(m => m.role !== 'system').map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), generationConfig: config };
    const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    if (system) payload.systemInstruction = { parts: [{ text: system }] };
  } else if (preset.protocol === 'anthropic') {
    payload = { model: preset.model, messages: messages.filter(m => m.role !== 'system'), max_tokens: preset.maxTokens, stream: preset.stream };
    if (preset.temperature !== null) payload.temperature = preset.temperature;
    const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    if (system) payload.system = system;
    if (preset.thinkingEffort !== 'auto') {
      // Anthropic requires >=1024 thinking tokens and a strictly larger output limit.
      if (preset.maxTokens <= 1024) throw new Error('Anthropic 思考模式需要 maxTokens > 1024');
      payload.thinking = { type: 'enabled', budget_tokens: Math.min(Math.max(1024, budgets[preset.thinkingEffort]), preset.maxTokens - 1) };
      delete payload.temperature;
    }
  } else {
    const tokenLimit = /^(o\d|gpt-[5-9])/i.test(preset.model) || preset.thinkingEffort !== 'auto' ? 'max_completion_tokens' : 'max_tokens';
    payload = { model: preset.model, messages, [tokenLimit]: preset.maxTokens, stream: preset.stream };
    if (preset.temperature !== null) payload.temperature = preset.temperature;
    if (preset.thinkingEffort !== 'auto') payload.reasoning_effort = preset.thinkingEffort;
  }
  return excludeParams(payload, preset.excludedParams);
}

export type ApiEndpointTarget =
  | { kind: 'llm'; protocol: Exclude<ApiProtocol, 'st_profile'>; model?: string; stream?: boolean }
  | { kind: 'embedding' }
  | { kind: 'rerank' }
  | { kind: 'models'; protocol?: Exclude<ApiProtocol, 'st_profile'> };

export interface ResolvedApiEndpoint {
  url: string;
  exact: boolean;
}

export function computeEmbeddingModelFingerprint(preset: EmbeddingApiPreset) {
  return hashJson([resolveApiEndpoint(preset.baseUrl, { kind: 'embedding' }).url, preset.model, preset.dimensions]);
}

export function activeEmbeddingFingerprint(settings: MemoGraphSettings) {
  const preset = settings.embeddingPresets.find(item => item.id === settings.activeEmbeddingPresetId);
  return preset ? computeEmbeddingModelFingerprint(preset) : null;
}

export function compatibleEmbedding(metadata: VectorMetadata | undefined, fingerprint?: string | null) {
  if (metadata?.representationVersion !== undefined && metadata.representationVersion !== 1) return false;
  if (!fingerprint) return true;
  return metadata?.modelFingerprint === fingerprint && metadata.representationVersion === 1;
}

export function resolveApiEndpoint(baseUrl: string, target: ApiEndpointTarget): ResolvedApiEndpoint {
  const trimmed = baseUrl.trim();
  const locked = trimmed.endsWith('#');
  const raw = locked ? trimmed.slice(0, -1).trim() : trimmed;
  if (!raw) return { url: '', exact: locked };
  if (locked && target.kind !== 'models') return { url: raw, exact: true };

  // 分开保留原始域名和相对路径，避免把域名当成动作尾缀。
  const fragmentIndex = raw.indexOf('#');
  const fragment = fragmentIndex < 0 ? '' : raw.slice(fragmentIndex);
  const address = fragmentIndex < 0 ? raw : raw.slice(0, fragmentIndex);
  const queryIndex = address.indexOf('?');
  let query = queryIndex < 0 ? '' : address.slice(queryIndex);
  const base = queryIndex < 0 ? address : address.slice(0, queryIndex);
  const origin = base.match(/^(?:[a-z][\w+.-]*:)?\/\/[^/]*/i)?.[0] ?? '';
  let path = base.slice(origin.length).replace(/\/+$/, '');
  const gemini = path.match(/\/models\/([^/]+):(?:streamGenerateContent|generateContent)$/i);
  const models = /\/models$/i;
  const setStream = (stream: boolean) => {
    let params = new URLSearchParams(query);
    if (stream) params.set('alt', 'sse');
    else {
      if (!params.getAll('alt').includes('sse')) return;
      // Older WebViews ignore the value argument to delete() and would also drop alt=json.
      params = new URLSearchParams([...params.entries()].filter(([key, value]) => key !== 'alt' || value !== 'sse'));
    }
    const encoded = params.toString();
    query = encoded ? `?${encoded}` : '';
  };

  if (gemini && (target.kind === 'models' || (target.kind === 'llm' && target.protocol === 'gemini'))) {
    path = path.slice(0, path.lastIndexOf('/'));
  }
  if (target.kind === 'models') {
    if (gemini || target.protocol === 'gemini') setStream(false);
    if (!models.test(path)) {
      path = path.replace(/\/(?:chat\/completions|messages|embeddings|rerank)$/i, '') + '/models';
    }
  } else if (target.kind === 'llm' && target.protocol === 'gemini') {
    const modelId = (target.model ?? '').trim().replace(/^models\//, '') || gemini?.[1] || '';
    const action = target.stream ? 'streamGenerateContent' : 'generateContent';
    if (!models.test(path)) path += '/models';
    path += `/${modelId}:${action}`;
    setStream(!!target.stream);
  } else {
    const suffix = target.kind === 'embedding' ? '/embeddings'
      : target.kind === 'rerank' ? '/rerank'
      : target.protocol === 'anthropic' ? '/messages' : '/chat/completions';
    if (!path.toLowerCase().endsWith(suffix)) path = path.replace(models, '') + suffix;
  }
  return { url: origin + path + query + fragment, exact: false };
}

function requestUrl(baseUrl: string, target: ApiEndpointTarget): string {
  const { url } = resolveApiEndpoint(baseUrl, target);
  if (!url) throw new Error('API 地址（Base URL）不能为空');
  return url;
}

function headers(preset: LlmApiPreset | EmbeddingApiPreset | RerankApiPreset): Record<string, string> {
  if ('protocol' in preset && preset.protocol === 'gemini') return { 'Content-Type': 'application/json', 'x-goog-api-key': preset.apiKey };
  if ('protocol' in preset && preset.protocol === 'anthropic') return { 'Content-Type': 'application/json', 'x-api-key': preset.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
  return { 'Content-Type': 'application/json', ...(preset.apiKey ? { Authorization: `Bearer ${preset.apiKey}` } : {}) };
}
async function withTimeout<T>(seconds: number, external: AbortSignal | Array<AbortSignal | undefined> | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const signals = (Array.isArray(external) ? external : [external]).filter((signal): signal is AbortSignal => !!signal);
  const listeners = signals.map(signal => {
    const abort = () => controller.abort(signal.reason ?? new DOMException('已取消', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    return { signal, abort };
  });
  const timer = setTimeout(() => controller.abort(new DOMException(`请求超时 (${seconds}s)`, 'TimeoutError')), Math.max(1, seconds * 1000));
  let aborted: (() => void) | undefined;
  try {
    controller.signal.throwIfAborted();
    const cancellation = new Promise<never>((_, reject) => {
      aborted = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', aborted, { once: true });
      if (controller.signal.aborted) aborted();
    });
    return await Promise.race([cancellation, action(controller.signal)]);
  } finally {
    clearTimeout(timer);
    for (const { signal, abort } of listeners) signal.removeEventListener('abort', abort);
    if (aborted) controller.signal.removeEventListener('abort', aborted);
  }
}
let requestSequence = 0;

async function checkedResponse(response: Response): Promise<Response> {
  if (!response.ok) throw new Error(`API HTTP ${response.status}: ${redactText(await response.text()).slice(0, 500)}`);
  return response;
}
interface ResponseAccumulator extends LlmResponseContent { indexedTools: Map<string, LlmToolCall> }
const createResponseAccumulator = (): ResponseAccumulator => ({ text: '', toolCalls: [], indexedTools: new Map() });
function contentFrom(data: unknown, delta = false, state?: ResponseAccumulator): string {
  if (!data || typeof data !== 'object') return '';
  const value = data as Record<string, any>;
  if (value.error) throw new Error(redactText(`API: ${value.error.message ?? JSON.stringify(value.error)}`));
  const choice = value.choices?.[0], candidate = value.candidates?.[0];
  const message = choice?.[delta ? 'delta' : 'message'];
  if (state) {
    const reason = value.promptFeedback?.blockReason ?? choice?.finish_reason ?? candidate?.finishReason ?? value.stop_reason ?? value.delta?.stop_reason;
    if (reason) state.finishReason = reason;
    if (message?.refusal || value.content?.some?.((part: any) => part.type === 'refusal')) state.finishReason = 'refusal';
    const recordTool = (key: string, name: string | undefined, args: unknown, append = false) => {
      const existing = state.indexedTools.get(key);
      if (existing) {
        if (name) existing.name = name;
        if (append) existing.arguments = String(existing.arguments ?? '') + String(args ?? '');
        else if (args !== undefined) existing.arguments = args;
      } else {
        const tool = { name: name ?? '', arguments: args ?? '' };
        state.indexedTools.set(key, tool); state.toolCalls.push(tool);
      }
    };
    for (const [index, tool] of (message?.tool_calls ?? []).entries()) recordTool(`openai:${tool.index ?? index}`, tool.function?.name, tool.function?.arguments, delta);
    for (const part of candidate?.content?.parts ?? []) if (part.functionCall && !part.thought) recordTool(part.functionCall.id !== undefined ? `gemini:id:${part.functionCall.id}` : `gemini:anon:${state.toolCalls.length}`, part.functionCall.name, part.functionCall.args);
    for (const [index, part] of (Array.isArray(value.content) ? value.content : []).entries()) if (part.type === 'tool_use') recordTool(`anthropic:${index}`, part.name, part.input);
    if (delta && value.type === 'content_block_start' && value.content_block?.type === 'tool_use') {
      const block = value.content_block;
      recordTool(`anthropic:${value.index}`, block.name, block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : '');
    }
    if (delta && value.delta?.type === 'input_json_delta') recordTool(`anthropic:${value.index}`, undefined, value.delta.partial_json, true);
  }
  const openai = message?.content;
  if (typeof openai === 'string') return openai;
  if (Array.isArray(openai)) return openai.filter((p: any) => p.type === 'text').map((p: any) => p.text ?? '').join('');
  if (value.candidates) return (candidate?.content?.parts ?? []).filter((p: any) => !p.thought).map((p: any) => p.text ?? '').join('');
  if (delta && value.delta?.type === 'text_delta') return value.delta.text ?? '';
  if (delta && value.type === 'content_block_start' && value.content_block?.type === 'text') return value.content_block.text ?? '';
  if (Array.isArray(value.content)) return value.content.filter((p: any) => p.type === 'text').map((p: any) => p.text ?? '').join('');
  return typeof value.content === 'string' ? value.content : '';
}
export async function readSse(response: Response, signal?: AbortSignal, state?: ResponseAccumulator): Promise<string> {
  if (!response.body) throw new Error('流式响应没有正文');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', output = '', doneMarker = false, pendingCr = false;
  const abort = () => { void reader.cancel(signal?.reason); };
  signal?.addEventListener('abort', abort, { once: true });
  const consume = (event: string) => {
    const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data.trim() === '[DONE]') { doneMarker = true; return; }
    output += contentFrom(JSON.parse(data), true, state);
  };
  try {
    while (!doneMarker) {
      const chunk = await reader.read();
      const decoded = decoder.decode(chunk.value, { stream: !chunk.done });
      for (const char of decoded) {
        if (pendingCr && char === '\n') { pendingCr = false; continue; }
        pendingCr = char === '\r';
        buffer += char === '\r' ? '\n' : char;
      }
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) { consume(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2); if (doneMarker) break; }
      if (chunk.done) { if (buffer.trim() && !doneMarker) consume(buffer); break; }
    }
    signal?.throwIfAborted();
    return output;
  } finally { signal?.removeEventListener('abort', abort); await reader.cancel(); reader.releaseLock(); }
}

export interface FetchCompatibilityOptions { bypassHostFetchHooks?: () => boolean; getGuardConfig?: () => LlmGuardConfig }

// API clients share one clean realm; the last owner releases it on disposal.
let cleanFetchRealm: { iframe: HTMLIFrameElement; fetcher: typeof fetch; owners: Set<CompatibleFetch> } | undefined;
class CompatibleFetch {
  private readonly lifecycle = new AbortController();
  get signal(): AbortSignal { return this.lifecycle.signal; }
  constructor(private readonly customFetcher: typeof fetch | undefined, private readonly options: FetchCompatibilityOptions) {}
  readonly fetch: typeof fetch = (input, init = {}) => {
    if (this.lifecycle.signal.aborted) return Promise.reject(this.lifecycle.signal.reason);
    const bypass = this.options.bypassHostFetchHooks?.() ?? true;
    if (bypass) {
      Object.defineProperty(init, Symbol.for('ar6.bypass'), { value: true });
      Object.defineProperty(init, Symbol.for('lk.memo.internal-fetch'), { value: true });
    }
    if (this.customFetcher) return this.customFetcher(input, init);
    let fetcher: typeof fetch = (...args) => globalThis.fetch(...args);
    if (bypass && typeof document !== 'undefined') {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, document.baseURI);
      if (url.origin !== new URL(document.baseURI).origin) {
        if (!cleanFetchRealm) {
          let iframe: HTMLIFrameElement | undefined;
          try {
            iframe = document.createElement('iframe');
            iframe.style.display = 'none';
            iframe.setAttribute('aria-hidden', 'true');
            document.documentElement.appendChild(iframe);
            const realm = iframe.contentWindow;
            if (typeof realm?.fetch === 'function') cleanFetchRealm = { iframe, fetcher: realm.fetch.bind(realm), owners: new Set() };
          } catch { /* Hosts without an accessible blank iframe use their own fetch. */ }
          if (!cleanFetchRealm) iframe?.remove();
        }
        if (cleanFetchRealm) {
          cleanFetchRealm.owners.add(this);
          fetcher = cleanFetchRealm.fetcher;
        }
      }
    }
    return fetcher(input, init);
  };
  dispose(): void {
    if (!this.lifecycle.signal.aborted) this.lifecycle.abort(new DOMException('客户端已销毁', 'AbortError'));
    if (cleanFetchRealm?.owners.delete(this) && !cleanFetchRealm.owners.size) {
      cleanFetchRealm.iframe.remove();
      cleanFetchRealm = undefined;
    }
  }
}

export interface LlmCompletionOptions { guardOverride?: LlmGuardConfig; bypassGuard?: boolean }
export class LlmClient {
  private readonly transport: CompatibleFetch;
  private readonly unsupportedForcedTools = new Set<string>();
  private readonly unsupportedPrefill = new Set<string>();
  constructor(private readonly host = new HostBridge(), fetcher?: typeof fetch, private readonly logger: DevLogger = devLogger, private readonly options: FetchCompatibilityOptions = {}) { this.transport = new CompatibleFetch(fetcher, options); }
  dispose(): void { this.transport.dispose(); }
  async complete(preset: LlmApiPreset, messages: LlmMessage[], signal?: AbortSignal, options: LlmCompletionOptions = {}): Promise<string> {
    return (await this.performComplete(preset, messages, signal, options)).text;
  }
  private async performComplete(preset: LlmApiPreset, messages: LlmMessage[], signal: AbortSignal | undefined, options: LlmCompletionOptions) {
    registerSecrets([preset.apiKey]);
    const started = Date.now();
    const metadata = { requestId: ++requestSequence, channel: preset.name, protocol: preset.protocol, model: preset.model, stream: preset.stream, thinkingEffort: preset.thinkingEffort, excludedParams: preset.excludedParams };
    const configured = options.bypassGuard ? undefined : options.guardOverride ?? this.options.getGuardConfig?.();
    const resolved = configured ? resolveEffectiveLlmGuard(configured) : undefined;
    let guard = resolved?.effective;
    const url = preset.protocol === 'st_profile' ? preset.baseUrl : requestUrl(preset.baseUrl, {
      kind: 'llm', protocol: preset.protocol, model: preset.model, stream: preset.stream,
    });
    const compatibilityKey = `${preset.id}|${preset.protocol}|${url}|${preset.model}`;
    let phase = 'payload', httpStatus: number | undefined, forceRetried = false, prefillRetried = false, refusalRetried = false;
    this.logger.log('info', 'llm', 'LLM 请求开始', metadata);
    try {
      for (;;) {
        signal?.throwIfAborted(); this.transport.signal.throwIfAborted();
        if (guard && this.unsupportedForcedTools.has(compatibilityKey)) guard = { ...guard, toolForceCall: false };
        if (guard && this.unsupportedPrefill.has(compatibilityKey)) guard = { ...guard, prefillEnabled: false };
        const context: LlmGuardContext | undefined = guard ? { config: guard } : undefined;
        const payload = buildLlmPayload(preset, messages, context);
        const guardMeta = context?.metadata;
        this.logger.log('debug', 'llm', 'LLM 防护层', { active: !!guardMeta?.active, layers: guardMeta?.layers ?? [], pausedByExternalGuard: resolved?.pausedByExternalGuard ?? false, externalGuards: resolved?.detected.names ?? [] });
        const responseContent = createResponseAccumulator();
        let responseText: string;
        try {
          responseText = await withTimeout(preset.timeoutSec, [signal, this.transport.signal], async requestSignal => {
            if (preset.protocol === 'st_profile') {
              phase = 'st_profile';
              const service = await this.host.getConnectionService();
              requestSignal.throwIfAborted();
              if (!service || !preset.stProfileId) throw new Error('未配置可用的 ST Connection Profile');
              const excluded = preset.excludedParams.split(',').map(k => k.trim());
              const override = { ...payload };
              for (const key of excluded.filter(k => k && !k.includes('.'))) override[key] = undefined;
              const response = await service.sendRequest(preset.stProfileId, context?.messages ?? messages, preset.maxTokens, { stream: preset.stream, signal: requestSignal, extractData: true, includePreset: false }, override);
              if (typeof response === 'function') {
                let output = '';
                for await (const chunk of response() as AsyncIterable<{ text?: string }>) { requestSignal.throwIfAborted(); if (typeof chunk.text === 'string') output = chunk.text; }
                return output;
              }
              if (typeof response === 'string') return response;
              return contentFrom(response, false, responseContent);
            }
            phase = 'http'; httpStatus = undefined;
            const rawResponse = await this.transport.fetch(url, { method: 'POST', headers: headers(preset), body: serializePayloadWithUnicodeEscape(payload, guardMeta?.wireUnicodeEscape ?? false), signal: requestSignal });
            httpStatus = rawResponse.status;
            const response = await checkedResponse(rawResponse);
            phase = preset.stream && !response.headers.get('content-type')?.includes('application/json') ? 'sse' : 'json';
            this.logger.log('debug', 'llm', 'LLM HTTP 响应', { httpStatus, phase });
            if (preset.stream && phase === 'json') this.logger.log('warn', 'llm', '流式请求返回 JSON，改用非流式响应解析', metadata);
            return phase === 'sse' ? readSse(response, requestSignal, responseContent) : contentFrom(await response.json(), false, responseContent);
          });
        } catch (error) {
          const errorText = String(error);
          if (httpStatus === 400 && preset.protocol === 'anthropic' && guardMeta?.prefillText && !prefillRetried
            && !/trailing whitespace/i.test(errorText)
            && /prefill|assistant.*(?:final|last|end)|conversation must end with a user/i.test(errorText)) {
            this.unsupportedPrefill.add(compatibilityKey); prefillRetried = true;
            guard = { ...guard!, prefillEnabled: false };
            this.logger.log('warn', 'llm', '上游不支持 Assistant Prefill，关闭预填后重试一次', { channel: preset.name });
            continue;
          }
          if (httpStatus === 400 && guardMeta?.active && guardMeta.layers.includes('toolForceCall') && !forceRetried
            && /tool[_ ]?choice|functionCallingConfig|allowedFunctionNames|forced? (?:tool|function)/i.test(errorText)
            && /not supported|unsupported|not allowed|invalid|unknown|unrecognized|must be (?:auto|[\"\']auto)|only.{0,30}auto|不支持/i.test(errorText)) {
            this.unsupportedForcedTools.add(compatibilityKey); forceRetried = true;
            guard = { ...guard!, toolForceCall: false };
            this.logger.log('warn', 'llm', '上游不支持强制工具调用，降级为自动选择', { channel: preset.name });
            continue;
          }
          throw error;
        }
        responseContent.text = responseText;
        // Check emptiness before restoring prefill; inspect nonempty continuations as complete output.
        const unwrapped = guardMeta ? unwrapGuardedLlmResponse(responseContent, { ...guardMeta, prefillText: '' }) : { text: responseText, usedTool: false };
        const result = guardMeta ? unwrapGuardedLlmResponse(responseContent, guardMeta) : unwrapped;
        const refusal = detectRefusal(unwrapped.text.trim() ? result.text : unwrapped.text, responseContent.finishReason);
        if (refusal.refused) {
          if (refusal.reason === '空响应' && responseContent.finishReason && /^(?:length|max_tokens)$/i.test(responseContent.finishReason)) {
            throw new Error(`模型输出达到 maxTokens 上限被截断（${responseContent.finishReason}），请适当调大副模型最大 Token`);
          }
          const strongest = guard?.toolOutputEnabled && guard.toolInputTransport && guard.wireUnicodeEscape && guard.geminiDisableSafety && !guardMeta?.prefillText;
          if (guardMeta?.active && guard?.refusalAutoRetry && !strongest && !refusalRetried && preset.protocol !== 'st_profile') {
            refusalRetried = true;
            guard = { ...guard, toolOutputEnabled: true, toolInputTransport: true, wireUnicodeEscape: true, geminiDisableSafety: true, prefillEnabled: false };
            this.logger.log('warn', 'llm', '检测到拒答，升级工具传输后重试一次', { reason: refusal.reason, finishReason: responseContent.finishReason, toolCalls: responseContent.toolCalls.length });
            continue;
          }
          this.logger.log('warn', 'llm', '响应判定为拒答或空响应', { reason: refusal.reason, finishReason: responseContent.finishReason, toolCalls: responseContent.toolCalls.length });
          throw new Error(`模型拒答或触发上游内容审核（${refusal.reason}）`);
        }
        this.logger.log('info', 'llm', 'LLM 请求完成', { ...metadata, durationMs: Date.now() - started, httpStatus, responseLength: result.text.length, usedTool: result.usedTool, layers: guardMeta?.layers ?? [] });
        return { ...result, layers: guardMeta?.layers ?? [], pausedByExternalGuard: resolved?.pausedByExternalGuard ?? false };
      }
    } catch (error) { this.logger.log('error', 'llm', 'LLM 请求失败', { requestId: metadata.requestId, protocol: preset.protocol, phase, durationMs: Date.now() - started, httpStatus, error: requestErrorForLog(error, this.logger.debugLogging) }); throw error; }
  }
  async fetchModels(preset: LlmApiPreset): Promise<string[]> { return fetchModelIds(preset, this.transport, this.logger); }
  async testPreset(preset: LlmApiPreset, options?: { useGuard?: boolean }): Promise<PresetTestResult> {
    const started = Date.now();
    try {
      const result = await this.performComplete(preset, [{ role: 'user', content: options?.useGuard ? 'Return JSON: {"ok":true}.' : 'Reply with OK.' }], undefined, { bypassGuard: !options?.useGuard });
      const status = options?.useGuard ? `防护层 ${result.layers.length}；${result.usedTool ? '已通过工具解包' : '文本响应'}${result.pausedByExternalGuard ? '；因外部插件自动暂停' : ''}。` : '';
      return { ok: !!result.text.trim(), latencyMs: Date.now() - started, detail: status + (result.text.trim() ? result.text.slice(0, 200) : 'API 返回空内容') };
    } catch (error) { return { ok: false, latencyMs: Date.now() - started, detail: redactText(String(error)) }; }
  }
}
async function fetchModelIds(preset: LlmApiPreset | EmbeddingApiPreset | RerankApiPreset, transport: CompatibleFetch, logger: DevLogger): Promise<string[]> {
  registerSecrets([preset.apiKey]);
  const started = Date.now(), scope = 'protocol' in preset ? 'llm' : 'topN' in preset ? 'recall' : 'embed';
  const metadata = { requestId: ++requestSequence, channel: preset.name, protocol: 'protocol' in preset ? preset.protocol : 'openai', model: preset.model, stream: false, excludedParams: preset.excludedParams };
  let httpStatus: number | undefined, responseLength: number | undefined;
  logger.log('debug', scope, '模型列表请求开始', metadata);
  try {
    return await withTimeout(preset.timeoutSec, [transport.signal], async signal => {
      const url = requestUrl(preset.baseUrl, {
        kind: 'models', protocol: 'protocol' in preset && preset.protocol !== 'st_profile' ? preset.protocol : undefined,
      });
      const response = await transport.fetch(url, { headers: headers(preset), signal });
      httpStatus = response.status;
      await checkedResponse(response);
      const responseText = await response.text(); responseLength = responseText.length;
      const data = JSON.parse(responseText) as { data?: Array<{ id: string }>; models?: Array<{ name: string }> };
      const ids = data.data?.map(m => m.id) ?? data.models?.map(m => m.name.replace(/^models\//, ''));
      if (!ids || ids.some(id => typeof id !== 'string')) throw new Error('模型列表格式无效');
      logger.log('info', scope, '模型列表请求完成', { ...metadata, durationMs: Date.now() - started, httpStatus, responseLength, models: ids.length });
      return [...new Set(ids)].sort();
    });
  } catch (error) { logger.log('error', scope, '模型列表请求或 JSON 解析失败', { requestId: metadata.requestId, protocol: metadata.protocol, endpoint: 'models', durationMs: Date.now() - started, httpStatus, error: requestErrorForLog(error, logger.debugLogging) }); throw error; }
}

const isRetryableEmbedError = (httpStatus: number | undefined, error: unknown, fetchStarted: boolean): boolean => {
  if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504 || httpStatus === 524) return true;
  if (fetchStarted && httpStatus === undefined && (error instanceof TypeError || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'TypeError'))) return true;
  return error instanceof DOMException && error.name === 'TimeoutError';
};

export class EmbeddingClient {
  private static readonly MAX_BATCH_SIZE = 6;
  private static readonly MAX_CONCURRENCY = 3;
  private static readonly BATCH_SIZE_TTL_MS = 10 * 60 * 1000;
  private readonly batchSizeCache = new Map<string, { size: number; updatedAt: number }>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly transport: CompatibleFetch;
  constructor(fetcher?: typeof fetch, private readonly logger: DevLogger = devLogger, options: FetchCompatibilityOptions = {}) { this.transport = new CompatibleFetch(fetcher, options); }
  dispose(): void { this.transport.dispose(); }
  private acquire(signal: AbortSignal): void | Promise<void> {
    signal.throwIfAborted();
    if (this.active < EmbeddingClient.MAX_CONCURRENCY) { this.active++; return; }
    return new Promise<void>((resolve, reject) => {
      const next = () => {
        signal.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        const index = this.waiting.indexOf(next);
        if (index !== -1) this.waiting.splice(index, 1);
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      this.waiting.push(next);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
  async embed(preset: EmbeddingApiPreset, input: string[], signal?: AbortSignal): Promise<number[][]> {
    registerSecrets([preset.apiKey]);
    if (!input.length) return [];
    const started = Date.now();
    const metadata = { requestId: ++requestSequence, channel: preset.name, protocol: 'openai', model: preset.model, stream: false, excludedParams: preset.excludedParams, inputCount: input.length };
    const endpointUrl = requestUrl(preset.baseUrl, { kind: 'embedding' });
    const channelKey = `${endpointUrl}|${preset.model}|${preset.dimensions ?? ''}`;
    let cached = this.batchSizeCache.get(channelKey);
    if (cached && started - cached.updatedAt >= EmbeddingClient.BATCH_SIZE_TTL_MS) {
      this.batchSizeCache.delete(channelKey);
      cached = undefined;
    }
    const state: { httpStatus?: number; batchSize: number; dimensions?: number } = { batchSize: cached?.size ?? EmbeddingClient.MAX_BATCH_SIZE };
    const controller = new AbortController();
    const listeners = [signal, this.transport.signal].filter((source): source is AbortSignal => !!source).map(source => {
      const abort = () => controller.abort(source.reason);
      source.addEventListener('abort', abort, { once: true });
      if (source.aborted) abort();
      return { source, abort };
    });
    const fail = (error: unknown): never => {
      if (!controller.signal.aborted) controller.abort(error);
      throw controller.signal.reason;
    };
    const embedChunk = async (chunk: string[], allowRetry = true): Promise<number[][]> => {
      let httpStatus: number | undefined, fetchStarted = false;
      try {
        controller.signal.throwIfAborted();
        const payload = excludeParams({ model: preset.model, input: chunk, ...(preset.dimensions != null ? { dimensions: preset.dimensions } : {}) }, preset.excludedParams);
        const url = new URL(endpointUrl, typeof document !== 'undefined' ? document.baseURI : undefined).href;
        const permit = this.acquire(controller.signal);
        if (permit) await permit;
        let vectors: number[][];
        try {
          controller.signal.throwIfAborted();
          vectors = await withTimeout(preset.timeoutSec, controller.signal, async requestSignal => {
            const init = { method: 'POST', headers: headers(preset), body: JSON.stringify(payload), signal: requestSignal };
            fetchStarted = true;
            const rawResponse = await this.transport.fetch(url, init);
            httpStatus = rawResponse.status;
            state.httpStatus = httpStatus;
            const response = await checkedResponse(rawResponse);
            const responseText = await response.text();
            this.logger.log('debug', 'embed', 'Embedding HTTP 响应', { httpStatus, responseLength: responseText.length, batchSize: chunk.length });
            const data = JSON.parse(responseText) as { data?: Array<{ index: number; embedding: number[] }> };
            const rows = data.data?.sort((a, b) => a.index - b.index);
            if (!rows || rows.length !== chunk.length || rows.some((row, index) => row.index !== index || !Array.isArray(row.embedding) || !row.embedding.length || row.embedding.some(n => !Number.isFinite(n))) || rows.some(row => row.embedding.length !== rows[0].embedding.length)) throw new Error('Embedding 返回格式或维度无效');
            return rows.map(row => row.embedding);
          });
        } finally { this.release(); }
        controller.signal.throwIfAborted();
        const dimensions = state.dimensions ?? vectors[0].length;
        if (vectors.some(vector => vector.length !== dimensions)) throw new Error('Embedding 分批返回维度不一致');
        state.dimensions = dimensions;
        return vectors;
      } catch (error) {
        if (controller.signal.aborted || !allowRetry || !isRetryableEmbedError(httpStatus, error, fetchStarted)) return fail(error);
        if (chunk.length > 1) {
          const mid = Math.ceil(chunk.length / 2);
          state.batchSize = Math.min(state.batchSize, Math.max(1, Math.floor(chunk.length / 2)));
          this.batchSizeCache.set(channelKey, { size: state.batchSize, updatedAt: Date.now() });
          this.logger.log('warn', 'embed', 'Embedding 批处理遇网关超时，折半拆批重试', { batchSize: chunk.length, split: [mid, chunk.length - mid], httpStatus });
          const halves = await Promise.allSettled([embedChunk(chunk.slice(0, mid)), embedChunk(chunk.slice(mid))]);
          return halves.flatMap(half => half.status === 'fulfilled' ? half.value : fail(half.reason));
        }
        this.logger.log('warn', 'embed', 'Embedding 单条请求遇网关抖动，重试一次', { httpStatus });
        return embedChunk(chunk, false);
      }
    };
    this.logger.log('info', 'embed', 'Embedding 请求开始', metadata);
    try {
      const result: number[][] = new Array(input.length);
      let offset = 0;
      const tasks = Array.from({ length: Math.min(EmbeddingClient.MAX_CONCURRENCY, Math.ceil(input.length / state.batchSize)) }, async () => {
        while (offset < input.length) {
          controller.signal.throwIfAborted();
          const start = offset, chunk = input.slice(start, start + state.batchSize);
          offset += chunk.length;
          const vectors = await embedChunk(chunk);
          vectors.forEach((vector, index) => { result[start + index] = vector; });
        }
      });
      const outcomes = await Promise.allSettled(tasks);
      for (const outcome of outcomes) if (outcome.status === 'rejected') fail(outcome.reason);
      controller.signal.throwIfAborted();
      this.logger.log('info', 'embed', 'Embedding 请求完成', { ...metadata, durationMs: Date.now() - started, httpStatus: state.httpStatus, vectors: result.length, dimensions: result[0]?.length });
      return result;
    } catch (error) { this.logger.log('error', 'embed', 'Embedding 请求或 JSON 解析失败', { requestId: metadata.requestId, protocol: metadata.protocol, endpoint: 'embedding', durationMs: Date.now() - started, httpStatus: state.httpStatus, error: requestErrorForLog(error, this.logger.debugLogging) }); throw error; }
    finally { for (const { source, abort } of listeners) source.removeEventListener('abort', abort); }
  }
  fetchModels(preset: EmbeddingApiPreset): Promise<string[]> { return fetchModelIds(preset, this.transport, this.logger); }
  async testPreset(preset: EmbeddingApiPreset): Promise<PresetTestResult> {
    const started = Date.now();
    try { const [vector] = await this.embed(preset, ['ChronoWeave 测试']); return { ok: true, latencyMs: Date.now() - started, detail: 'Embedding 连通成功', dimensions: vector.length }; }
    catch (error) { return { ok: false, latencyMs: Date.now() - started, detail: redactText(String(error)) }; }
  }
}

export class RerankClient {
  private readonly transport: CompatibleFetch;
  constructor(fetcher?: typeof fetch, private readonly logger: DevLogger = devLogger, options: FetchCompatibilityOptions = {}) { this.transport = new CompatibleFetch(fetcher, options); }
  dispose(): void { this.transport.dispose(); }
  async rerank(preset: RerankApiPreset, query: string, documents: string[], signal?: AbortSignal): Promise<Array<{ index: number; relevanceScore: number }>> {
    registerSecrets([preset.apiKey]);
    this.transport.signal.throwIfAborted(); signal?.throwIfAborted();
    if (!documents.length) return [];
    const url = requestUrl(preset.baseUrl, { kind: 'rerank' });
    const payload = excludeParams({ model: preset.model, query, documents, top_n: Math.min(documents.length, Math.max(1, Math.floor(preset.topN || documents.length))) }, preset.excludedParams);
    const started = Date.now();
    let httpStatus: number | undefined;
    const requestId = ++requestSequence;
    this.logger.log('info', 'recall', 'Rerank 请求开始', { requestId, channel: preset.name, model: preset.model, documents: documents.length });
    try {
      const rows = await withTimeout(preset.timeoutSec, [signal, this.transport.signal], async requestSignal => {
        const response = await this.transport.fetch(url, { method: 'POST', headers: headers(preset), body: JSON.stringify(payload), signal: requestSignal });
        httpStatus = response.status;
        await checkedResponse(response);
        const responseText = await response.text();
        let data: { results?: unknown; data?: unknown };
        try { data = JSON.parse(responseText) as typeof data; }
        catch {
          const preview = redactText(responseText).replace(/\s+/g, ' ').slice(0, 120);
          throw new Error(`Rerank JSON 解析失败（响应非有效 JSON：${preview}）`);
        }
        const results = data.results ?? data.data;
        if (!Array.isArray(results)) throw new Error('Rerank 返回格式无效');
        const seen = new Set<number>();
        return results.map(row => {
          if (!row || typeof row !== 'object') throw new Error('Rerank 返回格式无效');
          const index = row.index, relevanceScore = row.relevance_score ?? row.score;
          if (!Number.isInteger(index) || index < 0 || index >= documents.length || seen.has(index) || typeof relevanceScore !== 'number' || !Number.isFinite(relevanceScore)) throw new Error('Rerank 返回索引或分数无效');
          seen.add(index);
          return { index: index as number, relevanceScore: relevanceScore as number };
        }).sort((a, b) => b.relevanceScore - a.relevanceScore);
      });
      this.logger.log('info', 'recall', 'Rerank 请求完成', { durationMs: Date.now() - started, results: rows.length });
      return rows;
    } catch (error) { this.logger.log('error', 'recall', 'Rerank 请求或 JSON 解析失败', { error: requestErrorForLog(error, this.logger.debugLogging), httpStatus, requestId, endpoint: 'rerank', durationMs: Date.now() - started }); throw error; }
  }
  fetchModels(preset: RerankApiPreset): Promise<string[]> { return fetchModelIds(preset, this.transport, this.logger); }
  async testPreset(preset: RerankApiPreset): Promise<PresetTestResult> {
    const started = Date.now();
    try { const rows = await this.rerank(preset, '测试查询', ['ChronoWeave 记忆测试', '无关文本']); return { ok: rows.length > 0, latencyMs: Date.now() - started, detail: rows.length ? 'Rerank 连通成功' : 'Rerank 返回空结果' }; }
    catch (error) { return { ok: false, latencyMs: Date.now() - started, detail: redactText(String(error)) }; }
  }
}

import type { DevLogEntry, DevLogLevel, DevLogScope } from '../types/runtime';
import type { MemoGraphSettings } from '../types/settings';
import { createDefaultSettings } from '../types/settings';

type LogConfig = MemoGraphSettings['developer'];
const sensitiveKey = /^(?:api[-_]?key|authorization|x-api-key|x-goog-api-key)$/i;
const secrets = new Set<string>();
let registeredSecrets: string[] = [];
export function registerSecrets(values: string[]): void {
  for (const value of values) if (value.trim()) {
    const jsonEscaped = JSON.stringify(value).slice(1, -1);
    secrets.add(value);
    secrets.add(jsonEscaped);
    secrets.add(jsonEscaped.replace(/\//g, '\\/'));
    secrets.add(encodeURIComponent(value));
    secrets.add(new URLSearchParams({ k: value }).toString().slice(2));
  }
  registeredSecrets = [...secrets].sort((a, b) => b.length - a.length);
}
function redactSensitiveKeyValues(text: string): string {
  const prefix = /((?:\\*["'])?(?:api[-_]?key|authorization|x-api-key|x-goog-api-key)(?:\\*["'])?\s*[:=][ \t]*)/gi;
  const parts: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = prefix.exec(text))) {
    let pos = prefix.lastIndex;
    if (text[pos] === '\r' || text[pos] === '\n') {
      let next = pos;
      while (next < text.length && /\s/.test(text[next])) next++;
      pos = next;
    }
    const crossedNewline = pos !== prefix.lastIndex;
    let end = pos;
    while (text[end] === '\\') end++;
    const n = end - pos;
    const quote = text[end];
    if (quote === '"' || quote === "'") {
      const valueStart = end;
      end++;
      let firstNewline = -1;
      let closed = false;
      let slashes = 0;
      while (end < text.length) {
        const char = text[end];
        if (firstNewline < 0 && (char === '\r' || char === '\n')) firstNewline = end;
        end++;
        if (char === quote && slashes >= n && (slashes - n) % (2 * (n + 1)) === 0) { closed = true; break; }
        slashes = char === '\\' ? slashes + 1 : 0;
      }
      if (!closed) {
        end = valueStart;
        while (end < text.length) {
          if (text[end] === '\r' || text[end] === '\n') {
            const nextLine = end + (text[end] === '\r' && text[end + 1] === '\n' ? 2 : 1);
            if (/^[ \t]*(?:(?:\\*["'])?[A-Za-z_][A-Za-z0-9_.-]*(?:\\*["'])?[ \t]*[:=][ \t]*[^\s=]|(?:\\*["'])(?:api[-_]?key|authorization|x-api-key|x-goog-api-key)(?:\\*["'])\s*[:=])/i.test(text.slice(nextLine))) break;
            end = nextLine;
          } else end++;
        }
      }
      if (closed && firstNewline >= 0) {
        const closingStart = end - n - 1;
        const trailingKey = /(?:\\*["'])?(?:api[-_]?key|authorization|x-api-key|x-goog-api-key)(?:\\*["'])?\s*[:=]\s*$/i.exec(text.slice(firstNewline, closingStart));
        if (trailingKey) {
          end = firstNewline + trailingKey.index;
          const lineBreak = /(?:\r\n|\r|\n)[ \t]*$/.exec(text.slice(valueStart, end));
          if (lineBreak) end -= lineBreak[0].length;
        } else if (/^\\*["'](?:api[-_]?key|authorization|x-api-key|x-goog-api-key)\\*["']\s*[:=]/i.test(text.slice(closingStart))) {
          end = closingStart;
          const lineBreak = /(?:\r\n|\r|\n)[ \t]*$/.exec(text.slice(valueStart, end));
          if (lineBreak) end -= lineBreak[0].length;
        }
      }
      if (crossedNewline && /^\s*[:=]/.test(text.slice(end))) continue;
    } else {
      end = pos;
      while (end < text.length && !/[\r\n,;}&\]]/.test(text[end])) end++;
      if (end === pos) continue;
      if (crossedNewline && /^[A-Za-z_][A-Za-z0-9_.-]*[ \t]*[:=][ \t]*[^\s=]/.test(text.slice(pos, end))) continue;
    }
    parts.push(text.slice(cursor, pos), '[REDACTED]');
    cursor = end;
    prefix.lastIndex = end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}
export function redactText(text: string): string {
  for (const secret of registeredSecrets) text = text.split(secret).join('[REDACTED]');
  text = text
    .replace(/\bBearer\s+(?:\[REDACTED\]|[^\s"'<>;,}\]]+)/gi, 'Bearer [REDACTED]')
    .replace(/([?&]key=)[^&#\s"'<>]*/gi, '$1[REDACTED]');
  return redactSensitiveKeyValues(text)
    .replace(/(Incorrect API key provided:\s*)[^\s"',.}]+/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{10,}|key-[A-Za-z0-9_-]{6,})/g, '[REDACTED]');
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// A provider error can travel through multiple services. Preserve its message for
// retries and callers while keeping echoed request bodies out of every log sink.
const requestErrors = new WeakMap<object, { category: string; stack: string }>();
export function requestErrorForLog(error: unknown, debug: boolean) {
  const category = error instanceof SyntaxError ? 'SyntaxError' : error instanceof TypeError ? 'TypeError'
    : error instanceof DOMException && ['AbortError', 'TimeoutError'].includes(error.name) ? error.name : 'Error';
  const safe = { category, stack: new Error(category).stack ?? category };
  if (error && typeof error === 'object') requestErrors.set(error, safe);
  return debug ? { ...safe, summary: redactText(String(error)).slice(0, 500) } : safe;
}

/** Redact before buffering, notifying subscribers, exporting or touching the console. */
export function redact(value: unknown, ancestors = new Set<object>()): unknown {
  if (typeof value === 'string') {
    // Decode serialized/nested JSON so escaped credential fields receive identical redaction.
    if (/^\s*[\[{"]/.test(value)) {
      try { return JSON.stringify(redact(JSON.parse(value), ancestors)); }
      catch { /* Ordinary messages and incomplete JSON are handled as text below. */ }
    }
    return redactText(value);
  }
  if (typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function') return redactText(String(value));
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  const source = requestErrors.get(value) ?? (value instanceof Error ? { ...value, name: value.name, message: value.message, stack: value.stack } : value);
  const result = Array.isArray(source)
    ? source.map(item => redact(item, ancestors))
    : Object.fromEntries(Object.entries(source).map(([key, item]) => [redactText(key), sensitiveKey.test(key.trim()) ? '[REDACTED]' : redact(item, ancestors)]));
  ancestors.delete(value);
  return result;
}

export class DevLogger {
  private entries: DevLogEntry[] = Object.freeze([]) as unknown as DevLogEntry[];
  private config: LogConfig;
  private sequence = 0;
  private readonly listeners = new Set<(entries: DevLogEntry[]) => void>();
  private notificationPending = false;
  constructor(config: Partial<LogConfig> = {}) { this.config = createDefaultSettings().developer; this.configure(config); }
  configure(config: Partial<LogConfig>): void {
    this.config = { ...createDefaultSettings().developer, ...config };
    this.config.maxLogEntries = Number.isFinite(this.config.maxLogEntries) && this.config.maxLogEntries > 0 ? Math.max(1, Math.floor(this.config.maxLogEntries)) : 500;
    this.entries = Object.freeze(this.entries.slice(-this.config.maxLogEntries)) as unknown as DevLogEntry[];
    this.notify();
  }
  getEntries(): DevLogEntry[] { return this.entries; }
  get debugLogging(): boolean { return this.config.debugLogging; }
  subscribe(listener: (entries: DevLogEntry[]) => void): () => void {
    this.listeners.add(listener); this.deliver(listener);
    return () => this.listeners.delete(listener);
  }
  private deliver(listener: (entries: DevLogEntry[]) => void): void {
    try { listener(this.entries); } catch { /* Isolate diagnostic subscribers. */ }
  }
  private notify(): void { for (const listener of this.listeners) this.deliver(listener); }
  private scheduleNotify(): void {
    if (this.notificationPending || !this.listeners.size) return;
    this.notificationPending = true;
    queueMicrotask(() => { this.notificationPending = false; this.notify(); });
  }
  log(level: DevLogLevel, scope: DevLogScope, message: string, detail?: unknown): void {
    if (level === 'debug' && !this.config.debugLogging) return;
    const entry: DevLogEntry = freeze({ id: `log_${Date.now()}_${++this.sequence}`, timestamp: Date.now(), level, scope, message: String(redact(message)), ...(detail === undefined ? {} : { detail: redact(detail) }) });
    this.entries = Object.freeze([...this.entries.slice(Math.max(0, this.entries.length - this.config.maxLogEntries + 1)), entry]) as unknown as DevLogEntry[];
    if (this.config.mirrorToConsole) {
      try { console[level](`[ChronoWeave][${scope}]`, entry.message, ...(entry.detail === undefined ? [] : [entry.detail])); }
      catch { /* Isolate console implementations. */ }
    }
    this.scheduleNotify();
  }
  clear(): void { this.entries = Object.freeze([]) as unknown as DevLogEntry[]; this.notify(); }
  exportText(): string { return this.entries.map(e => `${new Date(e.timestamp).toISOString()} ${e.level.toUpperCase()} [${e.scope}] ${e.message}${e.detail === undefined ? '' : ` ${JSON.stringify(e.detail)}`}`).join('\n'); }
  exportJson(): string { return JSON.stringify(this.entries, null, 2); }
}

export const devLogger = new DevLogger({ mirrorToConsole: false });

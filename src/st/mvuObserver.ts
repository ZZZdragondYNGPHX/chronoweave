import { canonicalJson, hashJson } from '../core/hash';
import { devLogger, type DevLogger } from '../core/devLogger';
import type { ChatMessage, HostBridge } from './hostBridge';

interface MvuApi {
  getMvuData?: (options: { type: 'message'; message_id: number }) => unknown | Promise<unknown>;
  events?: { VARIABLE_UPDATE_ENDED?: string };
}
export interface MvuSnapshot { detected: boolean; valid: boolean; value: Record<string, unknown> | null; hash: string; warning?: string }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export async function readMvuSnapshot(floorId: number, message: ChatMessage, logger: DevLogger = devLogger): Promise<MvuSnapshot> {
  const mvu = (globalThis as typeof globalThis & { Mvu?: MvuApi }).Mvu;
  let value: unknown = message.variables;
  try {
    if (mvu?.getMvuData) value = await mvu.getMvuData({ type: 'message', message_id: floorId });
    if (value == null && message.variables != null) value = message.variables;
    if (value == null) return { detected: !!mvu?.getMvuData, valid: false, value: null, hash: hashJson(null), ...(mvu?.getMvuData ? { warning: 'MVU 返回空数据' } : {}) };
    if (record(value) && 'stat_data' in value) value = value.stat_data;
    if (!record(value) || !Object.keys(value).length) return { detected: true, valid: false, value: null, hash: hashJson(null), warning: 'MVU 数据为空或格式无效' };
    const snapshot = structuredClone(value);
    return { detected: true, valid: true, value: snapshot, hash: hashJson(snapshot) };
  } catch (error) { logger.log('warn', 'mvu', 'MVU 快照读取失败', { floorId, error }); return { detected: true, valid: false, value: null, hash: hashJson(null), warning: `MVU 读取失败: ${String(error)}` }; }
}
export function diffMvu(before: unknown, after: unknown, deep = true): string {
  const changes: string[] = [];
  const walk = (left: unknown, right: unknown, path: string) => {
    if (left === right || (left !== undefined && right !== undefined && canonicalJson(left) === canonicalJson(right))) return;
    if (deep && ((record(left) && record(right)) || (Array.isArray(left) && Array.isArray(right)))) {
      for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) walk((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
    } else changes.push(`${path || '$'}: ${left === undefined ? '(absent)' : canonicalJson(left)} -> ${right === undefined ? '(absent)' : canonicalJson(right)}`);
  };
  walk(before, after, '');
  return changes.join('\n');
}
export class MvuObserver {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly hashes = new Map<string, string>();
  private readonly tracked = new Map<string, { chatId: string; floorId: number; swipeId: number }>();
  private readonly waiting = new Map<string, Set<() => void>>();
  private readonly detach: Array<() => void> = [];
  private revision = 0;
  private scanning: Promise<void> = Promise.resolve();
  constructor(private readonly host: HostBridge, private readonly debounceMs: () => number, private readonly onChange: (floorId: number, snapshot: MvuSnapshot) => Promise<void> | void, private readonly onError: (error: unknown) => void, private readonly logger: DevLogger = devLogger) {}
  private key(chatId: string, floorId: number, swipeId: number): string { return JSON.stringify([chatId, floorId, swipeId]); }
  async track(chatId: string, floorId: number, swipeId: number, snapshot?: MvuSnapshot): Promise<void> {
    const key = this.key(chatId, floorId, swipeId);
    const revision = this.revision;
    this.tracked.set(key, { chatId, floorId, swipeId });
    const value = snapshot ?? await readMvuSnapshot(floorId, this.host.chat[floorId], this.logger);
    if (revision === this.revision && chatId === this.host.chatId && swipeId === (this.host.chat[floorId]?.swipe_id ?? 0) && !this.hashes.has(key)) this.hashes.set(key, value.hash);
  }
  private async scan(): Promise<void> {
    const revision = this.revision, chatId = this.host.chatId;
    if (!chatId) return;
    const floors = new Set([...this.tracked.values()].filter(item => item.chatId === chatId).map(item => item.floorId));
    for (let floorId = Math.max(0, this.host.chat.length - 10); floorId < this.host.chat.length; floorId++) floors.add(floorId);
    for (const floorId of floors) {
      const message = this.host.chat[floorId];
      if (!message) continue;
      const swipeId = message.swipe_id ?? 0, key = this.key(chatId, floorId, swipeId);
      const snapshot = await readMvuSnapshot(floorId, message, this.logger);
      if (revision !== this.revision || chatId !== this.host.chatId) return;
      if (swipeId !== (this.host.chat[floorId]?.swipe_id ?? 0)) continue;
      const previous = this.hashes.get(key);
      this.tracked.set(key, { chatId, floorId, swipeId }); this.hashes.set(key, snapshot.hash);
      if (previous === undefined || previous === snapshot.hash || !snapshot.valid) continue;
      this.logger.log('info', 'mvu', 'MVU 变更归属', { chatId, floorId, swipeId, previousHash: previous, hash: snapshot.hash });
      for (const notify of [...this.waiting.get(key) ?? []]) notify();
      clearTimeout(this.pending.get(key));
      this.pending.set(key, setTimeout(() => {
        this.pending.delete(key);
        if (revision !== this.revision || chatId !== this.host.chatId || swipeId !== (this.host.chat[floorId]?.swipe_id ?? 0)) return;
        void Promise.resolve(this.onChange(floorId, snapshot)).catch(this.onError);
      }, Math.max(0, this.debounceMs())));
    }
  }
  start(): void {
    const listener = () => { this.scanning = this.scanning.then(() => this.scan()).catch(this.onError); };
    const mvu = (globalThis as typeof globalThis & { Mvu?: MvuApi }).Mvu;
    const eventNames = new Set(['VARIABLE_UPDATE_ENDED', mvu?.events?.VARIABLE_UPDATE_ENDED ?? 'mag_variable_update_ended']);
    for (const event of eventNames) this.detach.push(this.host.on(event, listener));
    const chatId = this.host.chatId;
    if (chatId) this.scanning = Promise.all(this.host.chat.slice(-10).map((message, index, recent) => {
      const floorId = this.host.chat.length - recent.length + index;
      return this.track(chatId, floorId, message.swipe_id ?? 0);
    })).then(() => undefined).catch(this.onError);
  }
  async waitForUpdate(chatId: string, floorId: number, swipeId: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    void this.track(chatId, floorId, swipeId).catch(this.onError);
    const key = this.key(chatId, floorId, swipeId);
    return new Promise((resolve, reject) => {
      const finish = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(signal?.reason ?? new DOMException('已取消', 'AbortError')); };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      const cleanup = () => { clearTimeout(timer); const listeners = this.waiting.get(key); listeners?.delete(finish); if (!listeners?.size) this.waiting.delete(key); signal?.removeEventListener('abort', abort); };
      const listeners = this.waiting.get(key) ?? new Set(); listeners.add(finish); this.waiting.set(key, listeners);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  cancelFloors(chatId: string, floorIds: ReadonlySet<number>): void {
    for (const [key, item] of this.tracked) {
      if (item.chatId !== chatId || !floorIds.has(item.floorId)) continue;
      clearTimeout(this.pending.get(key)); this.pending.delete(key);
      this.hashes.delete(key); this.tracked.delete(key);
      for (const finish of [...this.waiting.get(key) ?? []]) finish();
    }
  }
  reset(): void {
    this.revision++;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear(); this.hashes.clear(); this.tracked.clear();
    for (const listeners of [...this.waiting.values()]) for (const finish of [...listeners]) finish();
  }
  stop(): void { for (const off of this.detach) off(); this.detach.length = 0; this.reset(); }
}

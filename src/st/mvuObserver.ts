import { canonicalJson, hashJson } from '../core/hash';
import { devLogger, type DevLogger } from '../core/devLogger';
import type { ChatMessage, HostBridge } from './hostBridge';

interface MvuApi {
  getMvuData?: (options: { type: 'message'; message_id: number }) => unknown | Promise<unknown>;
  events?: { VARIABLE_UPDATE_ENDED?: string; VARIABLE_INITIALIZED?: string };
}
export interface MvuSnapshot { detected: boolean; valid: boolean; value: Record<string, unknown> | null; hash: string; warning?: string; warningLogged?: boolean }
interface MvuEventFloor { floorId: number; message: ChatMessage; swipeId: number; generation: number }
interface MvuEventContext { revision: number; chatId: string; floor: MvuEventFloor; eventState: { anyChanged: boolean; startedAt: number } }
interface MvuRescan { message: ChatMessage; nextAt: number; scan: () => void }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isEmptyRecord = (value: unknown): boolean => record(value) && !Object.keys(value).length;
const MVU_SHELL_KEYS = new Set(['display_data', 'delta_data', 'initialized_lorebooks', 'schema']);
function isEmptyMvuContainer(value: unknown): boolean {
  if (value == null || isEmptyRecord(value)) return true;
  if (!record(value)) return false;
  if ('stat_data' in value) return value.stat_data == null || isEmptyRecord(value.stat_data);
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(key => MVU_SHELL_KEYS.has(key));
}
export async function readMvuSnapshot(floorId: number, message: ChatMessage, logger: DevLogger = devLogger): Promise<MvuSnapshot> {
  const mvu = (globalThis as typeof globalThis & { Mvu?: MvuApi }).Mvu;
  try {
    const hasApi = typeof mvu?.getMvuData === 'function';
    const apiValue = hasApi ? await mvu.getMvuData!({ type: 'message', message_id: floorId }) : undefined;
    let value = apiValue;
    if (isEmptyMvuContainer(apiValue)) {
      const msgValue = Array.isArray(message.variables) ? message.variables[message.swipe_id ?? 0] : message.variables;
      if (isEmptyMvuContainer(msgValue) || !record(msgValue) || !('stat_data' in msgValue)) return { detected: false, valid: false, value: null, hash: hashJson(null) };
      value = msgValue;
    }
    if (record(value) && 'stat_data' in value) value = value.stat_data;
    if (!record(value) || !Object.keys(value).length) return { detected: true, valid: false, value: null, hash: hashJson(null), warning: 'MVU 数据格式无效' };
    const snapshot = structuredClone(value);
    return { detected: true, valid: true, value: snapshot, hash: hashJson(snapshot) };
  } catch (error) { logger.log('warn', 'mvu', 'MVU 快照读取失败', { floorId, error }); return { detected: true, valid: false, value: null, hash: hashJson(null), warning: `MVU 读取失败: ${String(error)}`, warningLogged: true }; }
}
export async function findPreviousValidMvuSnapshot(chat: ReadonlyArray<ChatMessage | undefined>, floorId: number, logger: DevLogger = devLogger, shouldContinue?: () => boolean): Promise<MvuSnapshot | null> {
  const seen = new Map<number, { message: ChatMessage | undefined; swipeId: number }>();
  let rescans = 0;
  const nearestChangedFloor = (fromFloorId: number): number | null => {
    for (let index = floorId - 1; index >= fromFloorId; index--) {
      const recorded = seen.get(index);
      if (recorded && (chat[index] !== recorded.message || (chat[index]?.swipe_id ?? 0) !== recorded.swipeId)) return index;
    }
    return null;
  };
  for (let previousFloorId = floorId - 1; previousFloorId >= 0; previousFloorId--) {
    if (shouldContinue?.() === false) return null;
    const message = chat[previousFloorId];
    seen.set(previousFloorId, { message, swipeId: message?.swipe_id ?? 0 });
    const snapshot = message ? await readMvuSnapshot(previousFloorId, message, logger) : null;
    if (shouldContinue?.() === false) return null;
    const changed = nearestChangedFloor(previousFloorId);
    if (changed !== null) {
      if (++rescans > 3) return null;
      previousFloorId = changed + 1;
      continue;
    }
    if (snapshot?.valid) return snapshot;
  }
  return null;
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
  private readonly pending = new Map<string, { timer: ReturnType<typeof setTimeout>; message: ChatMessage }>();
  private readonly hashes = new Map<string, { hash: string; valid: boolean; message: ChatMessage }>();
  private readonly completedUpdates = new Map<string, ChatMessage>();
  private readonly floorGenerations = new Map<string, number>();
  private readonly tracked = new Map<string, { chatId: string; floorId: number; swipeId: number; explicit: number }>();
  private historicalBaseline?: { chatId: string; floorId: number; swipeId: number; message: ChatMessage; hash: string; valid: boolean };
  private trackSequence = 0;
  private readonly waiting = new Map<string, Set<{ message: ChatMessage; finish: () => void }>>();
  private readonly detach: Array<() => void> = [];
  private revision = 0;
  private lastChange?: { chatId: string; floorId: number; at: number };
  private scanning: Promise<void> = Promise.resolve();
  private readonly rescanStates = new Map<string, Set<MvuRescan>>();
  private readonly rescanTimers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(private readonly host: HostBridge, private readonly debounceMs: () => number, private readonly onChange?: (floorId: number, snapshot: MvuSnapshot) => Promise<void> | void, private readonly onError: (error: unknown) => void = () => {}, private readonly logger: DevLogger = devLogger) {}
  private key(chatId: string, floorId: number, swipeId: number): string { return JSON.stringify([chatId, floorId, swipeId]); }
  private floorKey(chatId: string, floorId: number): string { return JSON.stringify([chatId, floorId]); }
  private clearRescans(floorKey: string): void {
    clearTimeout(this.rescanTimers.get(floorKey)); this.rescanTimers.delete(floorKey); this.rescanStates.delete(floorKey);
  }
  private scheduleRescans(floorKey: string): void {
    clearTimeout(this.rescanTimers.get(floorKey)); this.rescanTimers.delete(floorKey);
    const states = this.rescanStates.get(floorKey);
    if (!states?.size) { this.rescanStates.delete(floorKey); return; }
    const nextAt = Math.min(...[...states].map(state => state.nextAt));
    if (!Number.isFinite(nextAt)) return;
    // 各事件保留自己的截止时间，同楼只为最早到期的复扫设置计时器。
    this.rescanTimers.set(floorKey, setTimeout(() => {
      this.rescanTimers.delete(floorKey);
      for (const state of states) if (state.nextAt <= Date.now()) { state.nextAt = Infinity; state.scan(); }
      this.scheduleRescans(floorKey);
    }, Math.max(0, nextAt - Date.now())));
  }
  private pruneTracked(): void {
    const chatId = this.host.chatId, start = Math.max(0, this.host.chat.length - 12);
    const explicit = new Set([...this.tracked].filter(([, item]) => item.chatId === chatId && item.explicit > 0).sort((a, b) => b[1].explicit - a[1].explicit).slice(0, 12).map(([key]) => key));
    for (const [key, item] of this.tracked) {
      if (this.waiting.has(key)) continue;
      const message = this.host.chat[item.floorId];
      if (item.chatId === chatId && message && item.swipeId === (message.swipe_id ?? 0) && (item.floorId >= start || explicit.has(key))) continue;
      this.tracked.delete(key); this.hashes.delete(key); this.completedUpdates.delete(key);
    }
  }
  async track(chatId: string, floorId: number, swipeId: number, snapshot?: MvuSnapshot, message = this.host.chat[floorId], explicit = true): Promise<void> {
    const key = this.key(chatId, floorId, swipeId);
    const revision = this.revision;
    if (!message) return;
    this.tracked.set(key, { chatId, floorId, swipeId, explicit: explicit ? ++this.trackSequence : this.tracked.get(key)?.explicit ?? 0 });
    this.pruneTracked();
    const value = snapshot ?? await readMvuSnapshot(floorId, message, this.logger);
    if (this.tracked.has(key) && revision === this.revision && chatId === this.host.chatId && message === this.host.chat[floorId] && swipeId === (message.swipe_id ?? 0)) {
      if (this.hashes.get(key)?.message !== message) this.hashes.set(key, { hash: value.hash, valid: value.valid, message });
      this.trackHistoricalBaseline(chatId, floorId, value, message);
    }
  }
  trackHistoricalBaseline(chatId: string, floorId: number, snapshot: MvuSnapshot, message = this.host.chat[floorId]): void {
    if (!snapshot.valid || !message || chatId !== this.host.chatId || message !== this.host.chat[floorId]) return;
    if (this.historicalBaseline?.chatId === chatId && this.historicalBaseline.floorId <= floorId) return;
    this.historicalBaseline = { chatId, floorId, swipeId: message.swipe_id ?? 0, message, hash: snapshot.hash, valid: snapshot.valid };
  }
  private async checkHistoricalChange(chatId: string, eventState: MvuEventContext['eventState']): Promise<void> {
    const baseline = this.historicalBaseline;
    if (!baseline || baseline.chatId !== chatId || baseline.floorId >= this.host.chat.length - 12) return;
    const revision = this.revision, message = this.host.chat[baseline.floorId];
    if (!message) { eventState.anyChanged = true; return; }
    const snapshot = await readMvuSnapshot(baseline.floorId, message, this.logger);
    if (revision !== this.revision || chatId !== this.host.chatId || message !== this.host.chat[baseline.floorId]) return;
    if (baseline.message !== message || baseline.swipeId !== (message.swipe_id ?? 0) || baseline.hash !== snapshot.hash || baseline.valid !== snapshot.valid) {
      eventState.anyChanged = true;
      this.lastChange = { chatId, floorId: baseline.floorId, at: eventState.startedAt };
    }
    Object.assign(baseline, { message, swipeId: message.swipe_id ?? 0, hash: snapshot.hash, valid: snapshot.valid });
  }
  private async scan(context: MvuEventContext, isActive: () => boolean, confirmations?: Array<() => void>): Promise<boolean> {
    const { revision, chatId, floor: { floorId, message, swipeId, generation } } = context;
    const isCurrent = () => revision === this.revision && chatId === this.host.chatId && message === this.host.chat[floorId] && swipeId === (message.swipe_id ?? 0) && generation === (this.floorGenerations.get(this.floorKey(chatId, floorId)) ?? 0);
    if (!isActive() || !isCurrent()) return true;
    const key = this.key(chatId, floorId, swipeId);
    const snapshot = await readMvuSnapshot(floorId, message, this.logger);
    if (!isActive() || !isCurrent()) return true;
    if (this.historicalBaseline?.chatId === chatId && this.historicalBaseline.floorId === floorId) Object.assign(this.historicalBaseline, { message, swipeId, hash: snapshot.hash, valid: snapshot.valid });
    const entry = this.hashes.get(key);
    const previousValidHash = entry?.message === message && entry.valid ? entry.hash : undefined;
    const hadInvalidEntry = entry?.message === message && !entry.valid;
    let previousSnapshot: MvuSnapshot | null = null;
    if (snapshot.valid && previousValidHash === undefined && floorId > 0) {
      previousSnapshot = await findPreviousValidMvuSnapshot(this.host.chat, floorId, this.logger, () => isActive() && isCurrent());
    }
    if (!isActive() || !isCurrent()) return true;
    this.tracked.set(key, { chatId, floorId, swipeId, explicit: this.tracked.get(key)?.explicit ?? 0 });
    if (snapshot.valid || previousValidHash === undefined) this.hashes.set(key, { hash: snapshot.hash, valid: snapshot.valid, message });
    const changed = snapshot.valid && (previousValidHash !== undefined ? snapshot.hash !== previousValidHash : floorId === 0 || !previousSnapshot?.valid || snapshot.hash !== previousSnapshot.hash);
    const confirm = () => {
      this.completedUpdates.set(key, message);
      for (const waiter of [...this.waiting.get(key) ?? []]) if (waiter.message === message) waiter.finish();
    };
    if (!changed) {
      if (snapshot.valid) confirmations?.push(() => {
        const { eventState } = context;
        const companionEvent = this.lastChange && this.lastChange.chatId === chatId && this.lastChange.floorId !== floorId && this.lastChange.at <= eventState.startedAt && eventState.startedAt - this.lastChange.at <= 50;
        if (isActive() && isCurrent() && !eventState.anyChanged && !companionEvent) confirm();
      });
      return false;
    }
    context.eventState.anyChanged = true;
    this.lastChange = { chatId, floorId, at: context.eventState.startedAt };
    confirm();
    this.clearRescans(this.floorKey(chatId, floorId));
    if ((previousValidHash !== undefined || hadInvalidEntry) && this.onChange) {
      this.logger.log('info', 'mvu', 'MVU 变更归属', { chatId, floorId, swipeId, previousHash: previousValidHash, hash: snapshot.hash });
      clearTimeout(this.pending.get(key)?.timer);
      this.pending.set(key, { message, timer: setTimeout(() => {
        this.pending.delete(key);
        if (!isCurrent()) return;
        void Promise.resolve(this.onChange!(floorId, snapshot)).catch(this.onError);
      }, Math.max(0, this.debounceMs())) });
    }
    return true;
  }
  start(): void {
    const listener = () => {
      const revision = this.revision, chatId = this.host.chatId;
      if (!chatId) return;
      const chat = this.host.chat, eventMaxFloorId = chat.length - 1;
      const eventState = { anyChanged: false, startedAt: Date.now() };
      const eventScans: Array<{ context: MvuEventContext; isActive: () => boolean; finish: () => void }> = [];
      let finalized = false;
      const rescanDelays = [40, 120, 260];
      this.pruneTracked();
      const floorIds = new Set([...this.tracked.values()].filter(item => item.chatId === chatId).map(item => item.floorId));
      for (let floorId = Math.max(0, chat.length - 12); floorId <= eventMaxFloorId; floorId++) floorIds.add(floorId);
      for (const floorId of floorIds) {
        const message = chat[floorId];
        if (!message) continue;
        const floorKey = this.floorKey(chatId, floorId);
        const context: MvuEventContext = { revision, chatId, floor: { floorId, message, swipeId: message.swipe_id ?? 0, generation: this.floorGenerations.get(floorKey) ?? 0 }, eventState };
        const states = this.rescanStates.get(floorKey) ?? new Set<MvuRescan>();
        let step = 0;
        const state: MvuRescan = { message, nextAt: Infinity, scan: () => { this.scanning = this.scanning.then(async () => {
          if (!isActive()) return;
          if (step === rescanDelays.length) {
            if (finalized) return;
            finalized = true;
            const confirmations: Array<() => void> = [];
            // 先读取本事件所有活跃楼层，再统一确认未变化楼层。
            for (const item of eventScans) await this.scan(item.context, item.isActive, confirmations);
            if (!eventState.anyChanged && chat.length > 12 && confirmations.length) await this.checkHistoricalChange(chatId, eventState);
            for (const confirm of confirmations) confirm();
            for (const item of eventScans) item.finish();
            return;
          }
          const completed = await this.scan(context, isActive);
          if (!isActive()) return;
          if (completed || step >= rescanDelays.length) states.delete(state);
          else state.nextAt = eventState.startedAt + rescanDelays[step++];
          this.scheduleRescans(floorKey);
        }).catch(this.onError); } };
        states.add(state); this.rescanStates.set(floorKey, states);
        const isActive = () => this.rescanStates.get(floorKey) === states && states.has(state) && revision === this.revision && chatId === this.host.chatId;
        eventScans.push({ context, isActive, finish: () => { states.delete(state); this.scheduleRescans(floorKey); } });
        state.scan();
      }
    };
    const mvu = (globalThis as typeof globalThis & { Mvu?: MvuApi }).Mvu;
    const eventNames = new Set(['VARIABLE_UPDATE_ENDED', mvu?.events?.VARIABLE_UPDATE_ENDED ?? 'mag_variable_update_ended', mvu?.events?.VARIABLE_INITIALIZED ?? 'mag_variable_initialized']);
    for (const event of eventNames) this.detach.push(this.host.on(event, listener));
    const chatId = this.host.chatId;
    if (chatId) this.scanning = Promise.all([...this.host.chat.slice(-12).map((message, index, recent) => {
      const floorId = this.host.chat.length - recent.length + index;
      return this.track(chatId, floorId, message.swipe_id ?? 0, undefined, message, false);
    }), (async () => {
      const revision = this.revision, chat = [...this.host.chat];
      for (let floorId = 0; floorId < chat.length - 12; floorId++) {
        const snapshot = await readMvuSnapshot(floorId, chat[floorId], this.logger);
        if (revision !== this.revision || chatId !== this.host.chatId) return;
        this.trackHistoricalBaseline(chatId, floorId, snapshot, chat[floorId]);
        if (snapshot.valid) break;
      }
    })()]).then(() => undefined).catch(this.onError);
  }
  hasCompletedUpdate(chatId: string, floorId: number, swipeId: number, message = this.host.chat[floorId]): boolean { return !!message && this.completedUpdates.get(this.key(chatId, floorId, swipeId)) === message; }
  async waitForUpdate(chatId: string, floorId: number, swipeId: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const message = this.host.chat[floorId];
    void this.track(chatId, floorId, swipeId, undefined, message).catch(this.onError);
    const key = this.key(chatId, floorId, swipeId);
    return new Promise((resolve, reject) => {
      const finish = () => { cleanup(); resolve(); };
      const waiter = { message, finish };
      const abort = () => { cleanup(); reject(signal?.reason ?? new DOMException('已取消', 'AbortError')); };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      const cleanup = () => { clearTimeout(timer); const listeners = this.waiting.get(key); listeners?.delete(waiter); if (!listeners?.size) this.waiting.delete(key); signal?.removeEventListener('abort', abort); };
      const listeners = this.waiting.get(key) ?? new Set(); listeners.add(waiter); this.waiting.set(key, listeners);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  cancelFloors(chatId: string, floorIds: ReadonlySet<number>, onlyMessage?: ChatMessage): void {
    for (const floorId of floorIds) {
      const key = this.floorKey(chatId, floorId);
      if (onlyMessage) {
        const states = this.rescanStates.get(key);
        for (const state of states ?? []) if (state.message === onlyMessage) states!.delete(state);
        this.scheduleRescans(key);
      } else {
        this.floorGenerations.set(key, (this.floorGenerations.get(key) ?? 0) + 1);
        this.clearRescans(key);
      }
    }
    for (const [key, item] of this.tracked) {
      if (item.chatId !== chatId || !floorIds.has(item.floorId)) continue;
      const pending = this.pending.get(key);
      if (!onlyMessage || pending?.message === onlyMessage) { clearTimeout(pending?.timer); this.pending.delete(key); }
      if (!onlyMessage || this.hashes.get(key)?.message === onlyMessage) this.hashes.delete(key);
      if (!onlyMessage || this.completedUpdates.get(key) === onlyMessage) this.completedUpdates.delete(key);
      if (!onlyMessage) this.tracked.delete(key);
      for (const waiter of [...this.waiting.get(key) ?? []]) if (!onlyMessage || waiter.message === onlyMessage) waiter.finish();
    }
  }
  reset(): void {
    this.revision++;
    for (const timer of this.rescanTimers.values()) clearTimeout(timer);
    this.rescanTimers.clear(); this.rescanStates.clear();
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    this.pending.clear(); this.hashes.clear(); this.tracked.clear(); this.completedUpdates.clear(); this.floorGenerations.clear();
    this.historicalBaseline = undefined;
    this.lastChange = undefined;
    for (const listeners of [...this.waiting.values()]) for (const waiter of [...listeners]) waiter.finish();
  }
  stop(): void { for (const off of this.detach) off(); this.detach.length = 0; this.reset(); }
}

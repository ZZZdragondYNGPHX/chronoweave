import { normalizeFloorTimeMark } from '../../core/timeline';
import type { FloorDelta, FloorTimeMark, ManualGraphOverrides } from '../../types/graph';
import type { MemoGraphSettings } from '../../types/settings';
import { isAutoTriggerMode, isCovenantStageEnabledForChat, isSentinelEnabledForChat } from '../../types/settings';
import type { ExtractionJobInfo } from '../../types/runtime';
import { applySimulationReceptions, detectSimulationReceptions } from '../../core/simulationLedger';
import { isSimulationEnabledForChat } from '../../types/simulation';
import { projectCovenants } from '../../core/covenantEngine';
import { hashPairedUser } from '../../core/hash';
import { getAuditRestatementDependencies } from '../../core/continuityAuditor';
import { isFloorDeltaValid, projectGraph, stampRestatementDependencies } from '../../core/ledger';
import { projectGraphAsOfFloor } from '../../core/temporal';
import { redactText } from '../../core/devLogger';
import { type ChatMessage } from '../../st/hostBridge';
import { diffMvu, findPreviousValidMvuSnapshot, readMvuSnapshot } from '../../st/mvuObserver';
import { type RuntimeSession, type ExtractionBatch, type Job, type RuntimeActions } from './runtimeSession';

const AUTO_RETRY_LIMIT = 2;

export function isExtractionAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}
interface TimeMarkSnapshot {
  previous?: FloorTimeMark;
  laterSwipes: Map<number, number>;
}
function swipeEventIndex(value: unknown): number | undefined {
  const floor = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof floor === 'number' && Number.isSafeInteger(floor) && floor >= 0) return floor;
}

function isFloorAutoExtractable(floorId: number, message: ChatMessage | undefined, settings: MemoGraphSettings): boolean {
  if (!message || (floorId === 0 && !settings.truncation.includeFloor0InGraph)) return false;
  return !message.is_user || (settings.trigger.extractUserFloors && !message.is_system);
}

function resolveAutoPreviousTargetFloor(eventFloorId: number, chat: ReadonlyArray<ChatMessage | undefined>, settings: MemoGraphSettings): number | null {
  for (let floorId = Math.min(eventFloorId - 1, chat.length - 1); floorId >= 0; floorId--) {
    if (isFloorAutoExtractable(floorId, chat[floorId], settings)) return floorId;
  }
  return null;
}

export class ExtractionService {
  private readonly reportedJobs = new WeakSet<Promise<void>>();
  private previousSends = new WeakMap<ChatMessage, { target: ChatMessage; isCurrent: () => boolean }>();

  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'branchSnapshot' | 'cancelActiveJobs' | 'cancelAllRecalls' | 'cancelChapterCompaction' | 'cancelRecallLane'
      | 'cancelSimulationJob' | 'clearLoadedChat' | 'extractFloor' | 'hasSimulationSourceChanged'
      | 'invalidateOverrideQueues' | 'projectWorld' | 'refresh' | 'reportError' | 'scheduleAutomaticSimulation'
      | 'scheduleCompactionMaintenance' | 'syncTruncationRegex'>,
  ) {}

  reload(event: string, args: unknown[]): void {
    this.actions.cancelChapterCompaction();
    this.actions.cancelSimulationJob();
    let floorId = args.find(arg => typeof arg === 'number') as number | undefined;
    const swipeDeleted = event === 'MESSAGE_SWIPE_DELETED';
    let deletedSwipeId: number | undefined;
    const deleted = swipeDeleted || event === 'MESSAGE_DELETED';
    if (deleted) {
      this.actions.invalidateOverrideQueues();
      this.session.graphRevision++;
      this.session.historicalGraphCache.clear();
      this.session.setState({ lastRecall: null });
    }
    if (swipeDeleted) {
      const data = args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : undefined;
      floorId = swipeEventIndex(data ? data.messageId ?? data.message_id ?? data.floorId ?? data.mesId ?? data.id : args[0]);
      deletedSwipeId = swipeEventIndex(data?.deletedSwipeId ?? data?.swipeId ?? data?.swipe_id) ?? swipeEventIndex(args[1]);
      this.session.setState({ lastTensionPreview: null });
    }
    let preDeleteProseHashes: Map<string, string> | undefined;
    if (event === 'MESSAGE_DELETED') {
      const actualFloorId = this.session.trackedChatMessages.findIndex((message, index) => message !== this.session.host.chat[index]);
      if (actualFloorId >= 0) floorId = actualFloorId;
      if (floorId !== undefined) {
        preDeleteProseHashes = new Map<string, string>();
        const rules = this.session.getEffectiveTagRules(), rulesKey = this.session.proseRulesKey(rules);
        for (let index = floorId; index < this.session.trackedChatMessages.length; index++) {
          const msg = this.session.trackedChatMessages[index];
          const hash = msg ? this.session.cachedProse(msg, rules, rulesKey).proseHash : '';
          if (hash) preDeleteProseHashes.set(`${index}:${msg.swipe_id ?? 0}`, hash);
        }
      }
    }
    const chatId = this.session.host.chatId ?? (event === 'MESSAGE_DELETED' && !this.session.host.chat.length ? this.session.loadedChatId : null);
    const tensionFloorId = this.session.state.lastTensionPreview?.floorId;
    if (floorId !== undefined && tensionFloorId !== undefined
      && (event === 'MESSAGE_DELETED' || event === 'MESSAGE_SWIPED') && tensionFloorId >= floorId) this.session.setState({ lastTensionPreview: null });
    if (swipeDeleted && floorId !== undefined) {
      this.session.batchCancelGeneration++;
      const floors = new Set<number>([floorId]);
      for (let id = floorId + 1; id < this.session.host.chat.length; id++) floors.add(id);
      this.cancelFloorWork(floors);
    } else if (event === 'MESSAGE_EDITED') {
      if (floorId !== undefined) this.cancelFloorWork(new Set([floorId]));
    } else { this.actions.cancelActiveJobs(); this.session.observer.reset(); }
    this.actions.cancelAllRecalls();
    this.session.logger.log('info', 'runtime', '宿主聊天事件', { event, floorId, chatId: this.session.host.chatId });
    if (event === 'CHAT_DELETED') {
      const deletedChatId = this.session.loadedChatId ?? chatId;
      if (deletedChatId) this.clearSwipeDeletes(deletedChatId);
    }
    if (event === 'CHAT_CHANGED' || event === 'CHAT_DELETED') this.actions.clearLoadedChat();
    if (event === 'MESSAGE_DELETED' && this.session.generationType === 'regenerate') this.session.regenerationRemoved = true;
    this.session.clearStagePrompt();
    this.session.host.setMemoryPrompt('', this.session.state.settings);
    this.actions.syncTruncationRegex({ generationType: this.session.regenerationRemoved ? undefined : this.session.generationType });
    if (deleted && floorId !== undefined && chatId) {
      const floor = floorId;
      const key = `${chatId}::${floor}`, deletion = { first: deletedSwipeId ?? 0 };
      const pendingDeletes = this.session.pendingSwipeDeletes.get(key) ?? new Set<{ first: number }>();
      if (swipeDeleted) this.session.pendingSwipeDeletes.set(key, pendingDeletes.add(deletion));
      // Deletions must not wait for a queued editor operation that they just invalidated.
      const invalidate = async () => {
        if (!swipeDeleted) {
          await this.session.storage.invalidateDeltasFromFloor(chatId, floor, preDeleteProseHashes);
          this.clearSwipeDeletes(chatId, floor, false);
          return;
        }
        if (this.session.pendingSwipeDeletes.get(key) !== pendingDeletes) return;
        const { first } = deletion;
        try {
          await this.session.storage.invalidateSwipesFromIndex(chatId, floor, deletedSwipeId);
          const failed = this.session.failedSwipeDeletes.get(key);
          if (failed !== undefined && first <= failed) this.session.failedSwipeDeletes.delete(key);
        } catch (error) {
          if (this.session.pendingSwipeDeletes.get(key) === pendingDeletes) {
            const failed = this.session.failedSwipeDeletes.get(key);
            this.session.failedSwipeDeletes.set(key, failed === undefined ? first : Math.min(failed, first));
          }
          this.actions.reportError(error);
        } finally {
          pendingDeletes.delete(deletion);
          if (!pendingDeletes.size && this.session.pendingSwipeDeletes.get(key) === pendingDeletes) this.session.pendingSwipeDeletes.delete(key);
        }
      };
      const pending = this.session.deletionWrites ? this.session.deletionWrites.then(invalidate, invalidate) : invalidate();
      this.session.deletionWrites = pending;
      void this.actions.refresh().catch(error => this.actions.reportError(error)).finally(() => {
        if (this.session.deletionWrites === pending) this.session.deletionWrites = undefined;
      });
    } else void this.actions.refresh().catch(error => this.actions.reportError(error));
  }
  clearSwipeDeletes(chatId: string, fromFloor = 0, includePending = true): void {
    const prefix = `${chatId}::`;
    for (const records of includePending ? [this.session.failedSwipeDeletes, this.session.pendingSwipeDeletes] : [this.session.failedSwipeDeletes]) {
      for (const key of records.keys()) {
        if (key.startsWith(prefix) && Number(key.slice(prefix.length)) >= fromFloor) records.delete(key);
      }
    }
  }
  async retrySwipeDeletes(chatId: string): Promise<void> {
    const prefix = `${chatId}::`;
    for (const [key, minSwipeId] of [...this.session.failedSwipeDeletes]) {
      if (!key.startsWith(prefix)) continue;
      const floorId = Number(key.slice(prefix.length));
      if (!Number.isSafeInteger(floorId)) continue;
      try {
        await this.session.storage.invalidateSwipesFromIndex(chatId, floorId, minSwipeId);
        if (this.session.failedSwipeDeletes.get(key) === minSwipeId) this.session.failedSwipeDeletes.delete(key);
      } catch (error) {
        this.session.logger.log('warn', 'storage', '重试清理 Swipe 失败，继续隔离旧记忆', error);
      }
    }
  }
  async onMessage(event: string, args: unknown[], onReported?: () => void): Promise<void> {
    if (this.session.disposed) return;
    for (const lane of ['generation', 'preview'] as const) {
      const state = this.session.recallLanes[lane];
      if (state.abort && state.chat && this.session.hasChatMessagesChanged(state.chat)) this.actions.cancelRecallLane(lane);
    }
    this.actions.syncTruncationRegex({ generationType: this.session.regenerationRemoved ? undefined : this.session.generationType });
    const settings = this.session.state.settings;
    const eventFloorId = args.find(arg => typeof arg === 'number') as number | undefined ?? this.session.host.chat.length - 1;
    const chatId = this.session.host.chatId, mode = settings.trigger.mode;
    if (!settings.enabled || !isAutoTriggerMode(mode) || !chatId
      || (mode === 'auto_async' && event === 'MESSAGE_SENT' && !settings.trigger.extractUserFloors)) { await this.actions.refresh(); return; }
    // Bind cancellation to the target before settling. Never retarget an old event after an edit or deletion.
    const floorId = mode === 'auto_previous' ? resolveAutoPreviousTargetFloor(eventFloorId, this.session.host.chat, settings) : eventFloorId;
    const message = floorId === null ? undefined : this.session.host.chat[floorId];
    if (floorId === null || !message) { await this.actions.refresh(); return; }
    const swipeId = message.swipe_id ?? 0, text = message.mes;
    const isTargetCurrent = () => !this.session.disposed && chatId === this.session.host.chatId && this.session.host.chat[floorId] === message
      && (message.swipe_id ?? 0) === swipeId && this.session.state.settings.enabled && this.session.state.settings.trigger.mode === mode
      && (mode !== 'auto_previous' || (message.mes === text && isFloorAutoExtractable(floorId, message, this.session.state.settings)));
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined, release: (() => void) | undefined;
    const pending = { chatId, floorId, cancel: () => { cancelled = true; clearTimeout(timer); release?.(); } };
    this.session.settleTimers.add(pending);
    try {
      if (event === 'MESSAGE_RECEIVED' && settings.compatibility.settleDelayMs > 0) {
        await new Promise<void>(resolve => { release = resolve; timer = setTimeout(resolve, settings.compatibility.settleDelayMs); });
      }
      if (cancelled) return;
      await this.actions.refresh();
      if (cancelled || !isTargetCurrent()) return;
      this.session.settleTimers.delete(pending);
      const currentSettings = this.session.state.settings;
      if (!isFloorAutoExtractable(floorId, message, currentSettings)) return;
      if (mode === 'auto_previous' && resolveAutoPreviousTargetFloor(eventFloorId, this.session.host.chat, currentSettings) !== floorId) return;
      const id = `${chatId}::${floorId}::${swipeId}`;
      if (isFloorDeltaValid(this.deltaForMessage(id, message))) return;
      let sameTurn = false;
      if (mode === 'auto_previous') {
        // Receipt may advance to the user floor, but send already reserved this turn's retries.
        const sent = this.session.host.chat[event === 'MESSAGE_SENT' ? eventFloorId : eventFloorId - 1];
        if (event === 'MESSAGE_RECEIVED' && sent) {
          const prior = this.previousSends.get(sent);
          if (prior?.isCurrent()) {
            if (prior.target === message) return;
            sameTurn = true;
          }
        }
        if (sent && event === 'MESSAGE_SENT') this.previousSends.set(sent, { target: message, isCurrent: isTargetCurrent });
      }
      // Reserve both the retries and the independent target before yielding to a second event.
      if (!sameTurn) this.enqueueFailedFloors(chatId, floorId, currentSettings);
      const existing = this.session.jobs.get(id);
      if (existing?.message === message) {
        existing.independent = true;
        this.orderQueue();
        this.publishJobs();
        return;
      }
      const task = mode === 'auto_previous'
        ? this.actions.extractFloor(floorId, { isPreviousTargetCurrent: isTargetCurrent })
        : this.actions.extractFloor(floorId);
      try { await task; }
      catch (error) {
        if (this.reportedJobs.has(task)) onReported?.();
        throw error;
      }
    } finally { clearTimeout(timer); this.session.settleTimers.delete(pending); }
  }
  private pairedUserInputHash(floorId: number, settings: MemoGraphSettings): string | undefined {
    const message = this.session.host.chat[floorId];
    const previous = floorId > 0 ? this.session.host.chat[floorId - 1] : undefined;
    if (!message || message.is_user || settings.trigger.extractUserFloors || !previous?.is_user || previous.is_system) return;
    return hashPairedUser(previous.name ?? '', this.session.cachedProse(previous).cleanedProse, previous.swipe_id);
  }
  private enqueueFailedFloors(chatId: string, target: number, settings: MemoGraphSettings): void {
    const { chronicle } = this.session.state;
    const { chat } = this.session.host;
    const generation = this.session.batchCancelGeneration;
    const presetId = settings.activeExtractPresetId;
    const cancelled = () => generation !== this.session.batchCancelGeneration || this.session.disposed
      || this.session.host.chatId !== chatId || !this.session.state.settings.enabled
      || this.session.state.settings.trigger.mode !== settings.trigger.mode || this.session.state.settings.activeExtractPresetId !== presetId;
    let batch: ExtractionBatch | undefined;
    for (let prior = 0; prior < target; prior++) {
      const item = chronicle[prior], message = chat[prior];
      if (item?.status !== 'error' || item.isHidden || !message || (message.swipe_id ?? 0) !== item.swipeId
        || !isFloorAutoExtractable(prior, message, settings) || this.session.guardsSwipe(chatId, prior, item.swipeId)) continue;
      const id = `${chatId}::${prior}::${item.swipeId}`;
      if (this.session.jobs.has(id)) continue;
      const text = message.mes, { proseHash } = this.session.cachedProse(message);
      const pairedUserProseHash = this.pairedUserInputHash(prior, settings);
      const previous = this.session.autoRetryFailures.get(id);
      const count = previous?.proseHash === proseHash && previous.pairedUserProseHash === pairedUserProseHash
        && previous.presetId === presetId ? previous.count : 0;
      if (count >= AUTO_RETRY_LIMIT) continue;

      const isCurrent = () => !cancelled() && this.session.host.chat[prior] === message && message.mes === text
        && (message.swipe_id ?? 0) === item.swipeId && !message.is_system && !this.session.guardsSwipe(chatId, prior, item.swipeId)
        && isFloorAutoExtractable(prior, message, this.session.state.settings)
        && this.pairedUserInputHash(prior, this.session.state.settings) === pairedUserProseHash;
      batch ??= { chatId, start: prior, end: target - 1, cancelled, skipSimulation: true };
      // drain reports and persists failures. Only the target's promise belongs to onMessage.
      void this.enqueueFloor(prior, { isPreviousTargetCurrent: isCurrent }, batch).catch(error => {
        if (isExtractionAbort(error) || !isCurrent()) return;
        this.session.autoRetryFailures.set(id, { proseHash, pairedUserProseHash, presetId, count: count + 1 });
        if (count + 1 === AUTO_RETRY_LIMIT) {
          this.session.logger.log('warn', 'extract', `第 ${prior} 楼自动补抽已失败 ${AUTO_RETRY_LIMIT} 次，已暂停自动补抽，请手动处理`, { chatId, floorId: prior, swipeId: item.swipeId });
        }
      });
    }
    if (batch) {
      this.orderQueue();
      this.publishJobs();
      // Also start the batch if the target action throws or returns without queueing.
      queueMicrotask(() => void this.drain());
    }
  }
  private deltaForMessage(id: string, message: ChatMessage): FloorDelta | undefined {
    return this.session.deltas.find(delta => delta.key === id && this.session.matchesSwipeProse(message, delta));
  }
  private orderQueue(): void {
    this.session.queue.sort((a, b) => a.floorId - b.floorId);
  }
  private publishJobs(): void {
    const current = this.session.currentJob;
    const activeJobs = this.session.queue.map(job => job.info);
    if (current && this.session.jobs.get(current.id) === current) activeJobs.unshift(current.info);
    this.session.setState({ activeJobs });
  }
  private stopFollowingJobs(stopped: Job): void {
    // A batch can still be refreshing or join while the same failure is being persisted.
    const stop = stopped.stop ??= { floorId: stopped.floorId, notified: new Set<number>() };
    for (const batch of this.session.preparingBatches) {
      if (batch.chatId === stopped.chatId && batch.start <= stop.floorId && stop.floorId <= batch.end) batch.stop ??= stop;
    }
    if (!stopped.batches.size) return;
    for (const batch of stopped.batches) batch.stop ??= stop;
    // A shared job can still be needed by an independent request or a different batch.
    this.session.queue = this.session.queue.filter(job => {
      if (job.chatId !== stopped.chatId || job.floorId <= stopped.floorId) return true;
      for (const batch of stopped.batches) job.batches.delete(batch);
      if (job.independent || job.batches.size) return true;
      this.session.jobs.delete(job.id);
      job.reject(new DOMException('前楼抽取未完成，补抽已停止', 'AbortError'));
      return false;
    });
  }
  private cancelFloorWork(floors: ReadonlySet<number>): void {
    for (const batch of this.session.preparingBatches) {
      if (batch.chatId !== this.session.host.chatId) continue;
      for (const floorId of floors) {
        if (batch.start <= floorId && floorId <= batch.end) { batch.aborted = true; break; }
      }
    }
    for (const pending of this.session.settleTimers) if (pending.chatId === this.session.host.chatId && floors.has(pending.floorId)) { pending.cancel(); this.session.settleTimers.delete(pending); }
    const matches = (job: Job) => job.chatId === this.session.host.chatId && floors.has(job.floorId);
    if (this.session.currentJob && matches(this.session.currentJob)) {
      this.stopFollowingJobs(this.session.currentJob);
      this.session.currentAbort?.abort(new DOMException('正文已编辑', 'AbortError'));
      if (this.session.jobs.get(this.session.currentJob.id) === this.session.currentJob) this.session.jobs.delete(this.session.currentJob.id);
    }
    for (const job of this.session.queue.filter(matches)) {
      this.stopFollowingJobs(job);
      this.session.jobs.delete(job.id);
      job.reject(new DOMException('正文已编辑', 'AbortError'));
    }
    this.session.queue = this.session.queue.filter(job => !matches(job));
    if (this.session.host.chatId) this.session.observer.cancelFloors(this.session.host.chatId, floors);
    this.publishJobs();
  }
  extractFloor(floorId: number, options: { force?: boolean; isPreviousTargetCurrent?: () => boolean } = {}): Promise<void> {
    return this.enqueueFloor(floorId, options);
  }
  private enqueueFloor(floorId: number, options: { force?: boolean; isPreviousTargetCurrent?: () => boolean }, batch?: ExtractionBatch): Promise<void> {
    const chatId = this.session.host.chatId;
    const message = this.session.host.chat[floorId];
    if (this.session.disposed || !this.session.state.settings.enabled) return Promise.reject(new Error('ChronoWeave 已禁用'));
    if (!chatId || !message || !Number.isInteger(floorId) || floorId < 0) return Promise.reject(new Error(this.session.host.accountError ?? '没有可抽取的聊天楼层'));
    if (floorId === 0 && !this.session.state.settings.truncation.includeFloor0InGraph) return Promise.resolve();
    if (message.is_user && message.is_system) return Promise.resolve();
    const swipeId = message.swipe_id ?? 0;
    const id = `${chatId}::${floorId}::${swipeId}`;
    const previous = this.session.jobs.get(id);
    if (previous?.message === message) {
      if (batch) previous.batches.add(batch);
      else previous.independent = true;
      return previous.promise;
    }
    if (previous) {
      const reason = new DOMException('楼层消息已替换', 'AbortError');
      this.stopFollowingJobs(previous);
      if (this.session.currentJob === previous) this.session.currentAbort?.abort(reason);
      this.session.queue = this.session.queue.filter(job => job !== previous);
      this.session.jobs.delete(previous.id); previous.reject(reason);
      this.session.observer.cancelFloors(previous.chatId, new Set([floorId]), previous.message);
    }
    let resolve!: () => void, reject!: (error: unknown) => void;
    const promise = new Promise<void>((success, failure) => { resolve = success; reject = failure; });
    const info: ExtractionJobInfo = { floorId, swipeId, stage: 'queued', startedAt: Date.now() };
    const job: Job = {
      id, chatId, floorId, swipeId, message, force: !!options.force, isPreviousTargetCurrent: options.isPreviousTargetCurrent, info, promise, resolve, reject,
      independent: !batch, batches: new Set(batch ? [batch] : []),
      get skipSimulation() { return !this.independent && [...this.batches].some(owner => owner.skipSimulation); },
    };
    this.session.jobs.set(id, job); this.session.queue.push(job);
    this.orderQueue();
    if (!batch) {
      this.publishJobs();
      // Allow a batch submitted in the same turn to order this job before it starts.
      queueMicrotask(() => void this.drain());
    }
    return promise;
  }
  private stage(job: Job, stage: ExtractionJobInfo['stage']): void {
    job.info = { ...job.info, stage };
    this.publishJobs();
  }
  private async drain(): Promise<void> {
    if (this.session.running) return;
    this.session.running = true;
    try {
      while (this.session.queue.length && !this.session.preparingBatches.size) {
        const job = this.session.queue.shift()!;
        const abort = new AbortController(); this.session.currentAbort = abort; this.session.currentJob = job;
        const initial = this.session.deltas.find(delta => delta.key === job.id);
        const initialIdentity = initial ? {
          extractedAt: initial.extractedAt, status: initial.status, proseHash: initial.proseHash, inputHash: initial.inputHash,
        } : undefined;
        try {
          if (!job.independent && [...job.batches].every(batch => batch.cancelled())) throw new DOMException('补抽已取消', 'AbortError');
          await this.performExtraction(job, abort.signal);
          abort.signal.throwIfAborted();
          if (!this.extractionPublished(job)) this.stopFollowingJobs(job);
          else this.session.autoRetryFailures.delete(job.id);
          job.resolve();
        } catch (error) {
          if (job.isPreviousTargetCurrent?.() === false) error = new DOMException('上楼层抽取已取消', 'AbortError');
          // Explicit cancellation already detached this job. Its late rejection must not stop a retry.
          if (!abort.signal.aborted) this.stopFollowingJobs(job);
          if (!abort.signal.aborted && !isExtractionAbort(error)) {
            this.publishJobs();
            this.actions.reportError(error);
            this.reportedJobs.add(job.promise);
            await this.recordExtractionFailure(job, initialIdentity, error).catch(storageError => this.actions.reportError(storageError));
            if (!abort.signal.aborted) this.stopFollowingJobs(job);
          }
          job.reject(abort.signal.aborted ? abort.signal.reason : error);
        } finally {
          if (this.session.jobs.get(job.id) === job) this.session.jobs.delete(job.id);
          if (this.session.currentAbort === abort) { this.session.currentAbort = undefined; this.session.currentJob = undefined; }
          this.publishJobs();
        }
      }
    } finally { this.session.running = false; }
  }
  private async recordExtractionFailure(
    job: Job,
    initialIdentity: { extractedAt: number; status: FloorDelta['status']; proseHash: string; inputHash: string } | undefined,
    error: unknown,
  ): Promise<void> {
    const { id: key, chatId, floorId, swipeId, message } = job;
    if (this.session.host.chatId !== chatId || this.session.host.chat[floorId] !== message || (message.swipe_id ?? 0) !== swipeId
      || job.isPreviousTargetCurrent?.() === false || this.session.guardsSwipe(chatId, floorId, swipeId)) return;
    const { proseHash } = this.session.cachedProse(message);
    const existing = this.session.deltas.find(delta => delta.key === key);
    if (!job.force && isFloorDeltaValid(existing) && this.session.matchesSwipeProse(message, existing, proseHash)) return;
    const errorMessage = redactText(String(error));
    if (initialIdentity !== undefined) {
      await this.session.storage.updateDeltaStatuses([{
        key,
        expectedExtractedAt: initialIdentity.extractedAt,
        expectedStatus: initialIdentity.status,
        expectedProseHash: initialIdentity.proseHash,
        expectedInputHash: initialIdentity.inputHash,
        skipIfValidProseHash: job.force ? undefined : proseHash,
        skipIfValidPairedUserProseHash: this.session.covenantContext().pairedUserHash(floorId - 1),
        status: 'error',
        errorMessage,
      }]);
    } else {
      await this.session.storage.saveDeltaIfAbsent({ key, chatId, floorId, swipeId, proseHash, mvuHash: '', inputHash: '',
        extractedAt: Date.now(), upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [],
        invalidateEdgeIds: [], resolveLoopIds: [], status: 'error', errorMessage });
    }
    await this.actions.refresh();
  }
  private async performExtraction(job: Job, signal: AbortSignal): Promise<void> {
    await this.session.ready;
    if (this.session.deletionWrites) await this.session.latestRefresh;
    signal.throwIfAborted();
    if (job.isPreviousTargetCurrent?.() === false) throw new DOMException('上楼层抽取已取消', 'AbortError');
    if (job.chatId !== this.session.host.chatId) throw new Error('聊天已切换，抽取取消');
    if (this.session.guardsSwipe(job.chatId, job.floorId, job.swipeId)) {
      await this.retrySwipeDeletes(job.chatId);
      signal.throwIfAborted();
      if (this.session.guardsSwipe(job.chatId, job.floorId, job.swipeId)) throw new Error('上次删除 Swipe 的存储清理尚未完成，请稍后重试');
      await this.actions.refresh();
      signal.throwIfAborted();
      if (job.chatId !== this.session.host.chatId) throw new Error('聊天已切换，抽取取消');
    }
    const settings = this.session.state.settings;
    const simulationIdentity = this.session.captureChatIdentity(), simulationSource = this.session.captureChatMessages();
    const preset = settings.llmPresets.find(item => item.id === settings.activeExtractPresetId);
    if (!preset) throw new Error('请先选择抽取 API 预设');
    const embedding = settings.embeddingPresets.find(item => item.id === settings.activeEmbeddingPresetId);
    const message = job.message;
    if (this.session.host.chat[job.floorId] !== message || (message.swipe_id ?? 0) !== job.swipeId) throw new DOMException('楼层消息已替换', 'AbortError');
    // A replacement can be queued before the deletion event's refresh publishes.
    if (!job.force && isFloorDeltaValid(this.deltaForMessage(job.id, message))) return;
    // Historical retries read the saved MVU snapshot. Only the live floor expects an update.
    if (!job.isPreviousTargetCurrent && settings.trigger.mode === 'auto_async' && settings.trigger.autoWaitMvu) {
      const initial = await readMvuSnapshot(job.floorId, message, this.session.logger);
      const previousMessage = this.session.host.chat[job.floorId - 1];
      const previousSnapshot = !initial.detected && !this.session.state.mvuDetected && job.floorId > 0 && previousMessage ? await readMvuSnapshot(job.floorId - 1, previousMessage, this.session.logger) : null;
      if (initial.detected || previousSnapshot?.detected || this.session.state.mvuDetected) {
        const completed = this.session.observer.hasCompletedUpdate(job.chatId, job.floorId, job.swipeId, message);
        if (!completed) { this.stage(job, 'waiting_mvu'); await this.session.observer.waitForUpdate(job.chatId, job.floorId, job.swipeId, settings.trigger.mvuWaitTimeoutMs, signal); }
      }
    }
    if (this.session.host.chat[job.floorId] !== job.message || (job.message.swipe_id ?? 0) !== job.swipeId) throw new DOMException('楼层消息已替换', 'AbortError');
    const previous = this.deltaForMessage(job.id, message);
    if (!job.force && isFloorDeltaValid(previous)) return;
    this.stage(job, 'cleaning');
    const { cleanedProse, proseHash } = this.session.cachedProse(message);
    // 已完成的抽取保留其原始来源，刷新时对照现场配对决定是否可用。
    const isCurrent = () => !signal.aborted && !this.session.disposed && this.session.host.chatId === job.chatId && job.isPreviousTargetCurrent?.() !== false
      && this.session.host.chat[job.floorId] === message && (message.swipe_id ?? 0) === job.swipeId && this.session.cachedProse(message).proseHash === proseHash;
    const snapshot = await readMvuSnapshot(job.floorId, message, this.session.logger);
    signal.throwIfAborted();
    if (!isCurrent()) throw new DOMException('楼层消息已替换', 'AbortError');
    const previousSnapshot = snapshot.valid && job.floorId > 0 ? await findPreviousValidMvuSnapshot(this.session.host.chat, job.floorId, this.session.logger, isCurrent) : null;
    signal.throwIfAborted();
    if (!isCurrent()) throw new DOMException('楼层消息已替换', 'AbortError');
    if (snapshot.warning) {
      if (!snapshot.warningLogged) this.session.logger.log('warn', 'mvu', snapshot.warning, { chatId: job.chatId, floorId: job.floorId, swipeId: job.swipeId });
      this.session.toast('warning', snapshot.warning);
    }
    await this.session.observer.track(job.chatId, job.floorId, job.swipeId, snapshot, job.message);
    if (job.isPreviousTargetCurrent && !isCurrent()) throw new DOMException('上楼层抽取已取消', 'AbortError');
    if (message.is_user && message.is_system) return;
    const previousMessage = job.floorId > 0 ? this.session.host.chat[job.floorId - 1] : undefined;
    const pairedUserMessage = !message.is_user && !settings.trigger.extractUserFloors && previousMessage?.is_user && !previousMessage.is_system
      ? { floorId: job.floorId - 1, swipeId: previousMessage.swipe_id ?? 0, speaker: previousMessage.name ?? '',
        cleanedProse: this.session.cachedProse(previousMessage).cleanedProse } : undefined;
    const { chatId, floorId, swipeId } = job;
    const { branchPath: fullBranchPath, liveProseHashes, branchProseHashes, checkedDeltas, activeDeltas } = this.actions.branchSnapshot({ extractingFloor: floorId });
    const sourcePath = fullBranchPath.slice(0, floorId + 1);
    const checkCurrent = () => {
      signal.throwIfAborted();
      if (!isCurrent()) throw new DOMException('抽取结果已过期，未写入', 'AbortError');
    };
    const historical = floorId < this.session.host.chat.length - 1;
    const context = this.session.covenantContext();
    let priorExtractionGap = false;
    for (let prior = floorId - 1; prior >= 0; prior--) {
      if (context.hiddenFloorIds.has(prior) || !isFloorAutoExtractable(prior, this.session.host.chat[prior], settings)) continue;
      priorExtractionGap = !isFloorDeltaValid(activeDeltas.get(prior));
      break;
    }
    const projection = { currentProseHashes: liveProseHashes, branchProseHashes, branchFloorSwipes: fullBranchPath,
      currentPairedUserProseHashes: this.session.pairedUserHashes(this.session.host.chat, context), hiddenFloorIds: context.hiddenFloorIds, historical, preserveDeletions: true };
    const visiblePath = sourcePath.filter(source => !context.hiddenFloorIds.has(source.floorId));
    const priorDeltas = checkedDeltas.filter(item => item.floorId < floorId);
    const graph = floorId === 0 ? projectGraph(chatId, [], [], undefined, projection)
      : projectGraphAsOfFloor(chatId, visiblePath, priorDeltas, floorId - 1, this.session.overrides, projection);
    const manualOverrides = this.session.state.projectedCovenants?.manualOverrides;
    const projectedCovenants = manualOverrides && projectCovenants({ graph, deltas: priorDeltas, manualOverrides,
      activeFloorSwipes: sourcePath.slice(0, -1), alertResolutionPath: fullBranchPath, ...context });
    const enabled = isCovenantStageEnabledForChat(settings.covenant, chatId);
    const delta = await this.session.extractor.extract({
      ...(priorExtractionGap ? { priorExtractionGap: true } : {}),
      pairedUserMessage, chatId, floorId, swipeId, cleanedProse, graph, role: message.is_user ? 'user' : 'assistant', speaker: message.name ?? '',
      previousProse: this.session.host.chat.slice(Math.max(0, floorId - 2), floorId).filter(item => !item.is_system)
        .map(item => this.session.cachedProse(item).cleanedProse),
      mvuSnapshot: snapshot.value, previousDelta: previous?.proseHash ? previous : undefined, mvuDiff: snapshot.valid ? diffMvu(previousSnapshot?.value ?? null, snapshot.value) : '',
      extractCovenants: enabled && !!projectedCovenants && settings.covenant.autoExtractCovenants,
      activeCovenants: projectedCovenants ? [...projectedCovenants.covenants.values()] : [],
    }, preset, embedding, signal, stage => this.stage(job, stage));
    checkCurrent();
    const sentinel = isSentinelEnabledForChat(settings.sentinel, chatId);
    const tier1b = sentinel && settings.sentinel.tier1bEnabled;
    const deltas = [...priorDeltas, delta];
    const postFloorGraph = tier1b || sentinel && settings.sentinel.tier2Enabled
      ? projectGraphAsOfFloor(chatId, visiblePath, deltas, floorId, this.session.overrides, projection) : graph;
    let degraded: boolean | undefined;
    if (tier1b) {
      const auditCovenants = enabled && !!projectedCovenants;
      const covenants = auditCovenants && (projectedCovenants.covenants.size || delta.upsertCovenants?.length)
        ? projectCovenants({ graph: postFloorGraph, deltas, manualOverrides, activeFloorSwipes: sourcePath, ...context })
        : projectedCovenants ?? projectCovenants({ graph, deltas: [] });
      const result = await this.session.sentinel.audit({ delta, preFloorGraph: graph, postFloorGraph, covenants,
        priorCovenants: projectedCovenants, sourcePath, auditCovenants, now: Date.now(),
        manualFloorTimeMark: postFloorGraph.world?.manualTimeMarks.get(floorId) });
      degraded = result.vectorParaphraseDegraded;
      if (result.alerts.length) delta.continuityAlerts = result.alerts;
      const deps = getAuditRestatementDependencies(result);
      if (deps?.size && delta.revision) {
        delta.revision = stampRestatementDependencies(delta.revision, deps, delta.evidenceSpans);
      }
    }
    this.stage(job, 'saving');
    checkCurrent();
    let beforeSave: TimeMarkSnapshot | undefined;
    const delivered = new Set(projectedCovenants?.deliveries.filter(d => d.floorId === floorId - 1)
      .flatMap(d => d.injectedWorldItemIds));
    const receive = isSimulationEnabledForChat(settings.simulation, chatId) && !context.hiddenFloorIds.has(floorId)
      && delta.upsertEvents.length && this.session.simulationLedger?.deltas.length;
    const written = await this.session.storage.saveDelta(delta, signal, isCurrent, {
      reception: receive ? { apply: (row, ledger) => {
        const simulation = this.actions.projectWorld(graph, ledger);
        const requests = detectSimulationReceptions(row, graph, simulation, delivered);
        return applySimulationReceptions(row, simulation, ledger.overrides, sourcePath, requests);
      } } : undefined,
      skipIfValid: !job.force,
      observeBeforeSave: delta.timeMark?.days || delta.timeMark?.jump ? (previous, later, overrides) => {
        beforeSave = this.timeMarkSnapshot(job, previous, later, overrides);
      } : undefined,
    });
    checkCurrent();
    if (!written) { await this.actions.refresh(); return; }
    this.session.graphRevision++;
    this.session.historicalGraphCache.clear();
    this.actions.cancelRecallLane('preview');
    this.session.host.chatMetadata.chronoweave = { version: 1, chatId: job.chatId, lastExtractedFloor: job.floorId, updatedAt: Date.now() };
    await this.session.host.saveMetadata();
    checkCurrent();
    await this.actions.refresh();
    checkCurrent();
    this.session.sentinel.afterSave({ delta, preFloorGraph: graph, postFloorGraph, sourcePath, prose: cleanedProse }, degraded);
    this.session.toast('success', `第 ${job.floorId} 楼记忆已同步`);
    if (beforeSave) this.warnAboutLaterTimeMarks(job, beforeSave);
    if (!signal.aborted && this.session.isChatIdentityCurrent(simulationIdentity) && !this.actions.hasSimulationSourceChanged(simulationSource)) this.actions.scheduleAutomaticSimulation(this.session.deltas.find(d => d.key === delta.key && d.extractedAt === delta.extractedAt) ?? delta, job.skipSimulation);
    this.actions.scheduleCompactionMaintenance(job.chatId);
  }
  private timeMarkSnapshot({ floorId, swipeId }: Job, previous: FloorDelta | undefined, later: FloorDelta[],
    overrides: ManualGraphOverrides): TimeMarkSnapshot | undefined {
    const marks = new Set<string>();
    for (const revision of overrides.revisions) for (const op of revision.operations) {
      if (op.kind !== 'set_time_mark') continue;
      const key = op.floorId + ':' + op.swipeId;
      if (op.clear) marks.delete(key);
      else marks.add(key);
    }
    if (marks.has(floorId + ':' + swipeId)) return;
    const laterSwipes = new Map<number, number>();
    const chat = this.session.host.chat;
    for (const delta of later) {
      const message = chat[delta.floorId];
      if (!message || message.is_system || (message.swipe_id ?? 0) !== delta.swipeId || !isFloorDeltaValid(delta)
        || !this.session.matchesSwipeProse(message, delta) || marks.has(`${delta.floorId}:${delta.swipeId}`)) continue;
      const mark = normalizeFloorTimeMark(delta.timeMark);
      if (mark?.days || mark?.jump) laterSwipes.set(delta.floorId, delta.swipeId);
    }
    return { previous: isFloorDeltaValid(previous) ? normalizeFloorTimeMark(previous.timeMark) : undefined, laterSwipes };
  }
  private warnAboutLaterTimeMarks({ floorId, swipeId }: Job, { previous, laterSwipes }: TimeMarkSnapshot): void {
    const after = this.session.state.chronicle, current = after[floorId];
    const hasMovement = (item: typeof current) => item?.status === 'ok' && !item.isHidden && !item.timeMarkOverridden
      && !!(item.timeMark?.days || item.timeMark?.jump);
    if (current?.swipeId !== swipeId || !hasMovement(current)) return;
    if (previous?.days === current.timeMark?.days && previous?.jump === current.timeMark?.jump) return;
    const affectedFloorIds = after.filter(item => laterSwipes.get(item.floorId) === item.swipeId && hasMovement(item)).map(item => item.floorId);
    if (!affectedFloorIds.length) return;
    const affectedFloors = affectedFloorIds.join('、');
    const message = `第 ${floorId} 楼跨日已更新，请核对后续第 ${affectedFloors} 楼跨日标桩`;
    this.session.logger.log('warn', 'extract', message, { floorId, swipeId, affectedFloorIds });
    this.session.toast('warning', message);
  }
  private extractionPublished({ floorId, swipeId }: { floorId: number; swipeId: number }): boolean {
    const item = this.session.state.chronicle[floorId], message = this.session.host.chat[floorId];
    return !!message && (message.swipe_id ?? 0) === swipeId && item?.swipeId === swipeId && item.status === 'ok';
  }
  async extractPendingFloors(options?: { floorStart?: number; floorEnd?: number; skipSimulation?: boolean }): Promise<{
    processed: number; failed: number; skipped: number; cancelled: boolean; failedFloorId?: number; remaining?: number;
  }> {
    const generation = this.session.batchCancelGeneration, identity = this.session.captureChatIdentity();
    const cancelled = () => generation !== this.session.batchCancelGeneration || !this.session.isChatIdentityCurrent(identity) || this.session.disposed;
    const cancelledResult = { processed: 0, failed: 0, skipped: 0, cancelled: true };
    const start = options?.floorStart ?? 0, end = options?.floorEnd ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) throw new Error('楼层区间必须为合法整数，且 0 <= floorStart <= floorEnd');

    // Keep queued work behind the batch until refresh, deduplication and ordering are complete.
    const batch: ExtractionBatch = { chatId: identity.chatId, start, end, cancelled, skipSimulation: options?.skipSimulation === true };
    const failure = (failedFloorId: number, skipped: number, remaining: number, processed = 0) => {
      if (remaining > 0 && !batch.stop?.notified.has(remaining)) {
        batch.stop?.notified.add(remaining);
        this.session.toast('warning', `第 ${failedFloorId} 楼失败，已暂停剩余 ${remaining} 楼补抽`);
      }
      return { processed, failed: 1, skipped, cancelled: false, failedFloorId, remaining };
    };
    const selectFloors = () => {
      const extractable = this.session.state.chronicle.filter(item => isFloorAutoExtractable(item.floorId, this.session.host.chat[item.floorId], this.session.state.settings))
        .sort((a, b) => a.floorId - b.floorId);
      const floors = extractable.filter(item => item.floorId >= start && item.floorId <= end);
      const pending = floors.filter(item => item.status !== 'ok');
      return { pending, skipped: floors.length - pending.length, latestExtractableFloor: extractable.at(-1)?.floorId };
    };
    const interrupted = () => {
      if (cancelled() || batch.aborted) return cancelledResult;
      if (!batch.stop) return;
      const { floorId } = batch.stop;
      const { pending, skipped } = selectFloors();
      const included = pending.some(item => item.floorId === floorId);
      if (included || this.session.state.chronicle[floorId]?.status === 'error') {
        return failure(floorId, skipped, pending.length - Number(included));
      }
    };
    this.session.preparingBatches.add(batch);
    let selection, outcomes;
    try {
      await this.session.ready;
      batch.chatId ??= this.session.host.chatId;
      let result = interrupted();
      if (result) return result;
      for (;;) {
        await this.actions.refresh();
        result = interrupted();
        if (result) return result;
        selection = selectFloors();
        const running = this.session.currentJob, { pending, skipped } = selection;
        if (!running || this.session.jobs.get(running.id) !== running || running.chatId !== batch.chatId || !pending.length || running.floorId <= pending[0].floorId
          || !pending.some(item => item.floorId === running.floorId)) break;
        // Only queued jobs can be reordered. The running job can finish while drain holds the queue.
        try { await running.promise; }
        catch (error) {
          if (cancelled() || batch.aborted || isExtractionAbort(error)) return cancelledResult;
          return failure(running.floorId, skipped, pending.length - 1);
        }
        result = interrupted();
        if (result) return result;
      }
      const { pending, latestExtractableFloor } = selection;
      batch.skipSimulation ||= pending.length !== 1 || pending[0].floorId !== latestExtractableFloor;
      // Attach rejection handlers up front, but stop waiting at the first gap, even if another owner keeps a later job alive.
      outcomes = pending.map(item => this.enqueueFloor(item.floorId, {}, batch).then(
        () => batch.stop?.floorId === item.floorId ? 'failed' : 'ok',
        error => isExtractionAbort(error) ? 'cancelled' : 'failed',
      ));
      this.orderQueue();
      this.publishJobs();
    } finally {
      this.session.preparingBatches.delete(batch);
      void this.drain();
    }

    const { pending, skipped } = selection;
    let processed = 0;
    for (const outcome of outcomes) {
      const result = await outcome;
      if (result === 'cancelled' || cancelled()) return { processed, failed: 0, skipped, cancelled: true };
      if (result === 'failed') return failure(pending[processed].floorId, skipped, pending.length - processed - 1, processed);
      processed++;
    }
    return { processed, failed: 0, skipped, cancelled: cancelled() };
  }
  reextractFloor(floorId: number): Promise<void> { return this.actions.extractFloor(floorId, { force: true }); }
  cancelActiveJobs(): void {
    this.previousSends = new WeakMap();
    this.session.batchCancelGeneration++;
    this.session.preparingBatches.clear();
    for (const pending of this.session.settleTimers) pending.cancel();
    this.session.settleTimers.clear();
    this.session.currentAbort?.abort(new DOMException('抽取已取消', 'AbortError'));
    for (const job of this.session.queue) { this.session.jobs.delete(job.id); job.reject(new DOMException('抽取已取消', 'AbortError')); }
    this.session.queue = []; this.session.jobs.clear();
    this.session.setState({ activeJobs: [] });
  }
}

import { normalizeFloorTimeMark } from '../core/timeline';
import type { ChapterSummaryNode, EntityNode, EventNode, FloorDelta, GraphEdge, ManualGraphOverrides, ProjectedGraph } from '../types/graph';
import { createEmptyManualOverrides } from '../types/graph';
import type { CleanResult, EmbeddingApiPreset, LlmApiPreset, MemoGraphSettings, RerankApiPreset, TagCleanRule } from '../types/settings';
import { createDefaultSettings, MANAGED_TRUNCATION_REGEX_ID } from '../types/settings';
import type { DuplicateEntitySuggestion, ExtractionJobInfo, ManualOverrideAction, MemoGraphController, MemoGraphRuntimeState, MemoToast, WorkbenchTab } from '../types/runtime';
import type { RecallDecisionResult, RecallSnapshot, TruncationPlan } from '../types/recall';
import { GraphStorage, type DeltaStatusUpdate } from '../core/storage';
import { IndexedDbChunkCache, MemoryFileTransport, StFileTransport, type LegacyMigrationStats } from '../core/localFileStore';
import { ChapterCompactor, computeChapterFingerprints, projectChapterGraph, refreshChapterStatuses } from '../core/chapterCompactor';
import { buildEventRedaction, captureLockedSnapshot, collectDeletedEventFloors, getProjectionSource, projectGraph, resolveSourceEvent } from '../core/ledger';
import { filterByPerspective } from '../core/epistemic';
import { sliceProjectedGraphAsOfFloor } from '../core/temporal';
import { findDuplicateEntitySuggestions } from '../core/entityDedupe';
import { buildSeasonHandoverMarkdown, buildSeasonWorldInfoJson } from '../core/seasonExport';
import { cleanTags } from '../core/tagCleaner';
import { hashInput, hashPairedUser, hashText, hashJson } from '../core/hash';
import { Extractor } from '../core/extractor';
import { EmbeddingClient, LlmClient, RerankClient } from '../core/llmClient';
import { normalizeLlmGuardConfig } from '../core/llmGuard';
import { buildLocalRecallContext, classifyRecallIntent, planRecallQueries } from '../core/queryPlanner';
import { prepareRecallCandidates, recall, selectRerankCandidates, type PreparedRecallCandidates } from '../core/recall';
import { decideRecallSelection, selectDecisionCandidates } from '../core/recallDecider';
import { estimateTokens, wrapWireForGuards } from '../core/wireEncoder';
import { DevLogger, redact, redactText, registerSecrets } from '../core/devLogger';
import { HostBridge, type ChatMessage } from '../st/hostBridge';
import { computeTruncationPlan, applyInterceptorTruncation, syncManagedTruncationRegex, disableManagedTruncationRegex, mapInterceptorFloors } from '../st/truncator';
import { diffMvu, MvuObserver, readMvuSnapshot, type MvuSnapshot } from '../st/mvuObserver';
import { registerCommands } from '../st/commands';

interface Job {
  id: string; chatId: string; floorId: number; swipeId: number; message: ChatMessage; force: boolean;
  info: ExtractionJobInfo; promise: Promise<void>; resolve: () => void; reject: (reason: unknown) => void;
}
interface ChatIdentity { chatId: string | null; rawChatId: string | null; characterKey: string | null; firstMessage: ChatMessage | null }
type RecallLane = 'generation' | 'preview';
interface RecallLaneState {
  revision: number;
  abort?: AbortController;
  chat?: Array<{ ref: ChatMessage; mes: string; name: string; swipeId: number; isSystem: boolean }>;
}
export class MemoGraphRuntimeController implements MemoGraphController {
  readonly ready: Promise<void>;
  private state: MemoGraphRuntimeState;
  private readonly listeners = new Set<(state: MemoGraphRuntimeState) => void>();
  private deltas: FloorDelta[] = [];
  private trackedChatMessages: ChatMessage[] = [];
  private readonly proseCache = new WeakMap<ChatMessage, { rawMes: string; rulesKey: string; cleanedProse: string; proseHash: string }>();
  private readonly historicalGraphCache = new Map<string, { graph: ProjectedGraph; authorityGraph: ProjectedGraph }>();
  private static readonly MAX_HISTORICAL_GRAPH_CACHE = 4;
  private graphRevision = 0;
  private graphContentVersion = 0;
  private lastGraphContentKey = '';
  private chapterEmbeddingHashes = new Map<string, string>();
  private persistedStaleKeys = new Set<string>();
  private persistedStatuses = new Map<string, FloorDelta['status']>();
  private readonly editedUnextractedFloors = new Map<string, Set<number>>();
  private loadedChatId: string | null = null;
  private readonly pendingMvuFollowup = new Map<string, string>();
  private readonly followupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly settleTimers = new Set<{ chatId: string; floorId: number; cancel: () => void }>();
  private generationType?: string;
  private regenerationRemoved = false;
  private disposed = false;
  private unloading = false;
  private overrides: ManualGraphOverrides = createEmptyManualOverrides();
  private readonly jobs = new Map<string, Job>();
  private queue: Job[] = [];
  private running = false;
  private batchCancelGeneration = 0;
  private currentAbort?: AbortController;
  private currentJob?: Job;
  private readonly logger: DevLogger;
  private readonly recallLanes: Record<RecallLane, RecallLaneState> = { generation: { revision: 0 }, preview: { revision: 0 } };
  private activeGeneration?: { chatId: string | null; truncationMode: MemoGraphSettings['truncation']['mode']; refreshPromise: Promise<void>; promise: Promise<RecallSnapshot | null>; resolve: (snapshot: RecallSnapshot | null) => void };
  private chapterAbort?: AbortController;
  private autoChapterPending?: object;
  private pendingAutoChapterCheck = false;
  private chapterRevision = 0;
  private refreshRevision = 0;
  private publishedRefreshRevision = 0;
  private latestRefresh?: Promise<void>;
  private refreshFailure?: { revision: number; error: unknown };
  private readonly unsubscribe: Array<() => void> = [];
  private readonly storage: GraphStorage;
  private readonly observer: MvuObserver;
  private readonly llm: LlmClient;
  private readonly embeddings: EmbeddingClient;
  private readonly extractor: Extractor;
  private readonly rerank: RerankClient;
  constructor(private readonly host = new HostBridge(), storage?: GraphStorage, dependencies: { llm?: LlmClient; embeddings?: EmbeddingClient; extractor?: Extractor; rerank?: RerankClient } = {}) {
    const defaults = createDefaultSettings();
    const saved = host.extensionSettings.memograph as Partial<MemoGraphSettings> | undefined;
    const settings = { ...defaults, ...saved, llmGuard: normalizeLlmGuardConfig(saved?.llmGuard), compaction: normalizeCompaction(saved?.compaction), rerankPresets: saved?.rerankPresets ?? [], activeRerankPresetId: (saved?.retrieval as { rerankEnabled?: unknown } | undefined)?.rerankEnabled === false ? null : saved?.activeRerankPresetId ?? null, retrieval: normalizeRetrieval(saved?.retrieval), truncation: { ...defaults.truncation, ...saved?.truncation }, budget: { ...defaults.budget, ...saved?.budget }, trigger: { ...defaults.trigger, ...saved?.trigger }, developer: { ...defaults.developer, ...saved?.developer }, compatibility: { ...defaults.compatibility, ...saved?.compatibility } };
    this.state = { initialized: false, workbenchOpen: false, activeTab: 'atlas', chatId: null, characterKey: null, characterName: '', settings, projectedGraph: null, chapters: [], compactingChapter: false, chronicle: [], truncationPlan: null, lastRecall: null, activeJobs: [], mvuDetected: false, toasts: [], devLogs: [] };
    this.logger = new DevLogger(settings.developer);
    this.storage = storage ?? (host.hasStHost
      ? new GraphStorage({
          transport: new StFileTransport(host),
          chunkCache: typeof globalThis.indexedDB !== 'undefined' ? new IndexedDbChunkCache() : null,
          legacyIdbFactory: typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null,
          onChatMigrated: (chatId, stats) => this.handleChatMigrated(chatId, stats),
        })
      : new GraphStorage({ transport: new MemoryFileTransport() }));
    this.registerPresetSecrets(settings);
    this.unsubscribe.push(this.logger.subscribe(devLogs => this.setState({ devLogs })));
    const fetchCompatibility = { bypassHostFetchHooks: () => this.state.settings.compatibility.bypassHostFetchHooks };
    this.llm = dependencies.llm ?? new LlmClient(host, undefined, this.logger, { ...fetchCompatibility, getGuardConfig: () => this.state.settings.llmGuard });
    this.embeddings = dependencies.embeddings ?? new EmbeddingClient(undefined, this.logger, fetchCompatibility);
    this.rerank = dependencies.rerank ?? new RerankClient(undefined, this.logger, fetchCompatibility);
    this.extractor = dependencies.extractor ?? new Extractor(this.llm, this.embeddings, this.logger);
    this.observer = new MvuObserver(host, () => this.state.settings.trigger.mvuChangeAction === 'debounce_auto' ? this.state.settings.trigger.mvuDebounceSec * 1000 : 0, (floor, snapshot) => this.onMvuChange(floor, snapshot), error => this.reportError(error), this.logger);
    this.ready = this.initialize();
  }
  private async initialize(): Promise<void> {
    this.host.extensionSettings.memograph = this.state.settings;
    registerCommands(this.host, this, error => this.reportError(error));
    this.observer.start();
    const reload = (event: string, args: unknown[]) => {
      this.cancelChapterCompaction();
      let floorId = args.find(arg => typeof arg === 'number') as number | undefined;
      let preDeleteProseHashes: Map<string, string> | undefined;
      if (event === 'MESSAGE_DELETED') {
        const actualFloorId = this.trackedChatMessages.findIndex((message, index) => message !== this.host.chat[index]);
        if (actualFloorId >= 0) floorId = actualFloorId;
        if (floorId !== undefined) {
          preDeleteProseHashes = new Map<string, string>();
          const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
          for (let index = floorId; index < this.trackedChatMessages.length; index++) {
            const msg = this.trackedChatMessages[index];
            const hash = msg ? this.cachedProse(msg, rules, rulesKey).proseHash : '';
            if (hash) preDeleteProseHashes.set(`${index}:${msg.swipe_id ?? 0}`, hash);
          }
        }
      }
      const chatId = this.host.chatId;
      if (event === 'CHAT_DELETED') {
        if (chatId) this.editedUnextractedFloors.delete(chatId);
        if (this.loadedChatId) this.editedUnextractedFloors.delete(this.loadedChatId);
      }
      if (chatId && floorId !== undefined) {
        if ((event === 'MESSAGE_EDITED' || event === 'MESSAGE_SWIPED') && !this.deltas.some(delta => delta.chatId === chatId && delta.floorId === floorId
          && delta.swipeId === (this.host.chat[floorId]?.swipe_id ?? 0) && delta.proseHash !== '' && delta.status !== 'error' && delta.status !== 'pending'
          && this.persistedStatuses.get(delta.key) !== 'error' && this.persistedStatuses.get(delta.key) !== 'pending')) {
          if (!this.editedUnextractedFloors.has(chatId)) this.editedUnextractedFloors.set(chatId, new Set());
          this.editedUnextractedFloors.get(chatId)!.add(floorId);
        }
        if (event === 'MESSAGE_DELETED') {
          const edited = this.editedUnextractedFloors.get(chatId);
          if (edited) {
            const shifted = [...edited].filter(floor => floor !== floorId).map(floor => floor > floorId ? floor - 1 : floor);
            this.editedUnextractedFloors.set(chatId, new Set(shifted));
          }
        }
      }
      const editedDownstream = event === 'MESSAGE_EDITED' && floorId !== undefined ? this.affectedDownstreamDeltas(floorId) : undefined;
      if (event === 'MESSAGE_EDITED') {
        if (floorId !== undefined) this.cancelFloorWork(new Set([floorId, floorId + 1, floorId + 2, ...(editedDownstream ?? []).map(delta => delta.floorId)]));
      } else { this.cancelActiveJobs(); this.observer.reset(); }
      this.cancelAllRecalls();
      this.logger.log('info', 'runtime', '宿主聊天事件', { event, floorId, chatId: this.host.chatId });
      if (event === 'CHAT_CHANGED' || event === 'CHAT_DELETED') this.clearLoadedChat();
      if (event === 'MESSAGE_DELETED' && this.generationType === 'regenerate') this.regenerationRemoved = true;
      this.host.setMemoryPrompt('', this.state.settings);
      syncManagedTruncationRegex(this.host, this.state.settings, this.host.chat, { generationType: this.regenerationRemoved ? undefined : this.generationType, logger: this.logger, toolsSupported: this.host.toolCallingSupported });
      const staleSource = floorId !== undefined && (event === 'MESSAGE_SWIPED' || event === 'MESSAGE_DELETED')
        ? (() => {
          const previousSwipeId = this.state.projectedGraph?.activeFloorSwipes.find(path => path.floorId === floorId)?.swipeId;
          const currentSwipeId = event === 'MESSAGE_SWIPED' && this.host.chat[floorId] ? (this.host.chat[floorId].swipe_id ?? 0) : undefined;
          const swipeIds = [...new Set([previousSwipeId, currentSwipeId].filter((id): id is number => id !== undefined))];
          return swipeIds.flatMap(swipeId => this.deltas.filter(delta => delta.chatId === this.host.chatId && delta.floorId === floorId && delta.swipeId === swipeId));
        })()
        : undefined;
      void (async () => {
        if (floorId !== undefined && event !== 'CHAT_CHANGED' && event !== 'CHAT_DELETED') await this.markDownstreamStale(floorId, staleSource, editedDownstream, event === 'MESSAGE_DELETED', preDeleteProseHashes);
        await this.refresh();
      })().catch(error => this.reportError(error));
    };
    for (const event of ['CHAT_CHANGED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'CHAT_DELETED']) this.unsubscribe.push(this.host.on(event, (...args) => reload(event, args)));
    this.unsubscribe.push(this.host.on('GENERATION_AFTER_COMMANDS', type => {
      this.generationType = typeof type === 'string' ? type : undefined;
      this.regenerationRemoved = false;
      syncManagedTruncationRegex(this.host, this.state.settings, this.host.chat, { generationType: this.generationType, logger: this.logger, toolsSupported: this.host.toolCallingSupported });
    }));
    for (const event of ['GENERATION_ENDED', 'GENERATION_STOPPED']) this.unsubscribe.push(this.host.on(event, () => {
      this.generationType = undefined; this.regenerationRemoved = false;
      syncManagedTruncationRegex(this.host, this.state.settings, this.host.chat, { logger: this.logger, toolsSupported: this.host.toolCallingSupported });
    }));
    if (typeof window !== 'undefined') {
      const disable = () => { this.unloading = true; disableManagedTruncationRegex(this.host); };
      window.addEventListener('pagehide', disable); window.addEventListener('beforeunload', disable);
      this.unsubscribe.push(() => { window.removeEventListener('pagehide', disable); window.removeEventListener('beforeunload', disable); });
    }
    for (const event of ['MESSAGE_RECEIVED', 'MESSAGE_SENT']) this.unsubscribe.push(this.host.on(event, (...args) => {
      void this.onMessage(event, args).catch(error => this.reportError(error));
    }));
    try {
      await this.host.ensureAccountResolved();
      if (this.disposed || this.unloading) return;
      await this.syncTruncationRegexNow(); await this.refresh();
    }
    catch (error) { this.reportError(error); }
    if (!this.disposed) this.setState({ initialized: true });
  }
  private clearLoadedChat(): void {
    this.batchCancelGeneration++;
    this.pendingAutoChapterCheck = false;
    this.cancelChapterCompaction();
    this.refreshRevision++; this.publishedRefreshRevision = this.refreshRevision; this.refreshFailure = undefined; this.cancelAllRecalls();
    this.deltas = []; this.trackedChatMessages = []; this.persistedStaleKeys.clear(); this.persistedStatuses.clear(); this.overrides = createEmptyManualOverrides(); this.loadedChatId = null; this.historicalGraphCache.clear(); this.graphRevision++; this.lastGraphContentKey = '';
    this.chapterEmbeddingHashes.clear();
    this.setState({ chatId: null, projectedGraph: null, chapters: [], chronicle: [], truncationPlan: null, lastRecall: null });
  }
  clearMemoryPrompt(): void { this.host.setMemoryPrompt('', this.state.settings); }
  private truncationPlan(generationType?: string, chatCopy?: ReadonlyArray<ChatMessage>): TruncationPlan {
    return computeTruncationPlan(this.host.chat, this.state.settings, { generationType, chatCopy, toolsSupported: this.host.toolCallingSupported, regexActive: this.host.isManagedRegexActive(MANAGED_TRUNCATION_REGEX_ID) });
  }
  getState(): MemoGraphRuntimeState { return this.state; }
  subscribe(listener: (state: MemoGraphRuntimeState) => void): () => void { this.listeners.add(listener); listener(this.state); return () => this.listeners.delete(listener); }
  private setState(patch: Partial<MemoGraphRuntimeState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }
  private toast(level: MemoToast['level'], message: string): void {
    message = redactText(message);
    this.setState({ toasts: [...this.state.toasts.slice(-7), { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, level, message, createdAt: Date.now() }] });
  }
  reportError(error: unknown): void { this.toast('error', String(redact(error instanceof Error ? error.message : String(error)))); this.logger.log('error', 'runtime', '运行失败', error); }
  clearDevLogs(): void { this.logger.clear(); }
  exportDevLogsText(): string { return this.logger.exportText(); }
  exportDevLogsJson(): string { return this.logger.exportJson(); }
  openWorkbench(tab?: WorkbenchTab): void {
    this.setState({ workbenchOpen: true, activeTab: tab ?? this.state.activeTab });
    if (!this.disposed && this.state.initialized) {
      const generation = this.activeGeneration;
      void (generation?.chatId === this.host.chatId ? generation.refreshPromise : this.refresh().catch(error => this.reportError(error)));
    }
  }
  closeWorkbench(): void { this.setState({ workbenchOpen: false }); }
  setActiveTab(activeTab: WorkbenchTab): void { this.setState({ activeTab }); }
  dismissToast(id: string): void { this.setState({ toasts: this.state.toasts.filter(toast => toast.id !== id) }); }
  private registerPresetSecrets(settings: MemoGraphSettings): void { registerSecrets([...settings.llmPresets, ...settings.embeddingPresets, ...settings.rerankPresets].map(preset => preset.apiKey)); }
  async updateSettings(updater: (prev: MemoGraphSettings) => MemoGraphSettings): Promise<void> {
    const updated = updater(structuredClone(this.state.settings));
    const defaults = createDefaultSettings();
    const settings = { ...updated, llmGuard: normalizeLlmGuardConfig(updated.llmGuard), compaction: normalizeCompaction(updated.compaction), rerankPresets: updated.rerankPresets ?? [], retrieval: normalizeRetrieval(updated.retrieval), developer: { ...defaults.developer, ...updated.developer }, compatibility: { ...defaults.compatibility, ...updated.compatibility } };
    this.registerPresetSecrets(settings);
    if (!Number.isFinite(settings.budget.totalTokens) || settings.budget.totalTokens < 0 || !Number.isFinite(settings.truncation.keepRecentFloors) || settings.truncation.keepRecentFloors < 0) throw new Error('Token 预算和保留楼层必须为非负数');
    for (const preset of settings.rerankPresets) if (!Number.isFinite(preset.topN) || preset.topN < 1 || !Number.isFinite(preset.scoreThreshold) || preset.scoreThreshold < 0 || preset.scoreThreshold > 1) throw new Error('Rerank topN 必须 >= 1，scoreThreshold 必须在 0..1 之间');
    this.cancelChapterCompaction(); this.cancelActiveJobs(); this.cancelAllRecalls(); this.historicalGraphCache.clear();
    if (!settings.compaction.autoChapterEnabled) this.pendingAutoChapterCheck = false;
    this.host.extensionSettings.memograph = settings;
    this.host.saveSettings();
    this.host.setMemoryPrompt('', settings);
    this.setState({ settings, lastRecall: null });
    this.logger.configure(settings.developer);
    await this.syncTruncationRegexNow(); await this.refresh();
  }
  saveLlmPreset(preset: LlmApiPreset): Promise<void> { return this.updateSettings(settings => ({ ...settings, llmPresets: [...settings.llmPresets.filter(p => p.id !== preset.id), preset] })); }
  deleteLlmPreset(presetId: string): Promise<void> { return this.updateSettings(settings => ({ ...settings, llmPresets: settings.llmPresets.filter(p => p.id !== presetId), activeExtractPresetId: settings.activeExtractPresetId === presetId ? null : settings.activeExtractPresetId, retrieval: { ...settings.retrieval, decisionPresetId: settings.retrieval.decisionPresetId === presetId ? null : settings.retrieval.decisionPresetId, queryRewritePresetId: settings.retrieval.queryRewritePresetId === presetId ? null : settings.retrieval.queryRewritePresetId } })); }
  saveEmbeddingPreset(preset: EmbeddingApiPreset): Promise<void> { return this.updateSettings(settings => ({ ...settings, embeddingPresets: [...settings.embeddingPresets.filter(p => p.id !== preset.id), preset] })); }
  deleteEmbeddingPreset(presetId: string): Promise<void> { return this.updateSettings(settings => ({ ...settings, embeddingPresets: settings.embeddingPresets.filter(p => p.id !== presetId), activeEmbeddingPresetId: settings.activeEmbeddingPresetId === presetId ? null : settings.activeEmbeddingPresetId })); }
  fetchModelsForLlmPreset(preset: LlmApiPreset): Promise<string[]> { return this.llm.fetchModels(preset); }
  fetchModelsForEmbeddingPreset(preset: EmbeddingApiPreset): Promise<string[]> { return this.embeddings.fetchModels(preset); }
  testLlmPreset(preset: LlmApiPreset, options?: { useGuard?: boolean }) { return this.llm.testPreset(preset, options); }
  testEmbeddingPreset(preset: EmbeddingApiPreset) { return this.embeddings.testPreset(preset); }
  saveRerankPreset(preset: RerankApiPreset): Promise<void> { return this.updateSettings(settings => ({ ...settings, rerankPresets: [...settings.rerankPresets.filter(p => p.id !== preset.id), preset] })); }
  deleteRerankPreset(presetId: string): Promise<void> { return this.updateSettings(settings => ({ ...settings, rerankPresets: settings.rerankPresets.filter(p => p.id !== presetId), activeRerankPresetId: settings.activeRerankPresetId === presetId ? null : settings.activeRerankPresetId })); }
  fetchModelsForRerankPreset(preset: RerankApiPreset): Promise<string[]> { return this.rerank.fetchModels(preset); }
  testRerankPreset(preset: RerankApiPreset) { return this.rerank.testPreset(preset); }
  listStConnectionProfiles() { return this.host.listProfiles(); }
  getEffectiveTagRules(): TagCleanRule[] { return this.state.settings.characterRuleOverrides[this.host.characterKey ?? ''] ?? this.state.settings.tagRules; }
  previewTagCleaning(rawText: string, rulesOverride?: TagCleanRule[]): CleanResult { return cleanTags(rawText, rulesOverride ?? this.getEffectiveTagRules(), { stripInvisibleChars: this.state.settings.compatibility.stripInvisibleChars }); }
  private proseRulesKey(rules = this.getEffectiveTagRules()): string {
    return JSON.stringify([rules.filter(rule => rule.enabled).sort((a, b) => a.order - b.order), this.state.settings.compatibility.stripInvisibleChars]);
  }
  private cachedProse(message: ChatMessage, rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules)) {
    const cached = this.proseCache.get(message);
    if (cached?.rawMes === message.mes && cached.rulesKey === rulesKey) return cached;
    const cleanedProse = this.previewTagCleaning(message.mes, rules).cleanedProse;
    const result = { rawMes: message.mes, rulesKey, cleanedProse, proseHash: hashText(cleanedProse) };
    this.proseCache.set(message, result);
    return result;
  }
  private async refresh(): Promise<void> {
    if (this.disposed) return;
    const chatId = this.host.chatId;
    if (this.loadedChatId !== null && this.loadedChatId !== chatId) this.clearLoadedChat();
    let refresh = (async () => {
      const revision = ++this.refreshRevision;
      this.refreshFailure = undefined;
      if (!chatId) { if (this.host.accountError) this.reportError(new Error(this.host.accountError)); this.clearLoadedChat(); this.setState({ chatId: null, characterKey: this.host.characterKey, characterName: this.host.characterName, projectedGraph: null, chronicle: [], truncationPlan: null, lastRecall: null, mvuDetected: false }); return; }
      const chat = [...this.host.chat];
      const [deltas, overrides, chapters, snapshots] = await Promise.all([this.storage.getDeltas(chatId, { includeEmbeddings: false }), this.storage.getOverrides(chatId), this.storage.getChapters(chatId), Promise.all(chat.map((message, floorId) => readMvuSnapshot(floorId, message, this.logger)))]);
      if (revision !== this.refreshRevision || chatId !== this.host.chatId || this.disposed) return;
      const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
      const currentPairedUserProseHashes = this.currentPairedUserProseHashes(chat, rules);
      const plan = this.truncationPlan();
      const activeFloorSwipes = chat.map((message, floorId) => ({ floorId, swipeId: message.swipe_id ?? 0 }));
      const persistedStatuses = new Map(deltas.map(delta => [delta.key, delta.status]));
      const checkedDeltas = deltas.map(delta => {
        if (delta.status === 'error' && delta.inputHash === '') return delta;
        const message = chat[delta.floorId];
        if (!message || delta.swipeId !== (message.swipe_id ?? 0)) return delta;
        if (delta.proseHash !== this.cachedProse(message, rules, rulesKey).proseHash) return { ...delta, status: 'stale_edit' as const };
        if (delta.pairedUserProseHash !== undefined && delta.pairedUserProseHash !== currentPairedUserProseHashes.get(delta.floorId)) return { ...delta, status: 'stale_edit' as const };
        return (delta.status === 'ok' || delta.status === 'stale_mvu') && snapshots[delta.floorId].valid && delta.mvuHash !== snapshots[delta.floorId].hash ? { ...delta, status: 'stale_mvu' as const } : delta;
      });
      const projectedGraph = projectGraph(chatId, activeFloorSwipes, checkedDeltas, overrides, { currentProseHashes: this.currentProseHashes(chat, rules), currentPairedUserProseHashes });
      const deltasByPath = new Map(checkedDeltas.map(delta => [`${delta.floorId}::${delta.swipeId}`, delta]));
      const chronicle = chat.map((message, floorId) => {
        const delta = deltasByPath.get(`${floorId}::${message.swipe_id ?? 0}`);
        const clock = projectedGraph.timeline?.floorClocks.get(floorId);
        const timeKey = `${floorId}:${message.swipe_id ?? 0}`;
        return { storyClock: clock?.spanLabel ?? clock?.label, timeMark: clock?.mark, extractedTimeMark: delta?.timeMark, timeMarkOverridden: Object.hasOwn(overrides.floorTimeMarks ?? {}, timeKey), floorId, swipeId: message.swipe_id ?? 0, role: message.is_user ? 'user' as const : 'assistant' as const, speaker: message.name ?? '', previewText: this.cachedProse(message, rules, rulesKey).cleanedProse.slice(0, 150), rawText: message.mes, isHidden: !!message.is_system, zone: plan.hiddenFloorIds.includes(floorId) ? 'hidden' as const : plan.sentFloorIds.includes(floorId) ? 'active' as const : plan.bridgeFloorIds.includes(floorId) ? 'bridge' as const : 'far' as const, status: delta?.status ?? 'unextracted' as const, canKeepAsIs: delta?.status === 'stale_edit' && delta.proseHash !== '' && delta.inputHash !== '' && persistedStatuses.get(delta.key) !== 'error' && persistedStatuses.get(delta.key) !== 'pending', errorMessage: delta?.errorMessage, entityCount: delta?.upsertEntities.length ?? 0, eventCount: delta?.upsertEvents.length ?? 0, edgeCount: delta?.upsertEdges.length ?? 0, hasMvuData: snapshots[floorId].valid, mvuChangedSinceExtract: !!delta && snapshots[floorId].valid && delta.mvuHash !== snapshots[floorId].hash };
      });
      let lastRecall = this.state.chatId === chatId ? this.state.lastRecall : await this.storage.getLatestRecall(chatId);
      if (revision !== this.refreshRevision || chatId !== this.host.chatId || this.disposed) return;
      const trackedFloors = new Set(Array.from({ length: Math.min(12, chat.length) }, (_, index) => Math.max(0, chat.length - 12) + index));
      const firstMvuFloor = snapshots.findIndex(snapshot => snapshot.valid);
      if (firstMvuFloor >= 0) this.observer.trackHistoricalBaseline(chatId, firstMvuFloor, snapshots[firstMvuFloor], chat[firstMvuFloor]);
      for (const job of this.jobs.values()) if (job.chatId === chatId) trackedFloors.add(job.floorId);
      for (const floorId of trackedFloors) if (chat[floorId]) await this.observer.track(chatId, floorId, chat[floorId].swipe_id ?? 0, snapshots[floorId], chat[floorId], floorId < chat.length - 12);
      if (revision !== this.refreshRevision || chatId !== this.host.chatId || this.disposed) return;
      if (this.loadedChatId !== chatId) this.logger.log('info', 'runtime', '聊天已加载', { chatId, floors: chat.length, deltas: checkedDeltas.length });
      this.deltas = checkedDeltas; this.persistedStatuses = persistedStatuses; this.persistedStaleKeys = new Set(deltas.filter(delta => delta.status === 'stale_edit').map(delta => delta.key)); this.overrides = overrides;
      const refreshedChapters = refreshChapterStatuses(chapters, activeFloorSwipes, checkedDeltas, overrides, { currentProseHashes: this.currentProseHashes(chat, rules), currentPairedUserProseHashes });
      if (lastRecall?.activatedChapterIds?.some(id => !refreshedChapters.some(chapter => chapter.id === id))
        || lastRecall?.seedScores.some(score => score.nodeType === 'chapter' && !refreshedChapters.some(chapter => chapter.id === score.nodeId))) lastRecall = null;
      this.chapterEmbeddingHashes.clear();
      for (const chapter of refreshedChapters) {
        if (chapter.embedding === undefined) continue;
        const values = new Float32Array(chapter.embedding.map(value => value === 0 ? 0 : value));
        const bytes = new Uint8Array(values.buffer);
        let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
        for (let index = 0; index < bytes.length; index++) {
          h1 = Math.imul(h1 ^ bytes[index], 0x01000193);
          h2 = Math.imul(h2 ^ bytes[index], 0x85ebca6b);
          if (index % 4 === 3) { h1 ^= h1 >>> 16; h2 ^= h2 >>> 16; }
        }
        this.chapterEmbeddingHashes.set(chapter.id, `${values.length}:${h1 >>> 0}:${h2 >>> 0}`);
      }
      const nextContentKey = this.computeDeltaOverrideContentKey(chatId, refreshedChapters);
      if (nextContentKey !== this.lastGraphContentKey) {
        this.graphContentVersion++;
        this.lastGraphContentKey = nextContentKey;
        this.historicalGraphCache.clear();
      }
      this.loadedChatId = chatId; this.trackedChatMessages = chat;
      this.setState({ chatId, characterKey: this.host.characterKey, characterName: this.host.characterName, projectedGraph,
        chapters: refreshedChapters.map(({ embedding: _embedding, ...chapter }) => chapter),
        chronicle, truncationPlan: plan, lastRecall, mvuDetected: snapshots.some(snapshot => snapshot.detected) });
      if (revision === this.refreshRevision) this.publishedRefreshRevision = revision;
      this.logger.log('debug', 'mvu', '聊天 MVU 扫描完成', { floors: chat.length, mvuDetectedFloors: snapshots.filter(snapshot => snapshot.detected).length });
    })();
    this.latestRefresh = refresh;
    let awaitedRevision = this.refreshRevision;
    // Track only publication work so superseded callers never wait on one another.
    try {
      while (true) {
        try { await refresh; }
        catch (error) {
          if (awaitedRevision === this.refreshRevision) { this.refreshFailure = { revision: awaitedRevision, error }; throw error; }
          if (this.disposed || chatId !== this.host.chatId) throw error;
        }
        if (!this.latestRefresh && this.refreshFailure?.revision === this.refreshRevision) throw this.refreshFailure.error;
        if (this.disposed || chatId !== this.host.chatId || !this.latestRefresh || this.latestRefresh === refresh) return;
        refresh = this.latestRefresh;
        awaitedRevision = this.refreshRevision;
      }
    } finally {
      if (this.latestRefresh === refresh) this.latestRefresh = undefined;
    }
  }
  private captureChatMessages(): Array<{ ref: ChatMessage; mes: string; name: string; swipeId: number; isSystem: boolean }> {
    return this.host.chat.map(ref => ({ ref, mes: ref.mes, name: ref.name ?? '', swipeId: ref.swipe_id ?? 0, isSystem: !!ref.is_system }));
  }
  private hasChatMessagesChanged(snapshot: ReadonlyArray<{ ref: ChatMessage; mes: string; name: string; swipeId: number; isSystem: boolean }>): boolean {
    const chat = this.host.chat;
    return chat.length !== snapshot.length || snapshot.some((entry, idx) => {
      const current = chat[idx];
      return current !== entry.ref || current.mes !== entry.mes || (current.name ?? '') !== entry.name || (current.swipe_id ?? 0) !== entry.swipeId || !!current.is_system !== entry.isSystem;
    });
  }
  private async onMessage(event: string, args: unknown[]): Promise<void> {
    if (this.disposed) return;
    for (const lane of ['generation', 'preview'] as const) {
      const state = this.recallLanes[lane];
      if (state.abort && state.chat && this.hasChatMessagesChanged(state.chat)) this.cancelRecallLane(lane);
    }
    syncManagedTruncationRegex(this.host, this.state.settings, this.host.chat, { generationType: this.regenerationRemoved ? undefined : this.generationType, logger: this.logger, toolsSupported: this.host.toolCallingSupported });
    const settings = this.state.settings;
    const floorId = args.find(arg => typeof arg === 'number') as number | undefined ?? this.host.chat.length - 1;
    const chatId = this.host.chatId, message = this.host.chat[floorId], swipeId = message?.swipe_id ?? 0;
    if (!settings.enabled || settings.trigger.mode !== 'auto_async' || !chatId || !message || (event === 'MESSAGE_SENT' && !settings.trigger.extractUserFloors)) { await this.refresh(); return; }
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined, release: (() => void) | undefined;
    const pending = { chatId, floorId, cancel: () => { cancelled = true; clearTimeout(timer); release?.(); } };
    this.settleTimers.add(pending);
    try {
      if (event === 'MESSAGE_RECEIVED' && settings.compatibility.settleDelayMs > 0) {
        await new Promise<void>(resolve => { release = resolve; timer = setTimeout(resolve, settings.compatibility.settleDelayMs); });
      }
      if (cancelled) return;
      await this.refresh();
      if (cancelled || this.disposed || chatId !== this.host.chatId || this.host.chat[floorId] !== message || (message.swipe_id ?? 0) !== swipeId || !this.state.settings.enabled || this.state.settings.trigger.mode !== 'auto_async') return;
      this.settleTimers.delete(pending);
      await this.extractFloor(floorId);
    } finally { clearTimeout(timer); this.settleTimers.delete(pending); }
  }
  private async onMvuChange(floorId: number, snapshot: MvuSnapshot): Promise<void> {
    const chatId = this.host.chatId;
    const message = this.host.chat[floorId];
    const delta = this.deltas.find(d => d.chatId === chatId && d.floorId === floorId && d.swipeId === (message?.swipe_id ?? 0));
    if (!chatId || !message || !snapshot.valid) return;
    const key = `${chatId}::${floorId}::${message.swipe_id ?? 0}`;
    if (this.jobs.has(key)) { this.pendingMvuFollowup.set(key, snapshot.hash); return; }
    if (this.followupTimers.has(key)) return;
    const persistedStatus = delta ? this.persistedStatuses.get(delta.key) : undefined;
    if (!delta || delta.inputHash === '' || delta.status === 'error' || delta.status === 'pending'
      || persistedStatus === 'error' || persistedStatus === 'pending' || delta.mvuHash === snapshot.hash) return;
    await this.storage.updateDeltaStatuses([{ key: delta.key, expectedExtractedAt: delta.extractedAt, expectedStatus: persistedStatus ?? delta.status, status: 'stale_mvu' }]);
    await this.refresh();
    if (chatId === this.host.chatId && this.state.settings.enabled && this.state.settings.trigger.mvuChangeAction === 'debounce_auto') await this.extractFloor(floorId, { force: true });
  }
  private affectedDownstreamDeltas(floorId: number, source = this.deltas.filter(delta => delta.chatId === this.host.chatId && delta.floorId === floorId && delta.swipeId === (this.host.chat[floorId]?.swipe_id ?? 0))): FloorDelta[] {
    const chatDeltas = this.deltas.filter(delta => delta.chatId === this.host.chatId).sort((a, b) => a.floorId - b.floorId);
    const downstream = chatDeltas.filter(delta => delta.floorId > floorId);
    if (!downstream.length) return [];
    const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    const proseHashes = new Map<number, string>();
    const pairedHashes = new Map<number, string>();
    const proseHashOf = (id: number) => {
      if (!proseHashes.has(id)) {
        const message = this.host.chat[id];
        proseHashes.set(id, message ? this.cachedProse(message, rules, rulesKey).proseHash : '');
      }
      return proseHashes.get(id)!;
    };
    const pairedHashOf = (id: number) => {
      if (!pairedHashes.has(id)) {
        const message = this.host.chat[id], paired = this.host.chat[id - 1];
        const value = message && !message.is_user && !this.state.settings.trigger.extractUserFloors && id > 0 && paired?.is_user && !paired.is_system
          ? hashPairedUser(paired.name ?? '', this.cachedProse(paired, rules, rulesKey).cleanedProse) : '';
        pairedHashes.set(id, value);
      }
      return pairedHashes.get(id)!;
    };
    const isCurrent = (delta: FloorDelta) => !!this.host.chat[delta.floorId]
      && delta.swipeId === (this.host.chat[delta.floorId].swipe_id ?? 0)
      && (delta.status === 'ok' || delta.status === 'stale_mvu')
      && delta.proseHash === proseHashOf(delta.floorId)
      && (delta.pairedUserProseHash === undefined || delta.pairedUserProseHash === pairedHashOf(delta.floorId));
    const strongIds = new Set(source.flatMap(delta => [...delta.upsertEvents.map(event => event.id), ...delta.upsertEdges.map(edge => edge.id)]));
    const entityIds = new Set(source.flatMap(delta => delta.upsertEntities.map(entity => entity.id)));
    const earlier = new Map<string, EntityNode>();
    const merge = (previous: EntityNode | undefined, entity: EntityNode): EntityNode => ({ ...entity, aliases: [...new Set([...(previous?.aliases ?? []), ...entity.aliases])] });
    if (entityIds.size) {
      for (const delta of chatDeltas) if (delta.floorId < floorId && delta.upsertEntities.some(entity => entityIds.has(entity.id)) && isCurrent(delta)) {
        for (const entity of delta.upsertEntities) if (entityIds.has(entity.id)) earlier.set(entity.id, merge(earlier.get(entity.id), entity));
      }
    }
    const definitions = (delta: FloorDelta | undefined) => {
      const result = new Map(earlier);
      for (const entity of delta?.upsertEntities ?? []) result.set(entity.id, merge(result.get(entity.id), entity));
      return result;
    };
    // Re-extraction and swipe switches compare old vs active new contributions; edited target swipes drop out of projection.
    const next = source.at(-1);
    const before = source.length > 1 ? definitions(source[0]) : earlier;
    const after = source.length > 1 ? (next && isCurrent(next) ? definitions(next) : earlier) : definitions(next);
    const originalDefinitions = definitions(source[0]);
    const fields = ['name', 'kind', 'summary'] as const;
    const changedAliasEntities = new Set<string>();
    const changedOverridableEntities = new Map<string, Set<typeof fields[number]>>();
    for (const id of entityIds) {
      const old = before.get(id), updated = after.get(id);
      if (JSON.stringify([...(old?.aliases ?? [])].sort()) !== JSON.stringify([...(updated?.aliases ?? [])].sort())) changedAliasEntities.add(id);
      const changed = new Set(fields.filter(field => old?.[field] !== updated?.[field]));
      if (changed.size) changedOverridableEntities.set(id, changed);
    }
    const affected: FloorDelta[] = [];
    for (let start = 0; start < downstream.length;) {
      let end = start + 1;
      while (end < downstream.length && downstream[end].floorId === downstream[start].floorId) end++;
      // Evaluate every swipe before an active definition at this floor can cut off later floors.
      for (const delta of downstream.slice(start, end)) {
        const references = [...delta.upsertEvents.flatMap(event => [...event.actorIds, ...event.targetIds]), ...delta.upsertEdges.flatMap(edge => [edge.fromId, edge.toId]), ...delta.evidenceSpans.flatMap(span => [...span.entityIds, ...span.eventIds]), ...delta.upsertEntities.map(entity => entity.id), ...delta.invalidateEdgeIds.map(patch => patch.edgeId), ...delta.resolveLoopIds.map(patch => patch.eventId)];
        if (delta.floorId <= floorId + 2 || references.some(id => strongIds.has(id))
          || delta.floorId <= floorId + 20 && references.some(id => changedAliasEntities.has(id) || changedOverridableEntities.has(id))) affected.push(delta);
      }
      if (downstream[start].floorId <= floorId + 20 && changedOverridableEntities.size) {
        for (const delta of downstream.slice(start, end)) if (delta.upsertEntities.some(entity => changedOverridableEntities.has(entity.id)) && isCurrent(delta)) {
          for (const entity of delta.upsertEntities) {
            const changed = changedOverridableEntities.get(entity.id);
            const previous = originalDefinitions.get(entity.id);
            if (!changed) continue;
            for (const field of changed) if (entity[field] !== previous?.[field]) changed.delete(field);
            if (!changed.size) changedOverridableEntities.delete(entity.id);
          }
        }
      }
      start = end;
    }
    return affected;
  }
  private affectedFloors(floorId: number, source?: FloorDelta[]): Set<number> {
    return new Set([floorId, floorId + 1, floorId + 2, ...this.affectedDownstreamDeltas(floorId, source).map(delta => delta.floorId)]);
  }
  private async markDownstreamStale(floorId: number, source?: FloorDelta[], precomputed?: FloorDelta[], invalidateProseHash = false, preDeleteProseHashes?: ReadonlyMap<string, string>): Promise<void> {
    this.historicalGraphCache.clear();
    this.graphRevision++;
    if (invalidateProseHash && !precomputed && this.host.chatId) {
      const chatId = this.host.chatId;
      const updated = new Set(await (preDeleteProseHashes !== undefined
        ? this.storage.invalidateDeltasFromFloor(chatId, floorId, preDeleteProseHashes)
        : this.storage.invalidateDeltasFromFloor(chatId, floorId)));
      if (this.host.chatId === chatId) this.overrides = await this.storage.getOverrides(chatId);
      for (const delta of this.deltas) if (updated.has(delta.key)) { delta.status = 'stale_edit'; delta.proseHash = ''; this.persistedStaleKeys.add(delta.key); }
      return;
    }
    const targets = (precomputed ?? this.affectedDownstreamDeltas(floorId, source)).filter(delta =>
      this.persistedStatuses.get(delta.key) !== 'error' && this.persistedStatuses.get(delta.key) !== 'pending'
      && (delta.status !== 'stale_edit' || !this.persistedStaleKeys.has(delta.key) || (invalidateProseHash && delta.proseHash !== '')));
    const updated = new Set(await this.storage.updateDeltaStatuses(targets.map(delta => ({ key: delta.key, expectedExtractedAt: delta.extractedAt, status: 'stale_edit', invalidateProseHash }))));
    const current = new Set(this.deltas);
    for (const delta of targets) if (updated.has(delta.key) && current.has(delta)) {
      delta.status = 'stale_edit';
      if (invalidateProseHash) delta.proseHash = '';
      this.persistedStaleKeys.add(delta.key);
    }
  }
  private cancelFloorWork(floors: ReadonlySet<number>): void {
    for (const pending of this.settleTimers) if (pending.chatId === this.host.chatId && floors.has(pending.floorId)) { pending.cancel(); this.settleTimers.delete(pending); }
    const matches = (job: Job) => job.chatId === this.host.chatId && floors.has(job.floorId);
    if (this.currentJob && matches(this.currentJob)) this.currentAbort?.abort(new DOMException('正文已编辑', 'AbortError'));
    for (const job of this.queue.filter(matches)) { this.jobs.delete(job.id); job.reject(new DOMException('正文已编辑', 'AbortError')); }
    this.queue = this.queue.filter(job => !matches(job));
    for (const floorId of floors) {
      const prefix = `${this.host.chatId}::${floorId}::`;
      for (const key of this.pendingMvuFollowup.keys()) if (key.startsWith(prefix)) this.pendingMvuFollowup.delete(key);
      for (const [key, timer] of this.followupTimers) if (key.startsWith(prefix)) { clearTimeout(timer); this.followupTimers.delete(key); }
    }
    if (this.host.chatId) this.observer.cancelFloors(this.host.chatId, floors);
    this.setState({ activeJobs: this.state.activeJobs.filter(info => !floors.has(info.floorId)) });
  }
  async keepFloorAsIs(floorId: number): Promise<{ kept: number; restoredDownstream: number }> {
    const empty = { kept: 0, restoredDownstream: 0 };
    const chatId = this.host.chatId, initialChat = this.captureChatMessages();
    await this.ready;
    if (this.disposed || !chatId || chatId !== this.host.chatId || this.hasChatMessagesChanged(initialChat)) return empty;
    const message = this.host.chat[floorId], swipeId = message?.swipe_id ?? 0;
    if (!Number.isInteger(floorId) || floorId < 0 || !message) return empty;
    const key = `${chatId}::${floorId}::${swipeId}`;
    if (this.jobs.has(key)) return empty;
    await this.refresh();
    if (this.disposed || !chatId || chatId !== this.host.chatId || this.hasChatMessagesChanged(initialChat) || this.host.chat[floorId] !== message || (message.swipe_id ?? 0) !== swipeId || this.jobs.has(key)) return empty;
    const activeStale = this.deltas.filter(delta => delta.chatId === chatId && delta.status === 'stale_edit' && delta.inputHash !== ''
      && this.persistedStatuses.get(delta.key) !== 'error' && this.persistedStatuses.get(delta.key) !== 'pending'
      && this.host.chat[delta.floorId] && delta.swipeId === (this.host.chat[delta.floorId].swipe_id ?? 0));
    const target = activeStale.find(delta => delta.key === key);
    if (!target || target.proseHash === '' || target.inputHash === '') return empty;
    const proseHashes = this.currentProseHashes(), pairedHashes = this.currentPairedUserProseHashes();
    const selected = [target], unresolved = new Set(activeStale.filter(delta => delta !== target));
    const activeDeltas = this.deltas.filter(delta => delta.chatId === chatId && this.host.chat[delta.floorId]
      && delta.swipeId === (this.host.chat[delta.floorId].swipe_id ?? 0));
    const editedUnextracted = [...this.editedUnextractedFloors.get(chatId) ?? []];
    const affected = new Map<number, Set<string>>();
    for (const delta of this.affectedDownstreamDeltas(floorId).sort((a, b) => a.floorId - b.floorId)) {
      if (!unresolved.has(delta) || delta.proseHash === '' || delta.inputHash === '' || target.extractedAt > delta.extractedAt
        || delta.proseHash !== proseHashes.get(delta.floorId)
        || (delta.pairedUserProseHash !== undefined && delta.pairedUserProseHash !== pairedHashes.get(delta.floorId)) || this.jobs.has(delta.key)) continue;
      const blocked = editedUnextracted.some(upstream => {
        if (upstream === floorId || upstream >= delta.floorId) return false;
        if (delta.floorId <= upstream + 2) return true;
        const history = this.deltas.filter(item => item.chatId === chatId && item.floorId === upstream);
        if (!history.length) return false;
        if (!affected.has(upstream)) affected.set(upstream, new Set(this.affectedDownstreamDeltas(upstream, history).map(item => item.key)));
        return affected.get(upstream)!.has(delta.key);
      }) || activeDeltas.some(upstream => {
          if (upstream.floorId >= delta.floorId || upstream.floorId === floorId) return false;
          if (!unresolved.has(upstream) && this.persistedStatuses.get(upstream.key) !== 'error'
            && this.persistedStatuses.get(upstream.key) !== 'pending' && upstream.extractedAt <= delta.extractedAt) return false;
          if (!affected.has(upstream.floorId)) affected.set(upstream.floorId, new Set(this.affectedDownstreamDeltas(upstream.floorId).map(item => item.key)));
          return affected.get(upstream.floorId)!.has(delta.key);
        });
      if (!blocked) { selected.push(delta); unresolved.delete(delta); }
    }
    const updated = await this.keepDeltasAsIs(chatId, selected, initialChat, true);
    const kept = Number(updated.has(key)), restoredDownstream = updated.size - kept;
    if (updated.size && chatId === this.host.chatId && !this.disposed) this.toast('success', `已保留原有记忆${restoredDownstream ? `，联动恢复 ${restoredDownstream} 楼` : ''}`);
    return { kept, restoredDownstream };
  }
  async keepStaleFloorsAsIs(options?: { floorStart?: number; floorEnd?: number }): Promise<{ kept: number }> {
    const chatId = this.host.chatId, initialChat = this.captureChatMessages();
    await this.ready;
    if (this.disposed || !chatId || chatId !== this.host.chatId || this.hasChatMessagesChanged(initialChat)) return { kept: 0 };
    const start = options?.floorStart ?? 0, end = options?.floorEnd ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return { kept: 0 };
    await this.refresh();
    if (this.disposed || !chatId || chatId !== this.host.chatId || this.hasChatMessagesChanged(initialChat)) return { kept: 0 };
    const selected = this.deltas.filter(delta => delta.chatId === chatId && delta.floorId >= start && delta.floorId <= end
      && delta.status === 'stale_edit' && delta.proseHash !== '' && delta.inputHash !== '' && !this.jobs.has(delta.key)
      && this.persistedStatuses.get(delta.key) !== 'error' && this.persistedStatuses.get(delta.key) !== 'pending'
      && this.host.chat[delta.floorId] && delta.swipeId === (this.host.chat[delta.floorId].swipe_id ?? 0));
    const updated = await this.keepDeltasAsIs(chatId, selected, initialChat, false);
    if (updated.size && chatId === this.host.chatId && !this.disposed) this.toast('success', `已保留 ${updated.size} 楼的原有记忆`);
    return { kept: updated.size };
  }
  private async keepDeltasAsIs(chatId: string, selected: FloorDelta[], chat: ReturnType<MemoGraphRuntimeController['captureChatMessages']>, allOrNothing: boolean): Promise<Set<string>> {
    if (!selected.length) return new Set();
    const deltas = this.deltas, chapterRevision = this.chapterRevision;
    const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    const [snapshots, persistedDeltas] = await Promise.all([
      Promise.all(selected.map(delta => readMvuSnapshot(delta.floorId, chat[delta.floorId].ref, this.logger))),
      this.storage.getDeltas(chatId, { includeEmbeddings: false }),
    ]);
    if (this.disposed || chatId !== this.host.chatId || this.hasChatMessagesChanged(chat) || rulesKey !== this.proseRulesKey()
      || this.deltas !== deltas || selected.some(delta => this.jobs.has(delta.key))) return new Set();
    const persistedByKey = new Map(persistedDeltas.map(delta => [delta.key, delta]));
    const pairedHashes = this.currentPairedUserProseHashes();
    const forbiddenFloors = new Set<number>();
    const updates: DeltaStatusUpdate[] = selected.flatMap((delta, index) => {
      const persisted = persistedByKey.get(delta.key);
      if (delta.inputHash === '' || !persisted || persisted.proseHash === '' || persisted.inputHash === '' || persisted.status === 'error' || persisted.status === 'pending'
        || persisted.extractedAt !== delta.extractedAt) return [];
      const prose = this.cachedProse(chat[delta.floorId].ref, rules, rulesKey), snapshot = snapshots[index];
      const pairedUserProseHash = persisted.pairedUserProseHash === undefined ? undefined : pairedHashes.get(delta.floorId);
      const status = snapshot.valid ? (persisted.mvuHash !== snapshot.hash ? 'stale_mvu' : 'ok')
        : (snapshot.detected || persisted.status === 'stale_mvu' || persisted.mvuHash !== hashJson(null) ? 'stale_mvu' : 'ok');
      if (status === 'stale_mvu' && (!snapshot.valid || persisted.status !== 'stale_mvu')) forbiddenFloors.add(delta.floorId);
      return [{ key: delta.key, expectedExtractedAt: persisted.extractedAt, expectedProseHash: persisted.proseHash, expectedStatus: persisted.status, status,
        proseHash: prose.proseHash, pairedUserProseHash, inputHash: hashInput(prose.cleanedProse, snapshot.value, pairedUserProseHash || undefined) }];
    });
    if (allOrNothing && updates.length !== selected.length) return new Set();
    const checkedByKey = new Map(deltas.map(delta => [delta.key, delta]));
    const selectedKeys = new Set(selected.map(delta => delta.key));
    const maxSelectedFloor = Math.max(...selected.map(delta => delta.floorId));
    const upstreamBefore = allOrNothing && selected.length > 1
      ? new Map(persistedDeltas.filter(delta => delta.floorId < maxSelectedFloor && delta.swipeId === chat[delta.floorId]?.swipeId && !selectedKeys.has(delta.key)).map(delta => [delta.key, delta]))
      : undefined;
    const paths = chat.map((message, floorId) => ({ floorId, swipeId: message.swipeId }));
    const updated = new Set(await this.storage.applyKeepAsIsTransaction(chatId, updates, {
      allOrNothing,
      isCurrent: () => !this.disposed && chatId === this.host.chatId && !this.hasChatMessagesChanged(chat)
        && rulesKey === this.proseRulesKey() && !selected.some(delta => this.jobs.has(delta.key)),
      validateSnapshot: upstreamBefore
        ? latestDeltas => {
          const latestUpstreams = latestDeltas.filter(delta => delta.floorId < maxSelectedFloor && delta.swipeId === chat[delta.floorId]?.swipeId && !selectedKeys.has(delta.key));
          return latestUpstreams.length === upstreamBefore.size && latestUpstreams.every(delta => {
            const prev = upstreamBefore.get(delta.key);
            return !!prev && delta.status === prev.status && delta.extractedAt === prev.extractedAt && delta.proseHash === prev.proseHash;
          });
        }
        : undefined,
      rebaseChapters: (latestDeltas, chapters, accepted) => {
        if (this.disposed || chatId !== this.host.chatId || this.hasChatMessagesChanged(chat) || chapterRevision !== this.chapterRevision) return [];
        const byKey = new Map(accepted.map(update => [update.key, update]));
        return chapters.flatMap(chapter => {
          const inRange = (floor: number) => floor >= chapter.floorStart && floor <= chapter.floorEnd;
          if (!latestDeltas.some(delta => byKey.has(delta.key) && inRange(delta.floorId)) || [...forbiddenFloors].some(inRange)) return [];
          const oldSources = latestDeltas.map(delta => {
            if (!inRange(delta.floorId) || delta.swipeId !== chat[delta.floorId]?.swipeId || delta.proseHash === '' || delta.inputHash === ''
              || delta.status === 'error' || delta.status === 'pending' || delta.status === 'stale_mvu') return delta;
            return checkedByKey.get(delta.key)?.status === 'stale_edit' ? { ...delta, status: 'ok' as const } : delta;
          });
          const oldGraph = projectChapterGraph(chatId, paths, oldSources, chapter.floorEnd, this.overrides);
          const fingerprints = computeChapterFingerprints(paths, oldSources, chapter.floorStart, chapter.floorEnd, oldGraph);
          if (fingerprints.swipeSignature !== chapter.swipeSignature || fingerprints.sourceDeltaHash !== chapter.sourceDeltaHash) return [];
          const newSources = oldSources.map(delta => {
            const update = byKey.get(delta.key);
            return update ? { ...delta, status: update.status, proseHash: update.proseHash!, pairedUserProseHash: update.pairedUserProseHash, inputHash: update.inputHash! } : delta;
          });
          const graph = projectChapterGraph(chatId, paths, newSources, chapter.floorEnd, this.overrides);
          return [{ ...chapter, ...computeChapterFingerprints(paths, newSources, chapter.floorStart, chapter.floorEnd, graph) }];
        });
      },
    }));
    if (!updated.size || this.disposed || chatId !== this.host.chatId) return updated;
    if (this.chapterAbort || this.autoChapterPending) this.cancelChapterCompaction();
    this.cancelAllRecalls();
    this.host.setMemoryPrompt('', this.state.settings);
    await this.refresh();
    const edited = this.editedUnextractedFloors.get(chatId);
    if (edited && chatId === this.host.chatId && !this.disposed) for (const floor of edited) {
      if (!this.deltas.some(delta => delta.floorId > floor && delta.floorId <= floor + 2 && delta.status === 'stale_edit'
        && delta.proseHash !== '' && this.persistedStatuses.get(delta.key) !== 'error' && this.persistedStatuses.get(delta.key) !== 'pending'
        && delta.swipeId === (this.host.chat[delta.floorId]?.swipe_id ?? 0) && this.host.chat[delta.floorId])) edited.delete(floor);
    }
    return updated;
  }
  extractFloor(floorId: number, options: { force?: boolean } = {}): Promise<void> {
    const chatId = this.host.chatId;
    const message = this.host.chat[floorId];
    if (this.disposed || !this.state.settings.enabled) return Promise.reject(new Error('MemoGraph 已禁用'));
    if (!chatId || !message || !Number.isInteger(floorId) || floorId < 0) return Promise.reject(new Error(this.host.accountError ?? '没有可抽取的聊天楼层'));
    if (floorId === 0 && !this.state.settings.truncation.includeFloor0InGraph) return Promise.resolve();
    const swipeId = message.swipe_id ?? 0;
    const id = `${chatId}::${floorId}::${swipeId}`;
    const previous = this.jobs.get(id);
    if (previous?.message === message) return previous.promise;
    if (previous) {
      const reason = new DOMException('楼层消息已替换', 'AbortError');
      if (this.currentJob === previous) this.currentAbort?.abort(reason);
      this.queue = this.queue.filter(job => job !== previous);
      this.jobs.delete(previous.id); previous.reject(reason);
      clearTimeout(this.followupTimers.get(previous.id)); this.followupTimers.delete(previous.id);
      this.pendingMvuFollowup.delete(previous.id);
      this.observer.cancelFloors(previous.chatId, new Set([floorId]), previous.message);
      this.setState({ activeJobs: this.state.activeJobs.filter(info => info !== previous.info) });
    }
    let resolve!: () => void, reject!: (error: unknown) => void;
    const promise = new Promise<void>((success, failure) => { resolve = success; reject = failure; });
    const info: ExtractionJobInfo = { floorId, swipeId, stage: 'queued', startedAt: Date.now() };
    const job: Job = { id, chatId, floorId, swipeId, message, force: !!options.force, info, promise, resolve, reject };
    this.jobs.set(id, job); this.queue.push(job);
    this.setState({ activeJobs: [...this.state.activeJobs, info] });
    void this.drain();
    return promise;
  }
  private stage(job: Job, stage: ExtractionJobInfo['stage']): void {
    const nextInfo = { ...job.info, stage };
    this.setState({ activeJobs: this.state.activeJobs.map(info => info === job.info ? nextInfo : info) });
    job.info = nextInfo;
  }
  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift()!;
        const abort = new AbortController(); this.currentAbort = abort; this.currentJob = job;
        try { await this.performExtraction(job, abort.signal); job.resolve(); }
        catch (error) {
          if (!abort.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) {
            this.reportError(error);
            const message = this.host.chat[job.floorId];
            if (message && message === job.message && this.host.chatId === job.chatId && (message.swipe_id ?? 0) === job.swipeId) {
              const old = this.deltas.find(delta => delta.key === job.id);
              const prose = this.cachedProse(message).cleanedProse;
              const failure: FloorDelta = { key: job.id, chatId: job.chatId, floorId: job.floorId, swipeId: job.swipeId, proseHash: hashText(prose), mvuHash: '', inputHash: '', extractedAt: Date.now(), upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [], invalidateEdgeIds: [], resolveLoopIds: [], ...old, status: 'error', errorMessage: redactText(String(error)) };
              const save = old
                ? this.storage.updateDeltaStatuses([{ key: old.key, expectedExtractedAt: old.extractedAt, status: 'error', errorMessage: failure.errorMessage }])
                : this.storage.saveDeltaIfAbsent(failure);
              await save.then(() => this.refresh()).catch(storageError => this.reportError(storageError));
            }
          }
          job.reject(error);
        } finally {
          if (this.jobs.get(job.id) === job) this.jobs.delete(job.id);
          this.setState({ activeJobs: this.state.activeJobs.filter(info => info !== job.info) });
          if (this.currentAbort === abort) { this.currentAbort = undefined; this.currentJob = undefined; }
          if (this.pendingMvuFollowup.delete(job.id) && !abort.signal.aborted && job.chatId === this.host.chatId && this.state.settings.enabled && this.state.settings.trigger.mvuChangeAction === 'debounce_auto') {
            this.followupTimers.set(job.id, setTimeout(() => {
              this.followupTimers.delete(job.id);
              if (job.chatId === this.host.chatId && (this.host.chat[job.floorId]?.swipe_id ?? 0) === job.swipeId) void this.extractFloor(job.floorId, { force: true }).catch(error => this.reportError(error));
            }, Math.max(0, this.state.settings.trigger.mvuDebounceSec * 1000)));
          }
        }
      }
    } finally { this.running = false; }
  }
  private async performExtraction(job: Job, signal: AbortSignal): Promise<void> {
    await this.ready;
    signal.throwIfAborted();
    if (job.chatId !== this.host.chatId) throw new Error('聊天已切换，抽取取消');
    const settings = this.state.settings;
    const preset = settings.llmPresets.find(item => item.id === settings.activeExtractPresetId);
    if (!preset) throw new Error('请先选择抽取 API 预设');
    const embedding = settings.embeddingPresets.find(item => item.id === settings.activeEmbeddingPresetId);
    const message = job.message;
    if (this.host.chat[job.floorId] !== message || (message.swipe_id ?? 0) !== job.swipeId) throw new DOMException('楼层消息已替换', 'AbortError');
    if (settings.trigger.mode === 'auto_async' && settings.trigger.autoWaitMvu) {
      const initial = await readMvuSnapshot(job.floorId, message, this.logger);
      const previousSnapshot = job.floorId > 0 ? await readMvuSnapshot(job.floorId - 1, this.host.chat[job.floorId - 1], this.logger) : null;
      if (initial.detected || previousSnapshot?.detected || this.state.mvuDetected) {
        const completed = this.observer.hasCompletedUpdate(job.chatId, job.floorId, job.swipeId, message);
        if (!completed) { this.stage(job, 'waiting_mvu'); await this.observer.waitForUpdate(job.chatId, job.floorId, job.swipeId, settings.trigger.mvuWaitTimeoutMs, signal); }
      }
    }
    if (this.host.chat[job.floorId] !== job.message || (job.message.swipe_id ?? 0) !== job.swipeId) throw new DOMException('楼层消息已替换', 'AbortError');
    this.stage(job, 'cleaning');
    const cleanedProse = this.cachedProse(message).cleanedProse;
    const [snapshot, previousSnapshot] = await Promise.all([readMvuSnapshot(job.floorId, message, this.logger), job.floorId ? readMvuSnapshot(job.floorId - 1, this.host.chat[job.floorId - 1], this.logger) : Promise.resolve(null)]);
    if (snapshot.warning) this.toast('warning', snapshot.warning);
    await this.observer.track(job.chatId, job.floorId, job.swipeId, snapshot, job.message);
    if (this.pendingMvuFollowup.get(job.id) === snapshot.hash) this.pendingMvuFollowup.delete(job.id);
    const previousMessage = job.floorId > 0 ? this.host.chat[job.floorId - 1] : undefined;
    const pairedUserMessage = !message.is_user && !settings.trigger.extractUserFloors && previousMessage?.is_user && !previousMessage.is_system
      ? { floorId: job.floorId - 1, speaker: previousMessage.name ?? '', cleanedProse: this.cachedProse(previousMessage).cleanedProse } : undefined;
    const pairedUserHash = pairedUserMessage ? hashPairedUser(pairedUserMessage.speaker, pairedUserMessage.cleanedProse) : undefined;
    const inputHash = hashInput(cleanedProse, snapshot.value, pairedUserHash);
    const previous = this.deltas.find(delta => delta.key === job.id);
    if (!job.force && previous?.status === 'ok' && previous.inputHash === inputHash) return;
    const graph = this.graphBefore(job.floorId);
    const delta = await this.extractor.extract({ pairedUserMessage, chatId: job.chatId, floorId: job.floorId, swipeId: job.swipeId, cleanedProse, previousProse: this.host.chat.slice(Math.max(0, job.floorId - 2), job.floorId).map(item => this.cachedProse(item).cleanedProse), mvuSnapshot: snapshot.value, previousDelta: previous, mvuDiff: snapshot.valid ? diffMvu(previousSnapshot?.value ?? null, snapshot.value) : '', graph, role: message.is_user ? 'user' : 'assistant', speaker: message.name ?? '' }, preset, embedding, signal, stage => this.stage(job, stage));
    signal.throwIfAborted();
    const current = this.host.chat[job.floorId];
    if (this.host.chatId !== job.chatId || !current || current !== job.message || (current.swipe_id ?? 0) !== job.swipeId) throw new Error('抽取结果已过期，未写入');
    const latestMvu = await readMvuSnapshot(job.floorId, current, this.logger);
    signal.throwIfAborted();
    const afterLatestMvu = this.host.chat[job.floorId];
    if (this.host.chatId !== job.chatId || afterLatestMvu !== job.message || (afterLatestMvu.swipe_id ?? 0) !== job.swipeId) throw new Error('抽取结果已过期，未写入');
    const currentPreviousMessage = this.host.chat[job.floorId - 1];
    const currentPairedUserHash = !current.is_user && !settings.trigger.extractUserFloors && currentPreviousMessage?.is_user && !currentPreviousMessage.is_system
      ? hashPairedUser(currentPreviousMessage.name ?? '', this.cachedProse(currentPreviousMessage).cleanedProse) : undefined;
    if (hashInput(this.cachedProse(current).cleanedProse, latestMvu.value, currentPairedUserHash) !== inputHash) {
      if (latestMvu.hash !== snapshot.hash) {
        this.pendingMvuFollowup.set(job.id, latestMvu.hash);
        if (previous) await this.storage.updateDeltaStatuses([{ key: previous.key, expectedExtractedAt: previous.extractedAt, status: 'stale_mvu' }]);
        else {
          await this.storage.saveDelta({ ...delta, status: 'stale_mvu' });
          this.editedUnextractedFloors.get(job.chatId)?.delete(job.floorId);
        }
        await this.refresh(); this.toast('warning', `第 ${job.floorId} 楼 MVU 在抽取期间改变，记忆已标为过期`); return;
      }
      throw new Error('正文在抽取期间改变，请重新抽取');
    }
    if (this.pendingMvuFollowup.get(job.id) === snapshot.hash) this.pendingMvuFollowup.delete(job.id);
    this.stage(job, 'saving');
    const deletedEvents = previous?.proseHash ? previous.upsertEvents.filter(event => this.overrides.deletedEventIds.includes(event.id)) : [];
    if (deletedEvents.length) {
      const activePaths = new Map([[job.floorId, job.swipeId]]);
      const overrides = await this.storage.updateOverrides(job.chatId, overrides => {
        overrides.deletedEventPaths = [...new Set([...(overrides.deletedEventPaths ?? []), `${job.floorId}:${job.swipeId}`])];
        overrides.deletedEventRedactions ??= [];
        for (const event of deletedEvents) {
          if (overrides.deletedEventRedactions.some(redaction =>
            redaction.eventId === event.id && redaction.floorId === job.floorId && redaction.swipeId === job.swipeId)) continue;
          const resolved = resolveSourceEvent(event.id, [previous!], overrides, activePaths);
          overrides.deletedEventRedactions.push(buildEventRedaction(
            resolved?.event ?? { ...event, ...overrides.eventPatches[event.id] },
            resolved?.proseHash ?? previous!.proseHash,
          ));
        }
      });
      if (this.host.chatId === job.chatId) this.overrides = overrides;
      signal.throwIfAborted();
    }
    await this.storage.saveDelta(delta);
    if (job.chatId === this.host.chatId && delta.proseHash
      && this.overrides.deletedEventRedactions?.some(redaction =>
        redaction.floorId === job.floorId && (redaction.swipeId ?? 0) === job.swipeId && redaction.proseHash !== delta.proseHash)) {
      const synced = await this.storage.updateOverrides(job.chatId, overrides => {
        for (const redaction of overrides.deletedEventRedactions ?? []) {
          if (redaction.floorId === job.floorId && (redaction.swipeId ?? 0) === job.swipeId && redaction.proseHash !== delta.proseHash) {
            redaction.proseHash = delta.proseHash;
          }
        }
      });
      if (this.host.chatId === job.chatId) this.overrides = synced;
    }
    if (job.chatId === this.host.chatId) {
      this.graphRevision++;
      this.historicalGraphCache.clear();
      this.cancelRecallLane('preview');
    }
    this.editedUnextractedFloors.get(job.chatId)?.delete(job.floorId);
    if (!previous || hashJsonExtraction(previous) !== hashJsonExtraction(delta)) await this.markDownstreamStale(job.floorId, [...(previous ? [previous] : []), delta]);
    if (job.chatId !== this.host.chatId) return;
    this.host.chatMetadata.memograph = { version: 1, chatId: job.chatId, lastExtractedFloor: job.floorId, updatedAt: Date.now() };
    await this.host.saveMetadata();
    await this.refresh();
    this.toast('success', `第 ${job.floorId} 楼记忆已同步`);
    this.scheduleCompactionMaintenance(job.chatId);
  }
  private cancelChapterCompaction(): void {
    this.chapterRevision++;
    this.autoChapterPending = undefined;
    this.chapterAbort?.abort();
    this.chapterAbort = undefined;
    if (this.state.compactingChapter) this.setState({ compactingChapter: false });
  }
  async generateChapterSummary(floorStart: number, floorEnd: number, options?: { force?: boolean }): Promise<ChapterSummaryNode | null> {
    const identity = this.captureChatIdentity(), revision = this.chapterRevision;
    await this.ready;
    if (this.disposed || revision !== this.chapterRevision || !this.isChatIdentityCurrent(identity)) return null;
    await this.refresh();
    if (this.disposed || revision !== this.chapterRevision || !this.isChatIdentityCurrent(identity)) return null;
    const chatId = this.host.chatId;
    if (!chatId || this.state.chatId !== chatId) throw new Error('尚未选择聊天');
    if (!Number.isInteger(floorStart) || !Number.isInteger(floorEnd) || floorStart < 0 || floorStart > floorEnd || floorEnd >= this.host.chat.length) throw new Error('章节楼层范围无效');
    const settings = this.state.settings;
    const preset = settings.llmPresets.find(item => item.id === settings.activeExtractPresetId);
    if (!preset) throw new Error('请先配置抽取预设');
    const existing = this.state.chapters.find(chapter => chapter.floorStart === floorStart && chapter.floorEnd === floorEnd && chapter.status === 'ok');
    if (existing && !options?.force) return existing;
    if (this.chapterAbort) return null;
    const abort = new AbortController(); this.chapterAbort = abort;
    this.setState({ compactingChapter: true });
    const paths = this.state.projectedGraph!.activeFloorSwipes;
    const deltas = this.deltas;
    // Stop projection at the chapter boundary so future resolutions and entity updates cannot leak in.
    const graph = projectChapterGraph(chatId, paths, deltas, floorEnd, this.overrides, { currentProseHashes: this.currentProseHashes(), currentPairedUserProseHashes: this.currentPairedUserProseHashes() });
    const embedding = settings.embeddingPresets.find(item => item.id === settings.activeEmbeddingPresetId);
    try {
      const chapter = await new ChapterCompactor(this.llm, this.embeddings).compact(chatId, floorStart, floorEnd, paths, deltas, graph, preset, embedding, abort.signal);
      if (abort.signal.aborted || this.disposed || chatId !== this.host.chatId || this.chapterAbort !== abort) return null;
      await this.refresh();
      if (abort.signal.aborted || this.disposed || chatId !== this.host.chatId || this.chapterAbort !== abort) return null;
      const currentPaths = this.state.projectedGraph!.activeFloorSwipes;
      const currentGraph = projectChapterGraph(chatId, currentPaths, this.deltas, floorEnd, this.overrides, { currentProseHashes: this.currentProseHashes(), currentPairedUserProseHashes: this.currentPairedUserProseHashes() });
      const fingerprints = computeChapterFingerprints(currentPaths, this.deltas, floorStart, floorEnd, currentGraph);
      if (fingerprints.swipeSignature !== chapter.swipeSignature || fingerprints.sourceDeltaHash !== chapter.sourceDeltaHash) return null;
      await this.storage.saveChapter(chapter, abort.signal);
      this.cancelAllRecalls();
      this.host.setMemoryPrompt('', this.state.settings);
      if (abort.signal.aborted || chatId !== this.host.chatId || this.disposed) return null;
      await this.refresh();
      return chapter;
    } catch (error) {
      if (abort.signal.aborted) return null;
      throw error;
    } finally {
      if (this.chapterAbort === abort) {
        this.chapterAbort = undefined;
        this.setState({ compactingChapter: false });
        if (!this.autoChapterPending && this.pendingAutoChapterCheck && chatId === this.host.chatId && !this.disposed && this.state.settings.compaction.autoChapterEnabled) {
          this.pendingAutoChapterCheck = false;
          this.maybeAutoGenerateChapter();
        }
      }
    }
  }
  async deleteChapterSummary(chapterId: string): Promise<void> {
    const requestedChatId = this.host.chatId ?? this.loadedChatId;
    if (requestedChatId && this.host.chatId === requestedChatId && !this.disposed) {
      this.cancelChapterCompaction();
      this.cancelAllRecalls();
      this.host.setMemoryPrompt('', this.state.settings);
    }
    await this.ready;
    const chatId = requestedChatId ?? this.host.chatId;
    if (!chatId) throw new Error('尚未选择聊天');
    const isCurrentChat = () => this.host.chatId === chatId && !this.disposed;
    if (isCurrentChat()) {
      this.cancelChapterCompaction();
      this.cancelAllRecalls();
      this.host.setMemoryPrompt('', this.state.settings);
    }
    await this.storage.deleteChapter(chatId, chapterId);
    if (isCurrentChat()) {
      this.cancelAllRecalls();
      this.host.setMemoryPrompt('', this.state.settings);
      await this.refresh();
    }
  }
  async pruneOldSpanVectors(keepRecentFloors = this.state.settings.compaction.spanVectorKeepRecentFloors): Promise<{ deletedCount: number }> {
    await this.ready;
    if (!Number.isInteger(keepRecentFloors) || keepRecentFloors < 0) throw new Error('切片向量保留楼层必须为非负整数');
    const chatId = this.host.chatId;
    if (!chatId) throw new Error('尚未选择聊天');
    if (keepRecentFloors === 0) return { deletedCount: 0 };
    const deletedCount = await this.storage.deleteSpanEmbeddingsBefore(chatId, Math.max(0, this.host.chat.length - keepRecentFloors));
    return { deletedCount };
  }
  private scheduleCompactionMaintenance(chatId: string): void {
    if (this.disposed || chatId !== this.host.chatId || chatId !== this.state.chatId) return;
    const { compaction } = this.state.settings;
    if (compaction.spanVectorKeepRecentFloors > 0) {
      void this.storage.deleteSpanEmbeddingsBefore(chatId, Math.max(0, this.host.chat.length - compaction.spanVectorKeepRecentFloors))
        .catch(error => this.logger.log('warn', 'storage', '旧切片向量清理失败', error));
    }
    this.maybeAutoGenerateChapter();
  }
  private maybeAutoGenerateChapter(): void {
    const chatId = this.host.chatId;
    const { compaction, truncation } = this.state.settings;
    if (this.disposed || !chatId || chatId !== this.state.chatId || !compaction.autoChapterEnabled) return;
    if (this.autoChapterPending || this.state.compactingChapter) { this.pendingAutoChapterCheck = true; return; }
    this.pendingAutoChapterCheck = false;
    const minStart = truncation.alwaysKeepFloor0 ? 1 : 0;
    const baseStart = Math.max(minStart - 1, ...this.state.chapters.filter(chapter => chapter.status === 'ok').map(chapter => chapter.floorEnd)) + 1;
    const extracted = this.state.chronicle.filter(floor => floor.floorId >= baseStart && (floor.status === 'ok' || floor.status === 'stale_mvu'));
    const interval = compaction.autoChapterInterval;
    if (extracted.length < interval) return;
    let floorStart = -1, floorEnd = -1;
    const activePaths = this.state.projectedGraph!.activeFloorSwipes;
    const proseHashes = this.currentProseHashes(), pairedHashes = this.currentPairedUserProseHashes();
    for (let offset = 0; offset + interval <= extracted.length; offset += interval) {
      const segStart = offset === 0 ? baseStart : extracted[offset].floorId;
      const segEnd = extracted[offset + interval - 1].floorId;
      const graph = projectChapterGraph(chatId, activePaths, this.deltas, segEnd, this.overrides, { currentProseHashes: proseHashes, currentPairedUserProseHashes: pairedHashes });
      if ([...graph.events.values()].some(event => event.floorId >= segStart && event.floorId <= segEnd)) {
        floorStart = segStart; floorEnd = segEnd; break;
      }
    }
    if (floorStart < 0) return;
    const pending = {}; this.autoChapterPending = pending;
    void this.generateChapterSummary(floorStart, floorEnd).then(chapter => {
      if (chapter && this.autoChapterPending === pending) this.pendingAutoChapterCheck = true;
    }).catch(error => {
      this.logger.log('warn', 'runtime', '自动章节摘要生成失败', error);
      if (chatId === this.host.chatId && !this.disposed) this.toast('warning', `自动章节摘要生成失败：${redactText(String(error))}`);
    }).finally(() => {
      if (this.autoChapterPending !== pending) return;
      this.autoChapterPending = undefined;
      if (this.pendingAutoChapterCheck && chatId === this.host.chatId && !this.disposed && this.state.settings.compaction.autoChapterEnabled) {
        this.pendingAutoChapterCheck = false;
        this.maybeAutoGenerateChapter();
      }
    });
  }
  private currentProseHashes(chat = this.host.chat, rules = this.getEffectiveTagRules()): Map<number, string> {
    const rulesKey = this.proseRulesKey(rules);
    return new Map(chat.map((message, floorId) => [floorId, this.cachedProse(message, rules, rulesKey).proseHash]));
  }
  private currentPairedUserProseHashes(chat = this.host.chat, rules = this.getEffectiveTagRules()): Map<number, string> {
    const rulesKey = this.proseRulesKey(rules);
    return new Map(chat.map((message, floorId) => {
      const paired = chat[floorId - 1];
      const pairedHash = !message.is_user && !this.state.settings.trigger.extractUserFloors && floorId > 0 && paired?.is_user && !paired.is_system
        ? hashPairedUser(paired.name ?? '', this.cachedProse(paired, rules, rulesKey).cleanedProse) : '';
      return [floorId, pairedHash];
    }));
  }
  private graphBefore(floorId: number): ProjectedGraph {
    const graph = this.state.projectedGraph;
    return projectGraph(this.host.chatId!, this.host.chat.slice(0, floorId).map((message, id) => ({ floorId: id, swipeId: message.swipe_id ?? 0 })), this.deltas, graph?.manualOverrides ?? this.overrides, { currentProseHashes: this.currentProseHashes(), currentPairedUserProseHashes: this.currentPairedUserProseHashes() });
  }
  async extractPendingFloors(options?: { floorStart?: number; floorEnd?: number }): Promise<{ processed: number; failed: number; skipped: number; cancelled: boolean }> {
    const generation = this.batchCancelGeneration, identity = this.captureChatIdentity();
    const cancelled = () => generation !== this.batchCancelGeneration || !this.isChatIdentityCurrent(identity) || this.disposed;
    const cancelledResult = { processed: 0, failed: 0, skipped: 0, cancelled: true };
    const start = options?.floorStart ?? 0, end = options?.floorEnd ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) throw new Error('楼层区间必须为合法整数，且 0 <= floorStart <= floorEnd');
    await this.ready;
    if (cancelled()) return cancelledResult;
    await this.refresh();
    if (cancelled()) return cancelledResult;
    const floors = this.state.chronicle.filter(item => item.floorId >= start && item.floorId <= end
      && (item.floorId !== 0 || this.state.settings.truncation.includeFloor0InGraph) && (item.role !== 'user' || this.state.settings.trigger.extractUserFloors));
    const skipped = floors.filter(item => item.status === 'ok').length;
    const pending = floors.filter(item => item.status !== 'ok');
    const outcomes = await Promise.allSettled(pending.map(item => this.extractFloor(item.floorId)));
    const isCancelled = (result: PromiseSettledResult<void>) => result.status === 'rejected' && result.reason?.name === 'AbortError';
    const latest = new Map(this.state.chronicle.map(item => [item.floorId, item]));
    const succeeded = (result: PromiseSettledResult<void>, index: number) => result.status === 'fulfilled'
      && this.isChatIdentityCurrent(identity) && latest.get(pending[index].floorId)?.swipeId === pending[index].swipeId
      && latest.get(pending[index].floorId)?.status === 'ok';
    const processed = outcomes.filter(succeeded).length;
    return { processed, failed: outcomes.length - processed - outcomes.filter(isCancelled).length,
      skipped, cancelled: cancelled() || outcomes.some(isCancelled) };
  }
  reextractFloor(floorId: number): Promise<void> { return this.extractFloor(floorId, { force: true }); }
  cancelActiveJobs(): void {
    this.batchCancelGeneration++;
    for (const pending of this.settleTimers) pending.cancel();
    this.settleTimers.clear();
    this.currentAbort?.abort(new DOMException('抽取已取消', 'AbortError'));
    for (const job of this.queue) { this.jobs.delete(job.id); job.reject(new DOMException('抽取已取消', 'AbortError')); }
    this.queue = []; this.jobs.clear(); this.pendingMvuFollowup.clear();
    for (const timer of this.followupTimers.values()) clearTimeout(timer);
    this.followupTimers.clear();
    this.setState({ activeJobs: [] });
  }
  async syncTruncationRegexNow(): Promise<void> { if (this.disposed) { disableManagedTruncationRegex(this.host); return; } syncManagedTruncationRegex(this.host, this.state.settings, this.host.chat, { enable: true, logger: this.logger, toolsSupported: this.host.toolCallingSupported }); }
  private captureChatIdentity(): ChatIdentity {
    const ctx = this.host.getContext();
    return { chatId: this.host.chatId, rawChatId: ctx?.getCurrentChatId?.() ?? ctx?.chatId ?? ctx?.characters?.[ctx.characterId ?? -1]?.chat ?? null, characterKey: this.host.characterKey, firstMessage: this.host.chat[0] ?? null };
  }
  private isChatIdentityCurrent(identity: ChatIdentity): boolean {
    const current = this.captureChatIdentity();
    if (identity.firstMessage !== null && identity.firstMessage !== current.firstMessage) return false;
    return (!identity.chatId || identity.chatId === current.chatId) && (!identity.rawChatId || identity.rawChatId === current.rawChatId) && (!identity.characterKey || identity.characterKey === current.characterKey);
  }
  private cancelRecallLane(lane: RecallLane): void {
    const state = this.recallLanes[lane];
    state.revision++;
    state.abort?.abort();
    state.abort = undefined;
    if (lane === 'generation') {
      this.activeGeneration?.resolve(null);
      // Retain only a current Regex generation's ownership until its copy can be restored.
      if (this.activeGeneration?.truncationMode !== 'regex' || this.disposed || this.activeGeneration?.chatId !== this.host.chatId
        || state.chat && this.hasChatMessagesChanged(state.chat)) this.activeGeneration = undefined;
    }
    state.chat = undefined;
  }
  private cancelAllRecalls(): void {
    this.cancelRecallLane('generation');
    this.cancelRecallLane('preview');
  }
  private async checkPublishedRecall(abort: AbortController, cancelled: () => boolean, graphRevision: number, contentVersion: number, rollbackSavedRecall?: () => Promise<void>): Promise<{ isCancelled: boolean; isContentStale: boolean }> {
    while (!cancelled() && this.latestRefresh && this.refreshRevision !== this.publishedRefreshRevision) {
      const pendingRefresh = this.latestRefresh;
      let onAbort!: () => void;
      const aborted = new Promise<void>(resolve => {
        onAbort = resolve;
        abort.signal.addEventListener('abort', onAbort, { once: true });
      });
      try { await Promise.race([pendingRefresh.catch(() => {}), aborted]); }
      finally { abort.signal.removeEventListener('abort', onAbort); }
      if (this.latestRefresh === pendingRefresh) break;
    }
    const isCancelled = cancelled();
    const isContentStale = this.graphRevision !== graphRevision || this.graphContentVersion !== contentVersion
      || this.refreshRevision !== this.publishedRefreshRevision;
    if (isCancelled || isContentStale) await rollbackSavedRecall?.();
    return { isCancelled, isContentStale };
  }
  async runRecallPreview(queryOverride?: string): Promise<RecallSnapshot | null> {
    const identity = this.captureChatIdentity();
    await this.ready;
    if (!this.isChatIdentityCurrent(identity)) return null;
    const chatId = this.host.chatId;
    if (chatId && this.loadedChatId !== null && this.loadedChatId !== chatId) this.clearLoadedChat();
    this.cancelRecallLane('preview');
    const lane = this.recallLanes.preview, revision = lane.revision;
    const generation = this.activeGeneration;
    const abort = new AbortController(), chat = this.captureChatMessages();
    lane.abort = abort; lane.chat = chat;
    let onAbort!: () => void;
    const cancelled = new Promise<null>(resolve => {
      onAbort = () => resolve(null);
      abort.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      if (queryOverride === undefined && generation?.chatId === chatId) {
        const snapshot = await Promise.race([generation.promise, cancelled]);
        if (abort.signal.aborted || revision !== lane.revision || this.disposed || chatId !== this.host.chatId || this.hasChatMessagesChanged(chat)) return null;
        return snapshot;
      }
      try { await Promise.race([generation?.chatId === chatId ? generation.refreshPromise : this.refresh(), cancelled]); }
      catch (error) {
        if (abort.signal.aborted || revision !== lane.revision || this.disposed || chatId !== this.host.chatId || this.hasChatMessagesChanged(chat)) return null;
        throw error;
      }
      if (abort.signal.aborted || revision !== lane.revision || this.disposed || !chatId || chatId !== this.host.chatId || this.loadedChatId !== chatId || this.hasChatMessagesChanged(chat)) return null;
      const plan = this.state.truncationPlan;
      if (!plan || this.state.projectedGraph?.chatId !== chatId) return null;
      const graphRevision = this.graphRevision, contentVersion = this.graphContentVersion;
      let rollbackSavedRecall: (() => Promise<void>) | undefined;
      const snapshot = await this.computeRecall('preview', queryOverride, plan, revision, abort, chat, rollback => { rollbackSavedRecall = rollback; });
      if (snapshot) {
        const { isCancelled } = await this.checkPublishedRecall(abort, () => abort.signal.aborted || revision !== lane.revision || this.disposed
          || chatId !== this.host.chatId || this.hasChatMessagesChanged(chat), graphRevision, contentVersion, rollbackSavedRecall);
        if (isCancelled) return null;
      }
      return snapshot;
    } finally {
      abort.signal.removeEventListener('abort', onAbort);
      if (lane.abort === abort) { lane.abort = undefined; lane.chat = undefined; }
    }
  }
  private computeDeltaOverrideContentKey(chatId: string, chapters = this.state.chapters): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const mixNum = (v: number) => {
      const n = Number.isFinite(v) ? Math.round(v * 1e4) : 0;
      h1 = Math.imul(h1 ^ (n & 0xffff), 0x01000193);
      h1 = Math.imul(h1 ^ ((n >>> 16) & 0xffff), 0x01000193);
      h2 = Math.imul(h2 ^ n, 0x85ebca6b);
    };
    const mixStr = (s: string | undefined) => {
      if (s === undefined) { mixNum(-1); return; }
      const len = s.length;
      mixNum(len);
      for (let i = 0; i < len; i++) {
        const ch = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 0x01000193);
        h2 = Math.imul(h2 ^ ((ch << 5) ^ i), 0x85ebca6b);
      }
    };
    const mixStrList = (list: readonly string[] | undefined) => {
      if (!list) { mixNum(-1); return; }
      mixNum(list.length);
      for (const item of list) mixStr(item);
    };
    mixStr(chatId);
    mixNum(this.deltas.length);
    for (const d of this.deltas) {
      mixStr(d.key);
      mixNum(d.floorId);
      mixNum(d.swipeId);
      mixNum(d.extractedAt);
      mixStr(d.status);
      mixStr(d.proseHash);
      mixStr(d.pairedUserProseHash);
      mixStr(d.inputHash);
      mixStr(d.mvuHash);
      if (d.timeMark) {
        mixNum(d.timeMark.days ?? -1);
        mixStr(d.timeMark.slot);
        mixStr(d.timeMark.jump);
        mixStr(d.timeMark.anchor);
      } else {
        mixNum(-2);
      }
      mixNum(d.upsertEntities.length);
      for (const e of d.upsertEntities) {
        mixStr(e.id); mixStr(e.name); mixStr(e.kind); mixStr(e.summary);
        mixStrList(e.aliases); mixNum(e.firstFloor); mixNum(e.lastFloor); mixNum(e.locked ? 1 : 0);
        mixNum(e.embedding?.length ?? -1);
      }
      mixNum(d.upsertEvents.length);
      for (const e of d.upsertEvents) {
        mixStr(e.id); mixNum(e.floorId); mixNum(e.swipeId); mixStr(e.modality);
        mixStrList(e.actorIds); mixStrList(e.targetIds);
        mixStr(e.atom); mixStr(e.causalNotes); mixStr(e.sceneTag);
        mixStrList(e.verbatimQuotes); mixStrList(e.mvuDiffNotes); mixStr(e.mvuDiscrepancy);
        mixStr(e.salience === undefined ? 'undef' : String(e.salience)); mixNum(e.locked ? 1 : 0); mixNum(e.embedding?.length ?? -1);
        if (e.openLoop) {
          mixStr(e.openLoop.id); mixStr(e.openLoop.description); mixStr(e.openLoop.triggerCondition);
          mixStr(e.openLoop.status); mixNum(e.openLoop.resolvedAtFloor ?? -1);
        } else {
          mixNum(-2);
        }
        if (e.retrievalCues) {
          mixNum(e.retrievalCues.version);
          mixStrList(e.retrievalCues.concepts);
          mixStrList(e.retrievalCues.searchAliases);
          mixStrList(e.retrievalCues.implicitCues);
          mixStr(e.retrievalCues.contextHint);
        } else {
          mixNum(-2);
        }
      }
      mixNum(d.upsertEdges.length);
      for (const e of d.upsertEdges) {
        mixStr(e.id); mixStr(e.kind); mixStr(e.fromId); mixStr(e.toId);
        mixStr(e.label); mixStr(e.detail);
        mixNum(e.validFromFloor); mixNum(e.invalidAtFloor ?? -1);
        mixNum(e.sourceFloor); mixNum(e.sourceSwipeId); mixStr(String(e.weight)); mixNum(e.locked ? 1 : 0);
      }
      mixNum(d.evidenceSpans.length);
      for (const s of d.evidenceSpans) {
        mixStr(s.id); mixNum(s.floorId); mixNum(s.swipeId); mixStr(s.role); mixStr(s.speaker);
        mixStr(s.text); mixStrList(s.entityIds); mixStrList(s.eventIds); mixNum(s.embedding?.length ?? -1);
      }
      mixNum(d.invalidateEdgeIds.length);
      for (const inv of d.invalidateEdgeIds) { mixStr(inv.edgeId); mixNum(inv.invalidAtFloor); }
      mixNum(d.resolveLoopIds.length);
      for (const res of d.resolveLoopIds) { mixStr(res.eventId); mixStr(res.status); mixNum(res.resolvedAtFloor); }
    }
    mixStr(JSON.stringify(this.overrides));
    mixNum(chapters.length);
    for (const chapter of chapters) {
      mixStr(chapter.id); mixStr(chapter.status); mixNum(chapter.floorStart); mixNum(chapter.floorEnd);
      mixStr(String(chapter.createdAt)); mixStr(chapter.title); mixStr(chapter.storyTimeSpan); mixStr(chapter.summary);
      mixStrList(chapter.netStateChanges); mixStrList(chapter.keyEntityIds); mixStrList(chapter.milestoneEventIds);
      mixStr(this.chapterEmbeddingHashes.get(chapter.id));
    }
    return `${chatId}::${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }
  private computeHistoricalGraphCacheKey(
    chatId: string,
    paths: ReadonlyArray<{ floorId: number; swipeId: number }>,
    entityOnlyFloors: ReadonlySet<number>,
    maxFloor: number,
    fullPaths: ReadonlyArray<{ floorId: number; swipeId: number }>,
    currentProseHashes: ReadonlyMap<number, string>,
    currentPairedUserProseHashes: ReadonlyMap<number, string>,
  ): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const mixNum = (v: number) => {
      const n = Number.isFinite(v) ? Math.round(v * 1e4) : 0;
      h1 = Math.imul(h1 ^ (n & 0xffff), 0x01000193);
      h1 = Math.imul(h1 ^ ((n >>> 16) & 0xffff), 0x01000193);
      h2 = Math.imul(h2 ^ n, 0x85ebca6b);
    };
    const mixStr = (s: string | undefined) => {
      if (!s) { mixNum(-1); return; }
      const len = s.length;
      mixNum(len);
      for (let i = 0; i < len; i++) {
        const ch = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 0x01000193);
        h2 = Math.imul(h2 ^ ((ch << 5) ^ i), 0x85ebca6b);
      }
    };
    mixStr(chatId);
    mixNum(maxFloor);
    mixNum(paths.length);
    for (const p of paths) { mixNum(p.floorId); mixNum(p.swipeId); }
    mixNum(entityOnlyFloors.size);
    for (const f of [...entityOnlyFloors].sort((a, b) => a - b)) mixNum(f);
    mixNum(fullPaths.length);
    for (const p of fullPaths) {
      mixNum(p.floorId);
      mixNum(p.swipeId);
      mixStr(currentProseHashes.get(p.floorId));
      mixStr(currentPairedUserProseHashes.get(p.floorId));
    }
    mixStr(this.computeDeltaOverrideContentKey(chatId));
    return `${chatId}::${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }
  private getOrBuildHistoricalGraph(projected: ProjectedGraph, plan: TruncationPlan): { graph: ProjectedGraph; authorityGraph: ProjectedGraph } {
    const historical = new Set(plan.truncatedFloorIds);
    const firstTruncatedFloor = Math.min(Infinity, ...historical);
    const entityOnlyFloors = new Set(plan.sentFloorIds.filter(floorId => historical.size > 0 && floorId < firstTruncatedFloor));
    const paths = this.host.chat.map((message, floorId) => ({ floorId, swipeId: message.swipe_id ?? 0 })).filter(path => historical.has(path.floorId) || entityOnlyFloors.has(path.floorId));
    const maxFloor = Math.max(-1, ...plan.sentFloorIds, ...plan.truncatedFloorIds);
    const fullPaths = this.host.chat.slice(0, maxFloor + 1).map((message, floorId) => ({ floorId, swipeId: message.swipe_id ?? 0 }));
    const currentProseHashes = this.currentProseHashes(), currentPairedUserProseHashes = this.currentPairedUserProseHashes();
    const cacheKey = this.computeHistoricalGraphCacheKey(projected.chatId, paths, entityOnlyFloors, maxFloor, fullPaths, currentProseHashes, currentPairedUserProseHashes);
    const cached = this.historicalGraphCache.get(cacheKey);
    if (cached) {
      this.historicalGraphCache.delete(cacheKey);
      this.historicalGraphCache.set(cacheKey, cached);
      return cached;
    }
    const graph = projectGraph(projected.chatId, paths, this.deltas, this.overrides, { currentProseHashes, currentPairedUserProseHashes, entityOnlyFloors });
    const authorityGraph = maxFloor === this.host.chat.length - 1
      ? projected
      : projectGraph(projected.chatId, fullPaths, this.deltas, this.overrides, { currentProseHashes, currentPairedUserProseHashes });
    graph.timeline = authorityGraph.timeline;
    const entry = { graph, authorityGraph };
    this.historicalGraphCache.set(cacheKey, entry);
    if (this.historicalGraphCache.size > MemoGraphRuntimeController.MAX_HISTORICAL_GRAPH_CACHE) {
      const oldestKey = this.historicalGraphCache.keys().next().value;
      if (oldestKey !== undefined) this.historicalGraphCache.delete(oldestKey);
    }
    return entry;
  }
  private async computeRecall(lane: RecallLane, queryOverride: string | undefined, plan: TruncationPlan, revision: number, abort: AbortController, initialChat: NonNullable<RecallLaneState['chat']>, onSaved?: (rollback: () => Promise<void>) => void): Promise<RecallSnapshot | null> {
    const state = this.recallLanes[lane];
    if (revision !== state.revision) return null;
    const projected = this.state.projectedGraph;
    if (!projected) return null;
    const startGraphRevision = this.graphRevision;
    const startGraphContentVersion = this.graphContentVersion;
    const contentStale = () => this.graphContentVersion !== startGraphContentVersion;
    const { graph, authorityGraph } = this.getOrBuildHistoricalGraph(projected, plan);
    const chatId = this.host.chatId;
    const chatChanged = () => this.hasChatMessagesChanged(initialChat);
    const sentFloorIds = [...plan.sentFloorIds].reverse();
    const sentFloorSet = new Set(plan.sentFloorIds);
    const queryFloorId = sentFloorIds.find(id => this.host.chat[id]?.is_user)
      ?? sentFloorIds.find(id => !!this.host.chat[id]) ?? -1;
    const queryMessage = this.host.chat[queryFloorId];
    const rawQueryText = queryOverride ?? (queryMessage ? this.cachedProse(queryMessage).cleanedProse : '');
    const settings = this.state.settings;
    const latestAssistantId = [...plan.sentFloorIds].reverse().find(id => !this.host.chat[id]?.is_user);
    const initialIntent = classifyRecallIntent({ latestUserText: rawQueryText, graph: projected });
    const nextOptions = {
      intent: initialIntent,
      authorityGraph,
      ...(initialIntent.explicitPerspectiveIds?.length
        ? { perspective: { mode: 'character' as const, entityIds: initialIntent.explicitPerspectiveIds } }
        : {}),
      usePmi: false,
      usePrf: false,
    };
    const constraint = initialIntent.timeConstraint;
    const upperFloor = constraint?.asOfFloor ?? constraint?.toFloor, fromFloor = constraint?.fromFloor;
    let plannerBaseGraph = graph, authorityForCheck = authorityGraph;
    if (upperFloor !== undefined) {
      const historical = authorityGraph.activeFloorSwipes.some(path => path.floorId > upperFloor)
        || (getProjectionSource(authorityGraph)?.deltas ?? []).some(delta => delta.chatId === authorityGraph.chatId && delta.floorId > upperFloor);
      authorityForCheck = sliceProjectedGraphAsOfFloor(authorityGraph, upperFloor, { historical, preserveDeletions: true });
      plannerBaseGraph = graph === authorityGraph ? authorityForCheck : sliceProjectedGraphAsOfFloor(graph, upperFloor, { historical, preserveDeletions: true });
    }
    const activeDeltasByFloor = new Map<number, FloorDelta>();
    for (const delta of this.deltas) {
      if (delta.chatId !== chatId || delta.swipeId !== (this.host.chat[delta.floorId]?.swipe_id ?? 0)) continue;
      const latest = activeDeltasByFloor.get(delta.floorId);
      if (!latest || latest.extractedAt <= delta.extractedAt) activeDeltasByFloor.set(delta.floorId, delta);
    }
    const pairedUserProseHashes = this.currentPairedUserProseHashes(), currentProseHashes = this.currentProseHashes();
    const deletedEventFloors = collectDeletedEventFloors(projected, [...activeDeltasByFloor.values()], currentProseHashes);
    const checkFloorProseAllowed = (floorId: number): boolean => {
      if (deletedEventFloors.has(floorId)) return false;
      if (upperFloor !== undefined && floorId > upperFloor || fromFloor !== undefined && floorId < fromFloor) return false;
      const message = this.host.chat[floorId];
      if (!message) return false;
      const text = this.cachedProse(message).cleanedProse;
      const delta = activeDeltasByFloor.get(floorId);
      if (delta && (!['ok', 'stale_mvu'].includes(delta.status) || delta.proseHash !== this.cachedProse(message).proseHash
        || delta.pairedUserProseHash !== undefined && delta.pairedUserProseHash !== pairedUserProseHashes.get(floorId)
        || delta.upsertEvents.some(event => this.overrides.deletedEventIds.includes(event.id) || !authorityForCheck.events.has(event.id)))) return false;
      if (nextOptions.perspective?.mode === 'character') {
        if (!delta) return false;
        const events = [...authorityForCheck.events.values()].filter(event => event.floorId === floorId);
        const view = filterByPerspective(authorityForCheck, nextOptions.perspective, {
          events, spans: [{ id: `recent:${floorId}`, floorId, swipeId: message.swipe_id ?? 0,
            role: message.is_user ? 'user' : 'assistant', speaker: message.name ?? '', text, entityIds: [], eventIds: events.map(event => event.id) }],
          asOfFloor: upperFloor,
        });
        if (!events.length || view.events!.length !== events.length || !view.spans!.length) return false;
      }
      return true;
    };
    const floorProseAllowed = new Map<number, boolean>();
    const isFloorProseAllowed = (floorId: number): boolean => {
      if (!floorProseAllowed.has(floorId)) floorProseAllowed.set(floorId, checkFloorProseAllowed(floorId));
      return floorProseAllowed.get(floorId)!;
    };
    const safeQueryText = queryOverride === undefined && queryMessage && !queryMessage.is_user && !isFloorProseAllowed(queryFloorId)
      ? '' : rawQueryText;
    const queryText = safeQueryText;
    const recentTexts = plan.sentFloorIds.slice(-3).flatMap(floorId =>
      floorId !== queryFloorId && isFloorProseAllowed(floorId) ? [this.cachedProse(this.host.chat[floorId]).cleanedProse] : []);
    if (queryText.trim()) recentTexts.push(queryText);
    let localGraph = upperFloor !== undefined ? authorityForCheck : projected;
    if (nextOptions.perspective?.mode === 'character') {
      const view = filterByPerspective(authorityForCheck, nextOptions.perspective, {
        entities: [...localGraph.entities.values()], events: [...localGraph.events.values()],
        edges: [...localGraph.edges.values()], spans: [...localGraph.spans.values()], asOfFloor: upperFloor,
      });
      localGraph = { ...localGraph,
        entities: new Map(view.entities!.map(entity => [entity.id, entity])),
        events: new Map(view.events!.map(event => [event.id, event])),
        edges: new Map(view.edges!.map(edge => [edge.id, edge])),
        spans: new Map(view.spans!.map(span => [span.id, span])),
      };
    }
    const local = buildLocalRecallContext({ latestUserText: queryText, recentTexts,
      latestAssistantText: latestAssistantId !== undefined && recentTexts.includes(this.cachedProse(this.host.chat[latestAssistantId]).cleanedProse)
        ? this.cachedProse(this.host.chat[latestAssistantId]).cleanedProse : '',
      truncationPlan: plan, deltas: this.deltas.filter(delta => sentFloorSet.has(delta.floorId)
        && (!(nextOptions.perspective?.mode === 'character' || upperFloor !== undefined || fromFloor !== undefined || safeQueryText !== rawQueryText)
          || isFloorProseAllowed(delta.floorId))), graph: localGraph });
    nextOptions.intent = safeQueryText === rawQueryText ? local.intent : initialIntent;
    let queries = local.queries, rewrittenQueries: string[] = [], plannerEntityIds: string[] = [], plannerLoopIds: string[] = [];
    let prepared: PreparedRecallCandidates | undefined;
    let decisionResult: RecallDecisionResult | undefined;
    const chapters = this.state.chapters.filter(chapter => {
      if (chapter.status !== 'ok') return false;
      for (let f = chapter.floorStart; f <= chapter.floorEnd; f++) if (!plan.farTruncatedFloorIds.includes(f)) return false;
      return true;
    });
    const nodeEmbeddings = new Map<string, Float32Array>();
    let queryEmbeddings: number[][] | undefined, rerankScores: Map<string, number> | undefined, rerankThreshold: number | undefined;
    const stale = () => abort.signal.aborted || revision !== state.revision || this.graphRevision !== startGraphRevision
      || (lane === 'generation' && contentStale()) || chatId !== this.host.chatId || chatChanged() || this.disposed;
    const awaitPendingRefreshIfNeeded = async (includePreview = false): Promise<boolean> => {
      if (stale()) return false;
      while ((lane === 'generation' || includePreview) && this.latestRefresh && this.refreshRevision !== this.publishedRefreshRevision) {
        const pendingRefresh = this.latestRefresh;
        let onAbort!: () => void;
        const cancelled = new Promise<void>(resolve => {
          onAbort = () => resolve();
          abort.signal.addEventListener('abort', onAbort, { once: true });
        });
        try { await Promise.race([pendingRefresh.catch(() => {}), cancelled]); }
        finally { abort.signal.removeEventListener('abort', onAbort); }
        if (stale()) return false;
        if (this.latestRefresh === pendingRefresh) break;
      }
      return !stale() && (!(lane === 'generation' || includePreview) || !contentStale() && this.refreshRevision === this.publishedRefreshRevision);
    };
    if (stale()) return null;
    if (plan.truncatedFloorIds.length > 0) {
      if (!await awaitPendingRefreshIfNeeded()) return null;
      const rewritePreset = settings.llmPresets.find(item => item.id === (settings.retrieval.queryRewritePresetId ?? settings.activeExtractPresetId));
      if (plan.farTruncatedFloorIds.length > 0 && settings.retrieval.queryRewriteEnabled && rewritePreset) {
        try {
          let plannerGraph = plannerBaseGraph;
          plannerGraph = { ...plannerGraph,
            events: new Map([...plannerGraph.events].filter(([, event]) => fromFloor === undefined || event.floorId >= fromFloor)
              .map(([id, event]) => [id, { ...event, openLoop: authorityForCheck.events.get(id)?.openLoop }])),
            edges: new Map([...plannerGraph.edges].filter(([, edge]) => fromFloor === undefined || edge.sourceFloor >= fromFloor)),
          };
          plannerGraph.spans = new Map([...plannerGraph.spans].filter(([, span]) => (fromFloor === undefined || span.floorId >= fromFloor)
            && span.eventIds.every(id => plannerGraph.events.has(id))));
          if (nextOptions.perspective?.mode === 'character') {
            const view = filterByPerspective(authorityForCheck, nextOptions.perspective, {
              entities: [...plannerGraph.entities.values()], events: [...plannerGraph.events.values()],
              edges: [...plannerGraph.edges.values()], spans: [...plannerGraph.spans.values()], asOfFloor: upperFloor,
            });
            plannerGraph = { ...plannerGraph, entities: new Map(view.entities!.map(entity => [entity.id, entity])),
              events: new Map(view.events!.map(event => [event.id, event])),
              edges: new Map(view.edges!.map(edge => [edge.id, edge])),
              spans: new Map(view.spans!.map(span => [span.id, span])),
            };
          }
          if (fromFloor !== undefined) {
            const referenced = new Set([
              ...[...plannerGraph.events.values()].flatMap(event => [...event.actorIds, ...event.targetIds]),
              ...[...plannerGraph.edges.values()].flatMap(edge => [edge.fromId, edge.toId]),
              ...[...plannerGraph.spans.values()].flatMap(span => span.entityIds),
            ]);
            plannerGraph.entities = new Map([...plannerGraph.entities].filter(([id]) => referenced.has(id)));
          }
          const result = await planRecallQueries(this.llm, rewritePreset, { recentTexts: [...new Set([...recentTexts.filter(text => text !== queryText), queryText].filter(Boolean))].slice(-3), shortContinue: local.shortContinue, graph: plannerGraph }, abort.signal, this.logger);
          if (stale()) return null;
          queries = rewrittenQueries = result.queries; plannerEntityIds = result.entityIds; plannerLoopIds = result.loopIds;
        } catch (error) {
          if (stale()) return null;
          this.logger.log('warn', 'recall', 'Query Planner 不可用，降级为本地查询', error);
          this.toast('warning', `Query 重写不可用，已使用本地查询：${redactText(String(error))}`);
        }
      }
      if (!await awaitPendingRefreshIfNeeded()) return null;
      const preset = settings.embeddingPresets.find(item => item.id === settings.activeEmbeddingPresetId);
      if (settings.activeEmbeddingPresetId) {
        try {
          const stored = await this.storage.getEmbeddingsForChat(chatId!);
          if (stale()) return null;
          for (const chapter of chapters) {
            const record = stored.get(chapter.id);
            if (record?.extractedAt === chapter.createdAt && record.vector.length) nodeEmbeddings.set(chapter.id, record.vector);
          }
          for (const [id, key] of graph.embeddingKeys ?? []) {
            if (graph.invalidatedEmbeddingIds?.has(id) || !(graph.entities.has(id) || graph.events.has(id) || graph.spans.has(id))) continue;
            const record = stored.get(key);
            if (record?.vector.length && record.extractedAt === graph.embeddingVersions?.get(id)) nodeEmbeddings.set(id, record.vector);
          }
        } catch (error) {
          if (stale()) return null;
          this.logger.log('warn', 'recall', '向量存储读取失败，降级为 BM25/PPR', error);
          this.toast('warning', `向量存储读取失败，已使用关键词召回：${redactText(String(error))}`);
        }
      }
      const hasHistoricalEmbedding = nodeEmbeddings.size > 0 || [...graph.entities.values(), ...graph.events.values(), ...graph.spans.values()].some(node => !!node.embedding?.length);
      if (preset && hasHistoricalEmbedding && queries.length) {
        if (!await awaitPendingRefreshIfNeeded()) return null;
        try { queryEmbeddings = await this.embeddings.embed(preset, queries.slice(0, 4), abort.signal); }
        catch (error) {
          if (stale()) return null;
          this.logger.log('warn', 'recall', 'Embedding 不可用，降级为 BM25/PPR', error);
          this.toast('warning', `Embedding 不可用，已使用关键词召回：${redactText(String(error))}`);
        }
        if (stale()) return null;
      }
      const request = { nextOptions, chapters, queryText, recentTexts, queries, queryEmbeddings, nodeEmbeddings, activeEntityAnchors: local.activeEntityAnchors, plannerEntityIds, plannerLoopIds, truncationPlan: plan, budget: settings.budget };
      prepared = prepareRecallCandidates(graph, request);
      const rerankPreset = settings.rerankPresets.find(item => item.id === settings.activeRerankPresetId);
      if (plan.farTruncatedFloorIds.length > 0 && rerankPreset) {
        const documents = selectRerankCandidates(graph, request, prepared);
        if (documents.length) {
          if (!await awaitPendingRefreshIfNeeded()) return null;
          try {
            const scores = await this.rerank.rerank(rerankPreset, queries.join('\n'), documents.map(document => document.text), abort.signal);
            if (stale()) return null;
            // top_n omits lower-ranked rows; treat these as rejected candidates.
            rerankScores = new Map(documents.map(document => [document.id, 0]));
            for (const score of scores) rerankScores.set(documents[score.index].id, score.relevanceScore);
            rerankThreshold = rerankPreset.scoreThreshold;
          } catch (error) {
            if (stale()) return null;
            this.logger.log('warn', 'recall', 'Rerank 不可用，保留本地召回排序', error);
            this.toast('warning', `Rerank 不可用，已使用本地排序：${redactText(String(error))}`);
          }
        }
      }
      const decisionPreset = settings.llmPresets.find(p => p.id === (settings.retrieval.decisionPresetId ?? settings.activeExtractPresetId));
      if (plan.farTruncatedFloorIds.length > 0 && settings.retrieval.decisionEnabled && decisionPreset) {
        const candidates = selectDecisionCandidates(graph, { ...request, rerankScores }, prepared, settings.retrieval.decisionMaxCandidates);
        if (candidates.events.length || candidates.chapters.length) {
          if (!await awaitPendingRefreshIfNeeded()) return null;
          try {
            decisionResult = await decideRecallSelection(this.llm, decisionPreset, { queryText, recentTexts, activeEntityNames: [...new Set([
              ...local.activeEntityAnchors.map(anchor => anchor.entityId), ...plannerEntityIds,
            ])].flatMap(id => {
              const entity = prepared!.entities.get(id);
              return entity ? [entity.name] : [];
            }), candidates }, abort.signal, this.logger);
            if (stale()) return null;
          } catch (error) {
            if (stale()) return null;
            this.logger.log('warn', 'recall', 'Recall Decision 不可用，保留原有召回排序', error);
            this.toast('warning', `Recall Decision 不可用，已使用原有排序：${redactText(String(error))}`);
          }
        }
      }
    }
    if (stale()) return null;
    const budget = this.state.settings.budget;
    const totalBudget = Math.max(0, Math.floor(budget.totalTokens));
    let encodingBudget = totalBudget;
    const encode = () => {
      const result = recall(graph, { nextOptions, decisionResult, decisionAllowSkipRecall: settings.retrieval.decisionAllowSkipRecall, chapters, queryText, recentTexts, queries, queryEmbeddings, nodeEmbeddings, activeEntityAnchors: local.activeEntityAnchors, plannerEntityIds, plannerLoopIds, rewrittenQueries, usedQueryRewrite: rewrittenQueries.length > 0, rerankScores, rerankThreshold, truncationPlan: plan, budget: { ...budget, totalTokens: encodingBudget } }, this.logger, prepared);
      if (result.wireText && this.state.settings.compatibility.fenceWireForGuards) {
        const wrapped = wrapWireForGuards(result.wireText);
        const overhead = estimateTokens(wrapped) - estimateTokens(result.wireText);
        result.wireText = wrapped;
        result.tokenUsage.headerUsed += overhead;
        result.tokenUsage.totalUsed += overhead;
      }
      return result;
    };
    let snapshot = encode();
    while (snapshot.wireText) {
      let hostTokens: number | undefined;
      try { hostTokens = await this.host.countTokens(snapshot.wireText); }
      catch (error) {
        if (stale()) return null;
        throw error;
      }
      const realTokens = Math.max(estimateTokens(snapshot.wireText), hostTokens ?? 0);
      if (stale()) return null;
      if (realTokens <= totalBudget) break;
      this.logger.log('warn', 'recall', '收缩 Wire 预算', { hostTokens, estimatedTokens: estimateTokens(snapshot.wireText), totalBudget, encodingBudget });
      encodingBudget = Math.max(0, Math.min(encodingBudget - 1, Math.floor(encodingBudget * totalBudget / realTokens * 0.9)));
      snapshot = encode();
    }
    snapshot.tokenUsage.totalBudget = totalBudget;
    if (!await awaitPendingRefreshIfNeeded(true)) return stale() || lane === 'generation' ? null : snapshot;
    if (contentStale()) return lane === 'generation' ? null : snapshot;
    let evictedRecalls: RecallSnapshot[] | undefined;
    try { evictedRecalls = await this.storage.saveRecall(snapshot, abort.signal, () => stale() || contentStale()); }
    catch (error) {
      if (stale()) return null;
      if (contentStale()) return lane === 'generation' ? null : snapshot;
      this.toast('warning', `召回快照保存失败，仍继续注入记忆：${redactText(String(error))}`);
    }
    if (!await awaitPendingRefreshIfNeeded(true)) {
      if (evictedRecalls !== undefined) await this.storage.rollbackRecall(snapshot.id, evictedRecalls).catch(() => {});
      return stale() || lane === 'generation' ? null : snapshot;
    }
    if (stale() || contentStale()) {
      if (evictedRecalls !== undefined) await this.storage.rollbackRecall(snapshot.id, evictedRecalls).catch(() => {});
      return stale() || lane === 'generation' ? null : snapshot;
    }
    const rollbackSavedRecall = async () => {
      if (evictedRecalls !== undefined) await this.storage.rollbackRecall(snapshot.id, evictedRecalls).catch(() => {});
      if (this.state.lastRecall?.id === snapshot.id) this.setState({ lastRecall: null });
    };
    this.setState({ lastRecall: snapshot });
    if (stale() || contentStale() || (this.refreshRevision !== this.publishedRefreshRevision && !await awaitPendingRefreshIfNeeded(true))) {
      await rollbackSavedRecall();
      return stale() || lane === 'generation' ? null : snapshot;
    }
    onSaved?.(rollbackSavedRecall);
    return snapshot;
  }
  async generateInterceptor(chatCopy: ChatMessage[], generationType?: string): Promise<void> {
    const identity = this.captureChatIdentity();
    await this.ready;
    if (!this.isChatIdentityCurrent(identity)) return;
    const chatId = this.host.chatId;
    if (chatId && this.loadedChatId !== null && this.loadedChatId !== chatId) this.clearLoadedChat();
    this.cancelAllRecalls();
    const lane = this.recallLanes.generation, revision = lane.revision;
    const settings = this.state.settings;
    this.host.setMemoryPrompt('', settings);
    if (!settings.enabled || this.disposed) return;
    if (chatCopy === this.host.chat && settings.truncation.mode !== 'disabled') throw new Error('宿主传入原始 chat；MemoGraph 拒绝修改原始记录');
    const initialChat = this.captureChatMessages(), abort = new AbortController();
    lane.abort = abort; lane.chat = initialChat;
    let resolve!: (snapshot: RecallSnapshot | null) => void;
    const promise = new Promise<RecallSnapshot | null>(success => { resolve = success; });
    const refreshPromise = this.refresh();
    const generation = { chatId, truncationMode: settings.truncation.mode, refreshPromise, promise, resolve };
    this.activeGeneration = generation;
    let snapshot: RecallSnapshot | null = null;
    let injected = false;
    let generationPlan = this.truncationPlan(generationType === 'regenerate' && this.regenerationRemoved ? undefined : generationType, chatCopy);
    try {
      try { await refreshPromise; }
      catch (error) {
        if (abort.signal.aborted || revision !== lane.revision || this.hasChatMessagesChanged(initialChat) || this.disposed || chatId !== this.host.chatId || settings !== this.state.settings) return;
        throw error;
      }
      if (abort.signal.aborted || revision !== lane.revision || this.hasChatMessagesChanged(initialChat) || this.disposed || !chatId || chatId !== this.host.chatId || this.loadedChatId !== chatId || settings !== this.state.settings || !this.state.truncationPlan) return;
      const cancelled = () => abort.signal.aborted || revision !== lane.revision || this.hasChatMessagesChanged(initialChat)
        || this.disposed || chatId !== this.host.chatId || settings !== this.state.settings;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (cancelled()) return;
        const plan = this.truncationPlan(generationType === 'regenerate' && this.regenerationRemoved ? undefined : generationType, chatCopy);
        generationPlan = plan;
        this.logger.log('info', 'truncator', '生成拦截计划', { generationType, sent: plan.sentFloorIds, truncated: plan.truncatedFloorIds, bridge: plan.bridgeFloorIds, far: plan.farTruncatedFloorIds });
        this.setState({ truncationPlan: plan });
        const graphRevision = this.graphRevision, contentVersion = this.graphContentVersion;
        let rollbackSavedRecall: (() => Promise<void>) | undefined;
        snapshot = await this.computeRecall('generation', undefined, plan, revision, abort, initialChat, rollback => { rollbackSavedRecall = rollback; });
        if (snapshot) {
          const { isCancelled, isContentStale } = await this.checkPublishedRecall(abort, cancelled, graphRevision, contentVersion, rollbackSavedRecall);
          if (isCancelled || isContentStale) {
            snapshot = null;
            if (isCancelled) return;
          }
        }
        if (cancelled()) return;
        if (this.graphRevision !== graphRevision || this.graphContentVersion !== contentVersion) snapshot = null;
        if (!snapshot) {
          if (attempt < 2) await this.refresh();
          continue;
        }
        if (settings.truncation.mode === 'interceptor') {
          const result = applyInterceptorTruncation(chatCopy, settings, this.host.chat, plan, this.host.toolCallingSupported);
          chatCopy.splice(0, chatCopy.length, ...result);
        }
        if (settings.truncation.mode === 'regex') {
          const floorIds = mapInterceptorFloors(chatCopy, this.host.chat, this.host.toolCallingSupported);
          for (let index = 0; index < chatCopy.length; index++) {
            const message = chatCopy[index], floorId = floorIds[index];
            if (!plan.truncatedFloorIds.includes(floorId)) continue;
            const extra = { ...message.extra };
            const hasAttachments = !!(extra.file || extra.files || extra.media || extra.tool_invocations || extra.display_text);
            for (const key of ['file', 'files', 'fileLength', 'media', 'tool_invocations', 'display_text']) delete extra[key];
            chatCopy[index] = { ...message, mes: '', extra };
            if (hasAttachments) this.logger.log('warn', 'truncator', '已清除截断楼层在 Regex 后拼入的附件文本与临时引用', { floorId });
          }
        }
        this.host.setMemoryPrompt(snapshot.wireText, settings);
        injected = true;
        return;
      }
    } finally {
      const restorePlan = generationPlan ?? this.state.truncationPlan;
      if (!injected && settings.truncation.mode === 'regex' && this.activeGeneration === generation && !this.disposed
        && chatId === this.host.chatId && !this.hasChatMessagesChanged(initialChat) && restorePlan) {
        const floorIds = mapInterceptorFloors(chatCopy, this.host.chat, this.host.toolCallingSupported);
        for (let index = 0; index < chatCopy.length; index++) {
          const floorId = floorIds[index], original = this.host.chat[floorId];
          if (!restorePlan.truncatedFloorIds.includes(floorId) || !original?.mes) continue;
          const message = chatCopy[index];
          const hasBody = message.mes === original.mes || message.mes.startsWith(`${original.mes}\n`) || message.mes.startsWith(`${original.mes}\r\n`);
          const extra = { ...chatCopy[index].extra };
          delete extra.display_text;
          chatCopy[index] = { ...message, mes: hasBody ? message.mes : message.mes === '' ? original.mes : `${original.mes}\n${message.mes}`, extra };
        }
      }
      if (lane.abort === abort) { lane.abort = undefined; lane.chat = undefined; }
      generation.resolve(snapshot ?? null);
      if (this.activeGeneration === generation) this.activeGeneration = undefined;
    }
  }
  async applyManualOverride(action: ManualOverrideAction): Promise<void> {
    await this.ready;
    const graph = this.state.projectedGraph;
    const chatId = this.host.chatId;
    if (!graph || !chatId || this.loadedChatId === null || this.loadedChatId !== chatId || graph.chatId !== this.loadedChatId) throw new Error('聊天尚未加载完成或已切换，拒绝写入人工修正');
    switch (action.type) {
      case 'set_floor_time_mark':
      case 'clear_floor_time_override': {
        const currentMessage = this.host.chat[action.floorId];
        const projectedSwipe = graph.activeFloorSwipes.find(path => path.floorId === action.floorId)?.swipeId;
        if (!Number.isInteger(action.floorId) || action.floorId < 0 || !Number.isInteger(action.swipeId) || action.swipeId < 0
          || !currentMessage || this.trackedChatMessages[action.floorId] !== currentMessage
          || projectedSwipe !== action.swipeId || (currentMessage.swipe_id ?? 0) !== action.swipeId) {
          throw new Error('当前楼层或 Swipe 已切换，请刷新后再修改时间标桩');
        }
        break;
      }
      case 'merge_entities': {
        if (this.host.chat.length !== graph.activeFloorSwipes.length || graph.activeFloorSwipes.some(path => (this.host.chat[path.floorId]?.swipe_id ?? 0) !== path.swipeId)) {
          throw new Error('当前聊天楼层或 Swipe 已切换，请刷新后再合并实体');
        }
        const source = graph.entities.get(action.sourceEntityId), targetEntity = graph.entities.get(action.targetEntityId);
        if (action.sourceEntityId === action.targetEntityId || !source || !targetEntity) throw new Error('请选择两个不同且存在的实体');
        break;
      }
      case 'toggle_lock_entity': if (!graph.entities.has(action.entityId)) throw new Error('节点不存在'); break;
      case 'toggle_lock_event': if (!graph.events.has(action.eventId)) throw new Error('节点不存在'); break;
      case 'toggle_lock_edge': if (!graph.edges.has(action.edgeId)) throw new Error('节点不存在'); break;
    }
    this.cancelAllRecalls();
    this.host.setMemoryPrompt('', this.state.settings);
    const overrides = await this.storage.updateOverrides(chatId, overrides => {
      const snapshots = overrides.lockedSnapshots ??= { entities: {}, events: {}, edges: {} };
      const toggle = <T extends EntityNode | EventNode | GraphEdge>(kind: 'entities' | 'events' | 'edges', node: T | undefined, saved: Record<string, T>, patches: Record<string, Partial<T>>) => {
        if (!node) throw new Error('节点不存在');
        if (saved[node.id] || patches[node.id]?.locked) {
          delete saved[node.id];
          const patch = patches[node.id];
          if (patch && 'locked' in patch) {
            // Old v1 locks stored complete nodes in patches; those fields belong to the lock.
            const full = kind === 'entities' ? 'firstFloor' in patch && 'lastFloor' in patch && 'summary' in patch
              : kind === 'events' ? 'floorId' in patch && 'swipeId' in patch && 'atom' in patch
                : 'sourceFloor' in patch && 'sourceSwipeId' in patch && 'label' in patch;
            if (patch.locked && full) delete patches[node.id];
            else { delete patch.locked; if (Object.keys(patch).every(key => key === 'id')) delete patches[node.id]; }
          }
        } else saved[node.id] = captureLockedSnapshot(kind, node, graph.activeFloorSwipes, this.deltas, overrides.mergedEntities);
      };
      switch (action.type) {
        case 'set_floor_time_mark':
        case 'clear_floor_time_override': {
          const key = `${action.floorId}:${action.swipeId}`;
          overrides.floorTimeMarks ??= {};
          if (action.type === 'clear_floor_time_override') delete overrides.floorTimeMarks[key];
          else overrides.floorTimeMarks[key] = normalizeFloorTimeMark(action.mark) ?? null;
          break;
        }
        case 'patch_entity': {
          const merged = { ...overrides.entityPatches[action.entityId], ...action.patch, id: action.entityId };
          const base = graph.entities.get(action.entityId);
          const embeddingTextChanged = ('name' in action.patch && base?.name !== merged.name)
            || ('aliases' in action.patch && JSON.stringify(base?.aliases) !== JSON.stringify(merged.aliases))
            || ('summary' in action.patch && base?.summary !== merged.summary);
          if (embeddingTextChanged && !Object.prototype.hasOwnProperty.call(action.patch, 'embedding')) delete merged.embedding;
          overrides.entityPatches[action.entityId] = merged;
          break;
        }
        case 'patch_event': {
          const prevPatch = overrides.eventPatches[action.eventId];
          const merged = { ...prevPatch, ...action.patch, id: action.eventId };
          const base = graph.events.get(action.eventId);
          const prevAtom = prevPatch && 'atom' in prevPatch ? prevPatch.atom : base?.atom;
          const prevCausal = prevPatch && 'causalNotes' in prevPatch ? prevPatch.causalNotes : base?.causalNotes;
          const embeddingTextChanged = (
            ('atom' in action.patch && prevAtom !== merged.atom)
            || ('causalNotes' in action.patch && (prevCausal ?? '') !== (merged.causalNotes ?? ''))
          );
          if (embeddingTextChanged && !Object.prototype.hasOwnProperty.call(action.patch, 'embedding')) delete merged.embedding;
          overrides.eventPatches[action.eventId] = merged;
          break;
        }
        case 'patch_edge': overrides.edgePatches[action.edgeId] = { ...overrides.edgePatches[action.edgeId], ...action.patch, id: action.edgeId }; break;
        case 'delete_entity': overrides.deletedEntityIds = [...new Set([...overrides.deletedEntityIds, action.entityId])]; break;
        case 'delete_event': {
          overrides.deletedEventIds = [...new Set([...overrides.deletedEventIds, action.eventId])];
          const activePaths = new Map(graph.activeFloorSwipes.map(path => [path.floorId, path.swipeId]));
          const resolved = resolveSourceEvent(action.eventId, this.deltas, overrides, activePaths);
          const event = resolved?.event ?? graph.events.get(action.eventId);
          if (event) {
            overrides.deletedEventPaths = [...new Set([...(overrides.deletedEventPaths ?? []), `${event.floorId}:${event.swipeId}`])];
            const message = this.host.chat[event.floorId];
            const proseHash = resolved?.proseHash || (message && (message.swipe_id ?? 0) === event.swipeId ? this.cachedProse(message).proseHash : undefined);
            overrides.deletedEventRedactions ??= [];
            if (!overrides.deletedEventRedactions.some(redaction =>
              redaction.eventId === event.id && redaction.floorId === event.floorId && redaction.swipeId === event.swipeId)) {
              overrides.deletedEventRedactions.push(buildEventRedaction(event, proseHash));
            }
          }
          break;
        }
        case 'delete_edge': overrides.deletedEdgeIds = [...new Set([...overrides.deletedEdgeIds, action.edgeId])]; break;
        case 'merge_entities': {
          let target = action.targetEntityId;
          const seen = new Set([action.sourceEntityId]);
          while (overrides.mergedEntities[target]) { if (seen.has(target)) throw new Error('实体合并形成循环'); seen.add(target); target = overrides.mergedEntities[target]; }
          if (seen.has(target)) throw new Error('实体合并形成循环');
          overrides.mergedEntities[action.sourceEntityId] = target; break;
        }
        case 'toggle_lock_entity': toggle('entities', graph.entities.get(action.entityId), snapshots.entities, overrides.entityPatches); break;
        case 'toggle_lock_event': toggle('events', graph.events.get(action.eventId), snapshots.events, overrides.eventPatches); break;
        case 'toggle_lock_edge': toggle('edges', graph.edges.get(action.edgeId), snapshots.edges, overrides.edgePatches); break;
      }
    });
    if (this.host.chatId === chatId) { this.overrides = overrides; this.historicalGraphCache.clear(); this.graphRevision++; }
    await this.refresh();
  }
  async getDuplicateEntitySuggestions(): Promise<DuplicateEntitySuggestion[]> {
    await this.ready;
    const chatId = this.host.chatId, graph = this.state.projectedGraph;
    if (!chatId) throw new Error(this.host.accountError ?? '尚未选择聊天');
    if (!graph || graph.chatId !== chatId || this.loadedChatId !== chatId) throw new Error('当前聊天投影尚未加载完成');
    const entityEmbeddings = new Map<string, ArrayLike<number>>();
    for (const entity of graph.entities.values()) if (entity.embedding && !graph.invalidatedEmbeddingIds?.has(entity.id)) entityEmbeddings.set(entity.id, entity.embedding);
    try {
      const stored = await this.storage.getEmbeddingsForChat(chatId);
      for (const [id, key] of graph.embeddingKeys ?? []) {
        if (!graph.entities.has(id) || entityEmbeddings.has(id) || graph.invalidatedEmbeddingIds?.has(id)) continue;
        const record = stored.get(key);
        if (record?.vector.length && record.extractedAt === graph.embeddingVersions?.get(id)) entityEmbeddings.set(id, record.vector);
      }
    } catch { /* Suggestions remain available without stored vectors. */ }
    if (this.host.chatId !== chatId || this.state.projectedGraph !== graph) throw new Error('聊天或投影已改变，请重新获取实体建议');
    return findDuplicateEntitySuggestions(graph, entityEmbeddings);
  }
  jumpToFloor(floorId: number): void {
    this.closeWorkbench();
    const execute = this.host.getContext()?.executeSlashCommandsWithOptions;
    if (execute && this.host.hasCommand('chat-jump')) { void execute(`/chat-jump ${Math.max(0, Math.floor(floorId))}`).catch(error => this.reportError(error)); return; }
    if (typeof document === 'undefined') return;
    document.querySelector(`[mesid="${Math.max(0, Math.floor(floorId))}"]`)?.scrollIntoView({ behavior: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
  }
  async exportChatMemoryJson(options?: { includeEmbeddings?: boolean }): Promise<string> { await this.ready; await this.host.ensureAccountResolved(); if (!this.host.chatId) throw new Error(this.host.accountError ?? '尚未选择聊天'); return options === undefined ? this.storage.exportJson(this.host.chatId) : this.storage.exportJson(this.host.chatId, options); }
  async exportSeasonHandover(format: 'markdown' | 'world_info'): Promise<string> {
    const identity = this.captureChatIdentity(), initialAccountId = this.host.accountId;
    const checkIdentity = () => {
      if ((initialAccountId !== null && initialAccountId !== this.host.accountId) || !this.isChatIdentityCurrent(identity)) throw new Error('聊天或账号已切换，导出已取消');
    };
    await this.ready;
    checkIdentity();
    await this.host.ensureAccountResolved();
    checkIdentity();
    const resolvedChatId = this.host.chatId, resolvedAccountId = this.host.accountId;
    if (!resolvedChatId) throw new Error(this.host.accountError ?? '尚未选择聊天');
    await this.refresh();
    const graph = this.state.projectedGraph;
    if ((initialAccountId !== null && initialAccountId !== this.host.accountId) || this.host.accountId !== resolvedAccountId || !this.isChatIdentityCurrent(identity) || this.host.chatId !== resolvedChatId || !graph || graph.chatId !== resolvedChatId || this.loadedChatId !== resolvedChatId) throw new Error('聊天尚未加载完成或已切换，拒绝导出继承包');
    const options = { characterName: this.state.characterName };
    if (format === 'markdown') return buildSeasonHandoverMarkdown(graph, this.state.chapters, options);
    if (format === 'world_info') return buildSeasonWorldInfoJson(graph, this.state.chapters, options);
    throw new Error('不支持的继承包格式');
  }
  private handleChatMigrated(chatId: string, stats: LegacyMigrationStats): void {
    this.logger.log('info', 'storage', '已将旧浏览器缓存记忆自动迁移至本地文件', { chatId, ...stats });
    if (!this.disposed && chatId === this.host.chatId) {
      const detail = stats.deltas > 0 ? `（${stats.deltas} 楼）` : '';
      this.toast('info', `已自动将本聊天记忆迁移至 SillyTavern 本地文件${detail}`);
    }
  }
  async importChatMemoryJson(jsonText: string): Promise<void> {
    await this.ready; await this.host.ensureAccountResolved();
    if (!this.host.chatId) throw new Error(this.host.accountError ?? '尚未选择聊天');
    this.cancelChapterCompaction(); this.cancelActiveJobs(); this.cancelAllRecalls(); this.historicalGraphCache.clear();
    await this.storage.importJson(jsonText, this.host.chatId);
    this.host.setMemoryPrompt('', this.state.settings); this.setState({ lastRecall: null });
    await this.refresh(); this.toast('success', '聊天记忆已导入');
  }
  async clearLegacyBrowserStorage(): Promise<{ cleared: boolean; migratedChats: number; removedLegacyChats: number; databaseDeleted: boolean }> {
    await this.ready;
    await this.host.ensureAccountResolved();
    if (this.host.accountError) throw new Error(this.host.accountError);
    const accountPrefix = this.host.accountId ? `${this.host.accountId}::` : undefined;
    const result = await this.storage.clearLegacyIndexedDb({ accountPrefix, clearChunkCache: true });
    this.logger.log('info', 'storage', result.cleared ? '已完成旧浏览器 IndexedDB 迁移与清理' : '未检测到可清理的旧浏览器 IndexedDB 数据', result);
    if (!this.disposed) {
      if (result.cleared) {
        const migratedText = result.migratedChats > 0 ? `（先迁移了 ${result.migratedChats} 个未打开聊天）` : '';
        this.toast('success', `已清理旧浏览器缓存${migratedText}`);
      } else {
        this.toast('info', '当前账号没有可清理的旧浏览器缓存');
      }
    }
    return result;
  }
  dispose(): void {
    this.pendingAutoChapterCheck = false;
    this.disposed = true; this.refreshRevision++; this.cancelAllRecalls(); this.historicalGraphCache.clear();
    this.clearMemoryPrompt();
    disableManagedTruncationRegex(this.host);
    this.cancelChapterCompaction(); this.cancelActiveJobs(); this.observer.stop();
    this.llm.dispose(); this.embeddings.dispose(); this.rerank.dispose();
    void this.storage.close().catch(() => {});
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.listeners.clear();
  }
}
export const createMemoGraphController = (host?: HostBridge, storage?: GraphStorage): MemoGraphRuntimeController => new MemoGraphRuntimeController(host, storage);

function hashJsonExtraction(delta: FloorDelta): string {
  const withoutEmbeddings = <T extends { embedding?: number[] }>(nodes: T[]) => nodes.map(({ embedding: _embedding, ...node }) => node);
  return hashJson([withoutEmbeddings(delta.upsertEntities), withoutEmbeddings(delta.upsertEvents), delta.upsertEdges, delta.invalidateEdgeIds, delta.resolveLoopIds, delta.nextTurnHooks]);
}

function normalizeCompaction(value?: Partial<MemoGraphSettings['compaction']>): MemoGraphSettings['compaction'] {
  const settings = { ...createDefaultSettings().compaction, ...value };
  if (typeof settings.autoChapterEnabled !== 'boolean' || !Number.isInteger(settings.autoChapterInterval) || settings.autoChapterInterval < 5 || settings.autoChapterInterval > 500) throw new Error('自动章节间隔必须是 5..500 的整数');
  if (!Number.isInteger(settings.spanVectorKeepRecentFloors) || settings.spanVectorKeepRecentFloors < 0) throw new Error('切片向量保留楼层必须为非负整数');
  return settings;
}

function normalizeRetrieval(value?: Partial<MemoGraphSettings['retrieval']>): MemoGraphSettings['retrieval'] {
  const settings = { ...createDefaultSettings().retrieval, ...value };
  return { queryRewriteEnabled: settings.queryRewriteEnabled === true, queryRewritePresetId: typeof settings.queryRewritePresetId === 'string' && settings.queryRewritePresetId ? settings.queryRewritePresetId : null, decisionEnabled: settings.decisionEnabled === true,
    decisionPresetId: typeof settings.decisionPresetId === 'string' && settings.decisionPresetId ? settings.decisionPresetId : null,
    decisionMaxCandidates: Number.isFinite(settings.decisionMaxCandidates) ? Math.max(10, Math.min(48, Math.floor(settings.decisionMaxCandidates))) : 30,
    decisionAllowSkipRecall: settings.decisionAllowSkipRecall === true };
}

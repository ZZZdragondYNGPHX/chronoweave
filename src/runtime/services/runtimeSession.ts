import type { L2ConsolidationSummary } from '../../core/l2Consolidator';
import { hasActiveLegacyTruncationRegex } from '../../st/truncator';
import type { FloorDelta, ManualGraphOverrides, ProjectedGraph } from '../../types/graph';
import { createEmptyManualOverrides } from '../../types/graph';
import type { CleanResult, MemoGraphSettings, TagCleanRule } from '../../types/settings';
import { isCovenantStageEnabledForChat, MANAGED_TRUNCATION_REGEX_ID } from '../../types/settings';
import { type CognitiveStageSnapshot } from '../../types/covenant';
import type { ExtractionJobInfo, MemoGraphController, MemoGraphRuntimeState, MemoToast, RollRecallChoice } from '../../types/runtime';
import { type SimulationExportSlice, type SimulationInjectionSnapshot, type SimulationSource } from '../../types/simulation';
import { SimulationRunner } from '../../core/simulationRunner';
import type { RecallPerspective, RecallSnapshot, TruncationPlan } from '../../types/recall';
import { GraphStorage } from '../../core/storage';
import { IndexedDbChunkCache, MemoryFileTransport, StFileTransport } from '../../core/localFileStore';
import { effectiveFloorDeltaStatus, getProjectionSource, hasHiddenPair, isFloorDeltaValid, projectGraph } from '../../core/ledger';
import { projectGraphAsOfFloor } from '../../core/temporal';
import { cleanTags } from '../../core/tagCleaner';
import { type TagCleanBridgePlugin } from '../../core/tagCleanSync';
import { hashJson, hashPairedUser, hashText } from '../../core/hash';
import { matchesProseHashes } from '../../core/proseValidity';
import { Extractor } from '../../core/extractor';
import { EmbeddingClient, LlmClient, RerankClient } from '../../core/llmClient';
import { estimateTokens } from '../../core/wireEncoder';
import { DevLogger, redact, redactText } from '../../core/devLogger';
import { HostBridge, type ChatMessage } from '../../st/hostBridge';
import { computeTruncationPlan, coreChatLength } from '../../st/truncator';
import { SentinelService } from './sentinelService';
import { type SettingsService, loadSettings, registerPresetSecrets } from './settingsService';
import { type SnapshotService } from './snapshotService';
import { type ExtractionService } from './extractionService';
import { type ConsolidationService } from './consolidationService';
import { type RevisionService } from './revisionService';
import { type TurnAssembler, type PreparedTurn } from './turnAssembler';
import { type RetrievalService } from './retrievalService';
import { type GenerationInterceptor } from './generationInterceptor';

export interface ExtractionBatch {
  chatId: string | null;
  start: number;
  end: number;
  skipSimulation: boolean;
  cancelled: () => boolean;
  aborted?: boolean;
  stop?: { floorId: number; notified: Set<number> };
}
export interface Job {
  id: string; chatId: string; floorId: number; swipeId: number; message: ChatMessage; force: boolean;
  isPreviousTargetCurrent?: () => boolean;
  independent: boolean; batches: Set<ExtractionBatch>; readonly skipSimulation: boolean;
  stop?: ExtractionBatch['stop'];
  info: ExtractionJobInfo; promise: Promise<void>; resolve: () => void; reject: (reason: unknown) => void;
}
interface ChatIdentity { chatId: string | null; rawChatId: string | null; characterKey: string | null; firstMessage: ChatMessage | null }
export type RecallLane = 'generation' | 'preview';
export interface RecallLaneState {
  revision: number;
  abort?: AbortController;
  chat?: ReturnType<RuntimeSession['captureChatMessages']>;
}
type TurnSnapshot = RecallSnapshot | CognitiveStageSnapshot;

export function branchSignatureFor(graph: ProjectedGraph, hiddenFloorIds: ReadonlySet<number>) {
  // Recall and stage snapshots also depend on the live text used to prepare the turn.
  const options = getProjectionSource(graph)?.options;
  return hashJson(graph.activeFloorSwipes.map(({ floorId, swipeId }) =>
    [floorId, swipeId, graph.floorProseHashes?.get(floorId), options?.currentProseHashes?.get(floorId),
      options?.currentPairedUserProseHashes?.get(floorId), !!options?.userFloorIds?.has(floorId), hiddenFloorIds.has(floorId)]));
}

export function truncationSignatureFor(plan: TruncationPlan) {
  return hashJson([plan.sentFloorIds, plan.truncatedFloorIds, plan.hiddenFloorIds]);
}

export function matchesExpectedBranch(
  current: ReadonlyArray<SimulationSource>,
  expected?: ReadonlyArray<SimulationSource>,
): boolean {
  if (!expected) return true;
  return current.length === expected.length
    && current.every((item, index) => item.floorId === expected[index].floorId && item.swipeId === expected[index].swipeId
      && (expected[index].proseHash === undefined || item.proseHash === expected[index].proseHash));
}

export type RuntimeActions = Pick<MemoGraphController, 'closeWorkbench'>
  & Pick<RuntimeSession,
    'askRollRecallChoice' | 'branchPath' | 'branchSnapshot' | 'cancelAllRecalls' | 'cancelRecallLane'
    | 'clearMemoryPrompt' | 'computeDeltaOverrideContentKey' | 'getOrBuildHistoricalGraph' | 'previewTagCleaning'
    | 'reportError'>
  & Pick<SettingsService, 'syncTruncationRegex' | 'updateSettings'>
  & Pick<SnapshotService, 'clearLoadedChat' | 'graphForPath' | 'recallChapters' | 'refresh'>
  & Pick<ExtractionService, 'cancelActiveJobs' | 'clearSwipeDeletes' | 'extractFloor' | 'retrySwipeDeletes'>
  & Pick<ConsolidationService,
    'cancelChapterCompaction' | 'cancelSimulationJob' | 'encodeWorld' | 'hasSimulationSourceChanged'
    | 'projectWorld' | 'scheduleAutomaticSimulation' | 'scheduleCompactionMaintenance' | 'scheduleL2Consolidation' | 'simulationInjectionSnapshot'
    | 'simulationView'>
  & Pick<RevisionService, 'cancelOverrideWrites' | 'invalidateOverrideQueues'>
  & Pick<TurnAssembler, 'computeRollContextKey' | 'prepareTurn'>
  & Pick<RetrievalService, 'checkPublishedRecall' | 'computeRecall' | 'fitsRollBudget' | 'reusableRollRecall'>
  & Pick<GenerationInterceptor, 'previewCognitiveStage' | 'stageSnapshot'>;

export class RuntimeSession {
  readonly sentinel: SentinelService;
  ready!: Promise<void>;
  state: MemoGraphRuntimeState;
  readonly listeners = new Set<(state: MemoGraphRuntimeState) => void>();
  deltas: FloorDelta[] = [];
  trackedChatMessages: ChatMessage[] = [];
  refreshedSwipes: string[][] = [];
  branchSignature = '';
  // Only snapshots produced by a live turn have verifiable provenance. Storage restores have none.
  readonly snapshotOrigins = new WeakMap<TurnSnapshot, {
    branchSignature: string; planSignature: string; perspective: RecallPerspective;
    fromFloor?: number; asOfFloor?: number; effectiveMaxFloor: number;
  }>();
  readonly proseCache = new WeakMap<ChatMessage, { rawMes: string; rulesKey: string; cleanedProse: string; proseHash: string }>();
  // 事实修订只禁用旧 Delta 的轻微编辑容忍，撤回到原文仍可精确匹配。
  readonly invalidatedMinorEditDeltas = new Set<string>();
  readonly historicalGraphCache = new Map<string, { graph: ProjectedGraph; authorityGraph: ProjectedGraph }>();
  private static readonly MAX_HISTORICAL_GRAPH_CACHE = 4;
  graphRevision = 0;
  graphContentVersion = 0;
  lastGraphContentKey = '';
  chapterEmbeddingHashes = new Map<string, string>();
  readonly residentVectors = new WeakMap<ProjectedGraph, { embeddingFingerprint: string | null; vectors: ReadonlyMap<string, ArrayLike<number>> }>();
  loadedChatId: string | null = null;
  readonly settleTimers = new Set<{ chatId: string; floorId: number; cancel: () => void }>();
  sentinelEpoch = 0;
  generationSession?: {
    chatId: string;
    type: string;
    expectedRemovePrefix?: ChatMessage[];
    regenerationRemoved: boolean;
  };
  lockedGenerationTruncation?: { chatId: string; generationType?: string; effectiveKeep: number; preserveOpening: boolean; coreLength: number };
  unresolvedGroupDraft = false;
  disposed = false;
  unloading = false;
  overrides: ManualGraphOverrides = createEmptyManualOverrides();
  readonly jobs = new Map<string, Job>();
  readonly autoRetryFailures = new Map<string, { proseHash: string; pairedUserProseHash?: string; presetId: string | null; count: number }>();
  queue: Job[] = [];
  running = false;
  readonly preparingBatches = new Set<ExtractionBatch>();
  batchCancelGeneration = 0;
  currentAbort?: AbortController;
  currentJob?: Job;
  simulationAbort?: AbortController;
  simulationOrigin?: 'auto' | 'manual';
  simulationRevision = 0;
  overrideAbort = new AbortController();
  covenantResetEpoch = 0;
  simResetEpoch = 0;
  deletionWrites?: Promise<void>;
  overrideEpoch = 0;
  overrideWrites: Promise<void> = Promise.resolve();
  simulationWrites: Promise<void> = Promise.resolve();
  covenantWrites: Promise<void> = Promise.resolve();
  stagePreviewRevision = 0;
  simulationPreviewRevision = 0;
  readonly pendingSwipeDeletes = new Map<string, Set<{ first: number }>>();
  readonly failedSwipeDeletes = new Map<string, number>();
  simulationLedger: SimulationExportSlice | null = null;
  simRevision = 0;
  projectionVersion = 0;
  simulationInjectionRevision = 0;
  readonly logger: DevLogger;
  readonly recallLanes: Record<RecallLane, RecallLaneState> = { generation: { revision: 0 }, preview: { revision: 0 } };
  lastGenerationRecall: RecallSnapshot | null = null;
  pendingRollDecision?: { id: string; resolve: (choice: RollRecallChoice | null) => void };
  activeGeneration?: { chatId: string | null; truncationMode: MemoGraphSettings['truncation']['mode']; refreshPromise: Promise<void>; promise: Promise<RecallSnapshot | null>; resolve: (snapshot: RecallSnapshot | null) => void };
  chapterAbort?: AbortController;
  autoChapterPending?: object;
  pendingAutoChapterCheck = false;
  chapterRevision = 0;
  l2Summary?: L2ConsolidationSummary;
  cancelL2?: () => void;
  refreshRevision = 0;
  publishedRefreshRevision = 0;
  latestRefresh?: Promise<void>;
  refreshFailure?: { revision: number; error: unknown };
  readonly unsubscribe: Array<() => void> = [];
  readonly storage: GraphStorage;
  readonly llm: LlmClient;
  readonly embeddings: EmbeddingClient;
  readonly extractor: Extractor;
  readonly rerank: RerankClient;
  readonly simulationRunner: SimulationRunner;
  warnedLegacyRegex = false;
  tagCleanBridgePlugin?: TagCleanBridgePlugin;
  constructor(
    private readonly actions: Pick<RuntimeActions,
      'branchSnapshot' | 'cancelRecallLane' | 'computeDeltaOverrideContentKey' | 'previewTagCleaning'
      | 'refresh' | 'reportError'>,
    readonly host: HostBridge, storage?: GraphStorage, dependencies: { llm?: LlmClient; embeddings?: EmbeddingClient; extractor?: Extractor; rerank?: RerankClient } = {}) {
    this.sentinel = new SentinelService(this, actions.refresh);
    const settings = loadSettings(host);
    this.state = { initialized: false, legacyRegexConflict: hasActiveLegacyTruncationRegex(host), workbenchOpen: false, activeTab: 'atlas', activeDomain: 'memory', memoryTab: 'atlas', simulationTab: 'sandbox', generalTab: 'models',
      tier1aAlerts: [], pendingRerollIntent: null, lastSentinelAudit: null,
      projectedCovenants: null, lastStageBriefing: null, continuityAlerts: [], draftedSpeakerName: null,
      projectedSimulation: null, lastSimulationInjection: null, lastTensionPreview: null, simulationJob: null, chatId: null, characterKey: null, characterName: '', settings, projectedGraph: null, chapters: [], compactingChapter: false, chronicle: [], truncationPlan: null, lastRecall: null, pendingRollRecallPrompt: null, activeJobs: [], mvuDetected: false, toasts: [], devLogs: [] };
    this.logger = new DevLogger(settings.developer);
    this.storage = storage ?? (host.hasStHost
      ? new GraphStorage({
          transport: new StFileTransport(host),
          chunkCache: typeof globalThis.indexedDB !== 'undefined' ? new IndexedDbChunkCache() : null,
        })
      : new GraphStorage({ transport: new MemoryFileTransport() }));
    registerPresetSecrets(settings);
    this.unsubscribe.push(this.logger.subscribe(devLogs => this.setState({ devLogs })));
    const fetchCompatibility = { bypassHostFetchHooks: () => this.state.settings.compatibility.bypassHostFetchHooks };
    this.llm = dependencies.llm ?? new LlmClient(host, undefined, this.logger, { ...fetchCompatibility, getGuardConfig: () => this.state.settings.llmGuard });
    this.embeddings = dependencies.embeddings ?? new EmbeddingClient(undefined, this.logger, fetchCompatibility);
    this.rerank = dependencies.rerank ?? new RerankClient(undefined, this.logger, fetchCompatibility);
    this.simulationRunner = new SimulationRunner(this.llm, this.logger);
    this.extractor = dependencies.extractor ?? new Extractor(this.llm, this.embeddings, this.logger);
  }
  clearMemoryPrompt(): void {
    this.clearSimulationPrompt();
    this.clearStagePrompt();
    this.host.setMemoryPrompt('', this.state.settings);
  }
  strictDraftUnavailable(): boolean {
    const { covenant } = this.state.settings;
    return this.unresolvedGroupDraft && (covenant.epistemicGuardMode === 'strict_speaker' || covenant.epistemicGuardMode === 'scene_partitioned') && isCovenantStageEnabledForChat(covenant, this.host.chatId);
  }
  clearStagePrompt(): void {
    this.stagePreviewRevision++;
    this.host.setStagePrompt('', this.state.settings);
    if (this.state.lastStageBriefing) this.setState({ lastStageBriefing: null });
  }
  clearSimulationPrompt(): void {
    this.simulationInjectionRevision++;
    this.simulationPreviewRevision++;
    this.host.setSimulationPrompt('', this.state.settings);
    this.setState({ lastSimulationInjection: null });
  }
  get regexActive() { return this.host.isManagedRegexActive(MANAGED_TRUNCATION_REGEX_ID); }
  get generationType() {
    const gs = this.generationSession;
    return gs?.chatId === this.host.chatId ? gs?.type : undefined;
  }
  get regenerationRemoved() {
    return this.generationType === 'regenerate' && !!this.generationSession?.regenerationRemoved;
  }
  startGenerationSession(type: string): void {
    this.clearGenerationSession();
    const { chatId } = this.host;
    if (!chatId) return;
    this.generationSession = { chatId, type, regenerationRemoved: false };
    if (type !== 'regenerate') return;
    const { chat } = this.host;
    const last = chat.length - 1, tail = chat[last];
    if (!tail || tail.is_user || tail.is_system) return;
    this.generationSession.expectedRemovePrefix = chat.slice(0, last);
  }
  clearGenerationSession(): void {
    this.generationSession = undefined;
    this.lockedGenerationTruncation = undefined;
  }
  effectiveGenerationType(chatId = this.host.chatId) {
    const gs = this.generationSession;
    return gs && gs.chatId === chatId && !gs.regenerationRemoved ? gs.type : undefined;
  }
  matchingGenerationLock(chat: ReadonlyArray<ChatMessage>, generationType?: string) {
    const lock = this.lockedGenerationTruncation;
    return this.state.settings.truncation.mode === 'regex' && lock && lock.chatId === this.host.chatId
      && lock.generationType === generationType && lock.coreLength === coreChatLength(chat, this.host.toolCallingSupported)
      ? lock : undefined;
  }
  extractedFloorIds(chat = this.host.chat): Set<number> {
    const chatId = this.host.chatId, context = this.covenantContext(chat);
    const latest = new Map<number, FloorDelta>();
    for (const delta of this.deltas) {
      const { floorId, swipeId } = delta;
      if (delta.chatId !== chatId || !chat[floorId] || (chat[floorId].swipe_id ?? 0) !== swipeId) continue;
      if ((latest.get(floorId)?.extractedAt ?? -Infinity) <= delta.extractedAt) latest.set(floorId, delta);
    }
    const ids = new Set<number>();
    const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    for (const [id, delta] of latest) {
      if (isFloorDeltaValid(delta) && this.matchesSwipeProse(chat[id], delta, this.cachedProse(chat[id], rules, rulesKey).proseHash, context)) ids.add(id);
    }
    return ids;
  }
  baseTruncationOptions(chat: ChatMessage[], extractedFloorIds?: ReadonlySet<number>) {
    return {
      toolsSupported: this.host.toolCallingSupported,
      extractedFloorIds: extractedFloorIds ?? this.extractedFloorIds(chat),
      preserveUnextractedTail: this.state.settings.trigger.mode === 'auto_previous',
    };
  }
  truncationOptions(chat: ChatMessage[], options: {
    generationType?: string; extractedFloorIds?: ReadonlySet<number>; hasChatCopy?: boolean;
  } = {}) {
    const generationType = options.generationType ?? this.effectiveGenerationType();
    const gs = this.generationSession;
    const excludeTrailingRegenerate = !options.hasChatCopy && generationType === 'regenerate'
      && !!gs && gs.chatId === this.host.chatId && !gs.regenerationRemoved && !!gs.expectedRemovePrefix
      && chat.length === gs.expectedRemovePrefix.length + 1 && gs.expectedRemovePrefix.every((msg, idx) => chat[idx] === msg);
    const lock = this.matchingGenerationLock(chat, generationType);
    return lock ? {
      generationType, toolsSupported: this.host.toolCallingSupported,
      lockedKeepCount: lock.effectiveKeep, lockedPreserveOpening: lock.preserveOpening,
      ...(excludeTrailingRegenerate ? { excludeTrailingRegenerate: true } : {}),
    } : {
      generationType, ...this.baseTruncationOptions(chat, options.extractedFloorIds),
      ...(excludeTrailingRegenerate ? { excludeTrailingRegenerate: true } : {}),
    };
  }
  truncationPlan(generationType?: string, chatCopy?: ReadonlyArray<ChatMessage>, extractedFloorIds?: ReadonlySet<number>): TruncationPlan {
    const chat = this.host.chat;
    return computeTruncationPlan(chat, this.state.settings, {
      ...this.truncationOptions(chat, { generationType, extractedFloorIds, hasChatCopy: !!chatCopy }), chatCopy, regexActive: this.regexActive,
    });
  }
  getState(): MemoGraphRuntimeState { return this.state; }
  rememberSnapshot(snapshot: TurnSnapshot, turn: PreparedTurn) {
    const { perspective, asOfFloor, effectiveMaxFloor } = turn.turnContext;
    this.snapshotOrigins.set(snapshot, { branchSignature: turn.branchSignature, planSignature: turn.planSignature,
      fromFloor: turn.initialIntent.timeConstraint?.fromFloor, asOfFloor, effectiveMaxFloor,
      perspective: { mode: perspective.mode, entityIds: perspective.entityIds?.slice() } });
  }
  currentSnapshot<T extends TurnSnapshot>(snapshot: T | null | undefined, turn?: PreparedTurn): T | null {
    if (!snapshot || snapshot.chatId !== this.state.chatId) return null;
    const origin = this.snapshotOrigins.get(snapshot);
    if (!origin || origin.branchSignature !== this.branchSignature) return null;
    const planSignature = turn?.planSignature ?? (this.state.truncationPlan && truncationSignatureFor(this.state.truncationPlan));
    if (origin.planSignature !== planSignature) return null;
    if (turn) {
      const { perspective, effectiveMaxFloor, asOfFloor } = turn.turnContext;
      if (origin.branchSignature !== turn.branchSignature || origin.fromFloor !== turn.initialIntent.timeConstraint?.fromFloor
        || origin.effectiveMaxFloor !== effectiveMaxFloor || origin.asOfFloor !== asOfFloor
        || origin.perspective.mode !== perspective.mode) return null;
      const viewers = new Set(perspective.entityIds);
      const previous = new Set(origin.perspective.entityIds);
      if (previous.size !== viewers.size || [...previous].some(id => !viewers.has(id))) return null;
    }
    return snapshot;
  }
  subscribe(listener: (state: MemoGraphRuntimeState) => void): () => void { this.listeners.add(listener); listener(this.state); return () => this.listeners.delete(listener); }
  setState(patch: Partial<MemoGraphRuntimeState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }
  toast(level: MemoToast['level'], message: string): void {
    message = redactText(message);
    this.setState({ toasts: [...this.state.toasts.slice(-7), { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, level, message, createdAt: Date.now() }] });
  }
  reportError(error: unknown): void { this.clearSimulationPrompt(); this.toast('error', String(redact(error instanceof Error ? error.message : String(error)))); this.logger.log('error', 'runtime', '运行失败', error); }
  clearDevLogs(): void { this.logger.clear(); }
  exportDevLogsText(): string { return this.logger.exportText(); }
  exportDevLogsJson(): string { return this.logger.exportJson(); }
  getEffectiveTagRules(): TagCleanRule[] { return this.state.settings.characterRuleOverrides[this.host.characterKey ?? ''] ?? this.state.settings.tagRules; }
  previewTagCleaning(rawText: string, rulesOverride?: TagCleanRule[]): CleanResult { return cleanTags(rawText, rulesOverride ?? this.getEffectiveTagRules(), { stripInvisibleChars: this.state.settings.compatibility.stripInvisibleChars }); }
  proseRulesKey(rules = this.getEffectiveTagRules()): string {
    return JSON.stringify([rules.filter(rule => rule.enabled).sort((a, b) => a.order - b.order), this.state.settings.compatibility.stripInvisibleChars]);
  }
  cachedProse(message: ChatMessage, rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules)) {
    const cached = this.proseCache.get(message);
    if (cached?.rawMes === message.mes && cached.rulesKey === rulesKey) return cached;
    const cleanedProse = this.actions.previewTagCleaning(message.mes, rules).cleanedProse;
    const result = { rawMes: message.mes, rulesKey, cleanedProse, proseHash: hashText(cleanedProse) };
    this.proseCache.set(message, result);
    return result;
  }
  resolveErasedFloors(graph: ProjectedGraph, chat = this.host.chat, deltas = this.deltas) {
    const erased = new Set<number>(), hashes = new Set(graph.world?.erasedContentHashes);
    for (const id of graph.world?.erasedSourceIds ?? []) {
      const source = graph.world?.sources.get(id);
      if (source) {
        erased.add(source.floorId);
        hashes.add(source.contentHash);
      }
    }
    // 配对玩家楼改写后，助手修订可能已不在生效投影中。擦除仍按原正文指纹生效。
    for (const delta of deltas) {
      if (delta.chatId !== graph.chatId) continue;
      for (const op of delta.revision?.operations ?? []) {
        if (op.kind !== 'register_source' || !op.source.privacyErased) continue;
        const { floorId, swipeId, contentHash } = op.source;
        hashes.add(contentHash);
        if (chat[floorId] && (chat[floorId].swipe_id ?? 0) === swipeId && delta.proseHash) erased.add(floorId);
      }
    }
    if (hashes.size) {
      const rules = this.getEffectiveTagRules(), key = this.proseRulesKey(rules);
      chat.forEach((message, id) => {
        if (hashes.has(this.cachedProse(message, rules, key).proseHash)) erased.add(id);
      });
    }
    return erased;
  }
  captureChatMessages() {
    return this.host.chat.map(ref => ({ ref, mes: ref.mes, name: ref.name ?? '', swipeId: ref.swipe_id ?? 0, isUser: !!ref.is_user, isSystem: !!ref.is_system }));
  }
  hasChatMessagesChanged(snapshot: ReturnType<RuntimeSession['captureChatMessages']>): boolean {
    const chat = this.host.chat;
    return chat.length !== snapshot.length || snapshot.some((entry, idx) => {
      const current = chat[idx];
      return current !== entry.ref || current.mes !== entry.mes || (current.name ?? '') !== entry.name || (current.swipe_id ?? 0) !== entry.swipeId || !!current.is_system !== entry.isSystem || !!current.is_user !== entry.isUser;
    });
  }
  covenantContext(chat = this.host.chat, deltas = this.deltas) {
    // 分开抽取不再建立新配对，但已有联合抽取仍须用原配对校验。
    const paired = this.state.settings.trigger.extractUserFloors ? new Set(deltas.filter(d =>
      d.pairedUserProseHash && d.swipeId === (chat[d.floorId]?.swipe_id ?? 0)).map(d => d.floorId)) : undefined;
    const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    return {
      hiddenFloorIds: new Set(chat.flatMap((message, floorId) => message.is_system ? [floorId] : [])),
      pairedSwipeId: (floorId: number) => chat[floorId]?.swipe_id ?? 0,
      pairedUserHash: (floorId: number) => {
        const user = chat[floorId];
        if (chat[floorId + 1]?.is_user || paired && !paired.has(floorId + 1)) return;
        if (user?.is_user && !user.is_system) return hashPairedUser(user.name ?? '', this.cachedProse(user, rules, rulesKey).cleanedProse, user.swipe_id);
      },
    };
  }
  pairedUserHashes(chat = this.host.chat, { pairedUserHash } = this.covenantContext(chat)) {
    const hashes = new Map<number, string>();
    chat.forEach((message, floorId) => {
      if (message.is_user) return;
      const hash = pairedUserHash(floorId - 1);
      if (hash !== undefined) hashes.set(floorId, hash);
    });
    return hashes;
  }
  liveBranchPath(chat = this.host.chat) {
    const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    return chat.map((message, floorId) => ({
      floorId, swipeId: message.swipe_id ?? 0, proseHash: this.cachedProse(message, rules, rulesKey).proseHash,
    }));
  }
  branchSnapshot({ deltas = this.deltas, chat = this.host.chat, extractingFloor }: {
    deltas?: FloorDelta[]; chat?: ChatMessage[]; extractingFloor?: number;
  } = {}) {
    const context = this.covenantContext(chat, deltas);
    const liveBranchPath = this.liveBranchPath(chat);
    const liveProseHashes = new Map(liveBranchPath.map(({ floorId, proseHash }) => [floorId, proseHash]));
    const currentProse = new Map<number, string>();
    const currentRawProse = new Map<number, string>();
    const activeDeltas = new Map<number, FloorDelta>();
    const originalDeltas = new Map<number, FloorDelta>();
    const checkedDeltas = deltas.map(delta => {
      const { floorId, swipeId } = delta;
      const active = liveBranchPath[floorId]?.swipeId === swipeId;
      const latest = active && (activeDeltas.get(floorId)?.extractedAt ?? -Infinity) <= delta.extractedAt;
      if (latest) originalDeltas.set(floorId, delta);
      if (active && delta.proseHash !== liveProseHashes.get(floorId)) {
        currentProse.set(floorId, this.cachedProse(chat[floorId]).cleanedProse);
        currentRawProse.set(floorId, chat[floorId].mes);
      }
      if (active && delta.status !== 'error' && delta.status !== 'pending' && !this.matchesSwipeProse(chat[floorId], delta, liveProseHashes.get(floorId), context)) {
        delta = { ...delta, status: 'stale_edit', proseHash: '' };
      } else {
        const status = effectiveFloorDeltaStatus(delta) as FloorDelta['status'];
        if (status !== delta.status) delta = { ...delta, status };
      }
      if (latest) activeDeltas.set(floorId, delta);
      return delta;
    });
    // Only the floor being extracted adopts its edited text before the new Delta is committed.
    const branchProseHashes = new Map<number, string>();
    // 联合抽取的玩家楼没有独立 Delta，也要沿用轻微编辑前的分支身份。
    for (const delta of activeDeltas.values()) {
      if (!delta.pairedUserProseHash || !isFloorDeltaValid(delta) || !delta.revision || extractingFloor === delta.floorId) continue;
      for (const op of delta.revision.operations) {
        if (op.kind !== 'register_source' || op.source.role !== 'user') continue;
        const { floorId, swipeId, contentHash, id } = op.source;
        if (liveBranchPath[floorId]?.swipeId !== swipeId || liveProseHashes.get(floorId) === contentHash || activeDeltas.has(floorId) || extractingFloor === floorId) continue;
        const prose = this.cachedProse(chat[floorId]).cleanedProse;
        currentProse.set(floorId, prose);
        currentRawProse.set(floorId, chat[floorId].mes);
        if (matchesProseHashes({ proseHash: contentHash, revision: delta.revision, sourceId: id }, liveProseHashes.get(floorId), undefined, prose, undefined, chat[floorId].mes)) {
          branchProseHashes.set(floorId, contentHash);
        }
      }
    }
    const branchPath = liveBranchPath.map(source => {
      const delta = activeDeltas.get(source.floorId);
      const proseHash = source.floorId !== extractingFloor && isFloorDeltaValid(delta) ? delta.proseHash : branchProseHashes.get(source.floorId) ?? source.proseHash;
      branchProseHashes.set(source.floorId, proseHash);
      return proseHash === source.proseHash ? source : { ...source, proseHash };
    });
    return { checkedDeltas, activeDeltas, originalDeltas, currentProse, currentRawProse, liveProseHashes, branchProseHashes, liveBranchPath, branchPath };
  }
  /** 现场正文相同也可能发生并发重抽。写入前比较真实落盘的来源，避免将旧决策套到新来源。 */
  matchesPublishedSources(deltas: FloorDelta[], path: readonly SimulationSource[]) {
    const active = new Map(path.map(p => [p.floorId, p.swipeId]));
    const hashes = (rows: FloorDelta[]) => new Map(rows.filter(d => active.get(d.floorId) === d.swipeId)
      .map(d => [d.floorId, [d.proseHash, d.pairedUserProseHash ?? ''].join(':')]));
    const expected = hashes(this.deltas), actual = hashes(deltas);
    return expected.size === actual.size && [...expected].every(([floor, hash]) => actual.get(floor) === hash);
  }
  branchPath(through?: number) {
    const { branchPath } = this.actions.branchSnapshot();
    return through === undefined ? branchPath : branchPath.slice(0, through + 1);
  }
  isLiveBranchCurrent(path: readonly SimulationSource[]): boolean {
    const chat = this.host.chat, rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    return path.every(({ floorId, swipeId, proseHash }) => {
      const message = chat[floorId];
      return message && (message.swipe_id ?? 0) === swipeId && this.cachedProse(message, rules, rulesKey).proseHash === proseHash;
    });
  }
  matchesSwipeProse(message: ChatMessage, delta: FloorDelta, currentHash?: string, context = this.covenantContext()) {
    const resolvedHash = currentHash ?? this.cachedProse(message).proseHash;
    if (delta.proseHash !== resolvedHash && this.invalidatedMinorEditDeltas.has(`${delta.key}::${delta.proseHash}`)) return false;
    return !this.guardsSwipe(delta.chatId, delta.floorId, delta.swipeId) && !hasHiddenPair(delta, context.hiddenFloorIds)
      && matchesProseHashes(delta, resolvedHash, context.pairedUserHash(delta.floorId - 1),
        resolvedHash === delta.proseHash ? undefined : this.cachedProse(message).cleanedProse, context.pairedSwipeId(delta.floorId - 1),
        resolvedHash === delta.proseHash ? undefined : message.mes);
  }
  captureChatIdentity(): ChatIdentity {
    const ctx = this.host.getContext();
    return { chatId: this.host.chatId, rawChatId: ctx?.getCurrentChatId?.() ?? ctx?.chatId ?? ctx?.characters?.[ctx.characterId ?? -1]?.chat ?? null, characterKey: this.host.characterKey, firstMessage: this.host.chat[0] ?? null };
  }
  isChatIdentityCurrent(identity: ChatIdentity): boolean {
    const current = this.captureChatIdentity();
    if (identity.firstMessage !== null && identity.firstMessage !== current.firstMessage) return false;
    return (!identity.chatId || identity.chatId === current.chatId) && (!identity.rawChatId || identity.rawChatId === current.rawChatId) && (!identity.characterKey || identity.characterKey === current.characterKey);
  }
  cancelRecallLane(lane: RecallLane): void {
    const state = this.recallLanes[lane];
    state.revision++;
    state.abort?.abort();
    state.abort = undefined;
    if (lane === 'generation') {
      this.finishRollDecision(null);
      this.activeGeneration?.resolve(null);
      // Retain only a current Regex generation's ownership until its copy can be restored.
      if (this.activeGeneration?.truncationMode !== 'regex' || this.disposed || this.activeGeneration?.chatId !== this.host.chatId
        || state.chat && this.hasChatMessagesChanged(state.chat)) this.activeGeneration = undefined;
    }
    state.chat = undefined;
  }
  cancelAllRecalls(): void {
    this.actions.cancelRecallLane('generation');
    this.actions.cancelRecallLane('preview');
  }
  askRollRecallChoice(generationType: 'swipe' | 'regenerate', reusableCandidate: RecallSnapshot, signal: AbortSignal): Promise<RollRecallChoice | null> {
    if (signal.aborted) return Promise.resolve(null);
    const promptId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise(resolve => {
      const cancel = () => this.finishRollDecision(null, promptId);
      signal.addEventListener('abort', cancel, { once: true });
      this.pendingRollDecision = { id: promptId, resolve: choice => {
        signal.removeEventListener('abort', cancel);
        resolve(choice);
      } };
      this.setState({ pendingRollRecallPrompt: {
        id: promptId, chatId: reusableCandidate.chatId, generationType,
        previousRecallId: reusableCandidate.id, previousTimestamp: reusableCandidate.timestamp,
        previousTotalUsed: reusableCandidate.tokenUsage.totalUsed, previousTotalBudget: reusableCandidate.tokenUsage.totalBudget,
        previousEventCount: reusableCandidate.activatedEventIds.length, previousBridgeCount: reusableCandidate.bridgeEventIds.length,
        previousSummary: reusableCandidate.humanReadableSummary,
      } });
      this.logger.log('info', 'recall', 'Roll 等待用户选择记忆策略', { generationType, promptId, previousRecallId: reusableCandidate.id });
    });
  }
  resolveRollRecallChoice(choice: RollRecallChoice, options?: { promptId?: string; rememberMode?: boolean }): void {
    this.finishRollDecision(choice, options?.promptId, options?.rememberMode);
  }
  private finishRollDecision(choice: RollRecallChoice | null, promptId?: string, rememberMode = false): void {
    const pending = this.pendingRollDecision;
    if (!pending || (promptId !== undefined && promptId !== pending.id)) return;
    this.pendingRollDecision = undefined;
    try {
      this.setState({ pendingRollRecallPrompt: null });
      if (choice && rememberMode) {
        const { settings } = this.state;
        this.persistLightSettings({ ...settings, retrieval: { ...settings.retrieval, rollRecallMode: choice } });
      }
    } finally {
      pending.resolve(choice);
    }
  }
  computeDeltaOverrideContentKey(chatId: string, chapters = this.state.chapters, deltas = this.deltas): string {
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
    mixNum(deltas.length);
    for (const d of deltas) {
      mixStr(d.key); mixStr(d.revision?.id);
      mixNum(d.floorId);
      mixNum(d.swipeId);
      mixStr(String(d.extractedAt));
      mixStr(d.status);
      mixStr(d.proseHash);
      mixStr(d.pairedUserProseHash);
      mixStrList(d.nextTurnHooks?.activeEntityIds); mixStrList(d.nextTurnHooks?.cues);
      if (d.upsertCovenants || d.covenantUpdates || d.continuityAlerts) mixStr(JSON.stringify([d.upsertCovenants, d.covenantUpdates, d.continuityAlerts]));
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
        mixNum(e.embedding?.length ?? -1); mixStr(JSON.stringify(e.embeddingMetadata));
      }
      mixNum(d.upsertEvents.length);
      for (const e of d.upsertEvents) {
        mixStr(e.id); mixNum(e.floorId); mixNum(e.swipeId); mixStr(e.modality);
        mixStrList(e.actorIds); mixStrList(e.targetIds);
        mixStr(e.atom); mixStr(e.causalNotes); mixStr(e.sceneTag);
        mixStrList(e.verbatimQuotes); mixStrList(e.mvuDiffNotes); mixStr(e.mvuDiscrepancy);
        mixStr(e.salience === undefined ? 'undef' : String(e.salience)); mixNum(e.locked ? 1 : 0); mixNum(e.embedding?.length ?? -1); mixStr(JSON.stringify(e.embeddingMetadata));
        if (e.openLoop) {
          mixStr(e.openLoop.id); mixStr(e.openLoop.description); mixStr(e.openLoop.triggerCondition);
          mixStr(e.openLoop.status); mixStr(e.openLoop.commitmentStatus); mixStr(e.openLoop.supersededByClaimId); mixNum(e.openLoop.resolvedAtFloor ?? -1);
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
        mixStr(s.text); mixStrList(s.entityIds); mixStrList(s.eventIds); mixNum(s.embedding?.length ?? -1); mixStr(JSON.stringify(s.embeddingMetadata));
      }
      mixNum(d.invalidateEdgeIds.length);
      for (const inv of d.invalidateEdgeIds) { mixStr(inv.edgeId); mixNum(inv.invalidAtFloor); }
      mixNum(d.resolveLoopIds.length);
      for (const res of d.resolveLoopIds) { mixStr(res.eventId); mixStr(res.status); mixStr(res.supersededByClaimId); mixNum(res.resolvedAtFloor); }
    }
    mixStr(JSON.stringify(this.overrides));
    mixNum(chapters.length);
    for (const chapter of chapters) {
      mixStr(chapter.id); mixStr(chapter.status); mixNum(chapter.floorStart); mixNum(chapter.floorEnd);
      mixStr(String(chapter.createdAt)); mixStr(chapter.title); mixStr(chapter.storyTimeSpan); mixStr(chapter.summary);
      mixStrList(chapter.netStateChanges); mixStrList(chapter.keyEntityIds); mixStrList(chapter.milestoneEventIds);
      mixStr(chapter.perspectiveScope); mixStrList(chapter.audienceEntityIds); mixStrList(chapter.sourceAssertionIds); mixStr(chapter.sourceAssertionDigest);
      mixStr(chapter.sourceDeltaHash); mixStr(chapter.swipeSignature);
      mixStr(this.chapterEmbeddingHashes.get(chapter.id)); mixStr(JSON.stringify(chapter.embeddingMetadata));
    }
    return `${chatId}::${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }
  private computeHistoricalGraphCacheKey(
    chatId: string,
    paths: ReadonlyArray<{ floorId: number; swipeId: number }>,
    entityOnlyFloors: ReadonlySet<number>,
    maxFloor: number,
    fullPaths: ReadonlyArray<{ floorId: number; swipeId: number }>,
    liveProseHashes: ReadonlyMap<number, string>,
    branchProseHashes: ReadonlyMap<number, string>,
    currentPairedUserProseHashes: ReadonlyMap<number, string>,
    hiddenFloors: ReadonlySet<number>,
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
    const chat = this.host.chat;
    for (const p of fullPaths) {
      mixNum(p.floorId);
      mixNum(p.swipeId);
      mixNum(hiddenFloors.has(p.floorId) ? 1 : 0);
      mixNum(chat[p.floorId]?.is_user ? 1 : 0);
      mixStr(liveProseHashes.get(p.floorId));
      mixStr(branchProseHashes.get(p.floorId));
      mixStr(currentPairedUserProseHashes.get(p.floorId));
    }
    mixStr(this.actions.computeDeltaOverrideContentKey(chatId));
    return `${chatId}::${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }
  getOrBuildHistoricalGraph(projected: ProjectedGraph, plan: TruncationPlan, cache = true): { graph: ProjectedGraph; authorityGraph: ProjectedGraph } {
    const hidden = new Set(plan.hiddenFloorIds);
    const historical = new Set(plan.truncatedFloorIds.filter(id => !hidden.has(id)));
    let firstTruncatedFloor = Infinity, maxFloor = -1;
    for (const id of historical) {
      firstTruncatedFloor = Math.min(firstTruncatedFloor, id);
      maxFloor = Math.max(maxFloor, id);
    }
    for (const id of plan.sentFloorIds) maxFloor = Math.max(maxFloor, id);
    const entityOnlyFloors = new Set(plan.sentFloorIds.filter(floorId => historical.size > 0 && floorId < firstTruncatedFloor));
    // Later Swipes identify the branch of a revocation even when its floor is outside the recall window.
    const fullBranchFloorSwipes = projected.activeFloorSwipes;
    const fullPaths = fullBranchFloorSwipes.filter(path => path.floorId <= maxFloor && !hidden.has(path.floorId));
    const paths = fullPaths.filter(path => historical.has(path.floorId) || entityOnlyFloors.has(path.floorId));
    const provenance = getProjectionSource(projected);
    const liveProseHashes = provenance?.options.currentProseHashes ?? this.actions.branchSnapshot().liveProseHashes;
    const branchProseHashes = provenance?.options.branchProseHashes ?? projected.floorProseHashes ?? liveProseHashes;
    const currentPairedUserProseHashes = provenance?.options.currentPairedUserProseHashes ?? this.pairedUserHashes();
    const cacheKey = cache ? this.computeHistoricalGraphCacheKey(projected.chatId, paths, entityOnlyFloors, maxFloor, fullBranchFloorSwipes, liveProseHashes, branchProseHashes, currentPairedUserProseHashes, hidden) : '';
    const cached = cache && this.historicalGraphCache.get(cacheKey);
    if (cached) {
      this.historicalGraphCache.delete(cacheKey);
      this.historicalGraphCache.set(cacheKey, cached);
      return cached;
    }
    const deltas = provenance?.deltas ?? this.deltas;
    const projection = { userFloorIds: provenance?.options.userFloorIds, currentProse: provenance?.options.currentProse, currentRawProse: provenance?.options.currentRawProse, currentProseHashes: liveProseHashes, branchProseHashes, currentPairedUserProseHashes, branchFloorSwipes: fullBranchFloorSwipes, hiddenFloorIds: hidden };
    const authorityGraph = fullPaths.length === fullBranchFloorSwipes.length
      ? projected
      : projectGraphAsOfFloor(projected.chatId, fullPaths, deltas, Math.max(0, maxFloor), this.overrides,
        { ...projection, historical: true, preserveDeletions: true });
    const graph = projectGraph(projected.chatId, paths, deltas, authorityGraph.manualOverrides, { ...projection, entityOnlyFloors });
    graph.timeline = authorityGraph.timeline;
    const entry = { graph, authorityGraph };
    if (!cache) return entry;
    this.historicalGraphCache.set(cacheKey, entry);
    if (this.historicalGraphCache.size > RuntimeSession.MAX_HISTORICAL_GRAPH_CACHE) {
      const oldestKey = this.historicalGraphCache.keys().next().value;
      if (oldestKey !== undefined) this.historicalGraphCache.delete(oldestKey);
    }
    return entry;
  }
  guardsSwipe(chatId: string, floorId: number, swipeId: number): boolean {
    const key = `${chatId}::${floorId}`;
    for (const pending of this.pendingSwipeDeletes.get(key) ?? []) if (swipeId >= pending.first) return true;
    const failed = this.failedSwipeDeletes.get(key);
    return failed !== undefined && swipeId >= failed;
  }
  async fitInjectionBudget<T extends SimulationInjectionSnapshot | CognitiveStageSnapshot>(
    channel: 'chronoweave_world' | 'chronoweave_stage', limit: number, stale: () => boolean, encode: (budget: number) => T,
    reservedTokens = 0,
    onFirstOverflow?: (candidate: T) => ((budget: number) => T) | undefined,
  ): Promise<T | null> {
    const fence = this.state.settings.compatibility.fenceWireForGuards;
    const wrap = (text: string) => text && fence
      ? `<${channel}>\n\`\`\`chronoweave\n${text.replace(/```/g, '``\\u0060')}\n\`\`\`\n</${channel}>` : text;
    // Only the shared briefing can shrink. The complete proposal and outer fence
    // are included in every host count, including the zero-briefing attempt.
    let budget = Math.max(0, limit - reservedTokens - (fence ? estimateTokens(wrap('x')) - estimateTokens('x') : 0));
    let retries = 0, previousOverflow: string | undefined;
    while (!stale()) {
      const snapshot = encode(budget);
      const rawLocalEstimate = estimateTokens(snapshot.promptText);
      snapshot.promptText = wrap(snapshot.promptText);
      snapshot.estimatedTokens = fence ? estimateTokens(snapshot.promptText) : rawLocalEstimate;
      if (!snapshot.promptText) return snapshot;
      let count: number;
      try {
        const tokens = reservedTokens
          ? await this.host.countTokens(snapshot.promptText, { throwOnError: true })
          : await this.host.countTokens(snapshot.promptText);
        if (reservedTokens && (tokens === undefined || !Number.isFinite(tokens) || tokens < 0)) {
          throw new Error('分角色独立生成需要有效的宿主 Token 计数');
        }
        count = tokens ?? snapshot.estimatedTokens;
      }
      catch (error) { if (stale()) return null; throw error; }
      if (stale()) return null;
      if (count <= limit) { snapshot.estimatedTokens = count; return snapshot; }
      // Retry the full budget once if the caller can omit optional content.
      const fallback = onFirstOverflow?.(snapshot);
      onFirstOverflow = undefined;
      if (fallback) {
        encode = fallback;
        continue;
      }
      if (budget === 0) return null;
      const usedLocal = Math.min(budget, rawLocalEstimate), excess = count - limit;
      const proportional = Math.floor(usedLocal * (limit / count));
      const next = Math.min(budget - 1, Math.max(usedLocal - excess, proportional));
      // Only accelerate when the encoder stalls or host counts repeatedly disagree.
      const stalled = ++retries > 8 || previousOverflow === snapshot.promptText;
      previousOverflow = snapshot.promptText;
      budget = Math.max(0, stalled ? Math.min(next, Math.floor(budget * 0.75)) : next);
    }
    return null;
  }
  persistLightSettings(settings: MemoGraphSettings): void {
    this.host.extensionSettings.chronoweave = settings;
    this.host.saveSettings();
    this.setState({ settings });
    this.logger.configure(settings.developer);
  }
}

import { normalizeFloorTimeMark } from '../core/timeline';
import type { ChapterSummaryNode, EntityNode, EventNode, FloorDelta, FloorTimeMark, GraphEdge, ManualGraphOverrides, ProjectedGraph } from '../types/graph';
import { createEmptyManualOverrides } from '../types/graph';
import type { CleanResult, EmbeddingApiPreset, LlmApiPreset, MemoGraphSettings, RerankApiPreset, TagCleanPreset, TagCleanRule } from '../types/settings';
import { createDefaultSettings, isAutoTriggerMode, isCovenantStageEnabledForChat, MANAGED_TRUNCATION_REGEX_ID, normalizeCovenantStageSettings, normalizeQuickButtons, normalizeSimulationSettings, normalizeTriggerSettings } from '../types/settings';
import { nextCovenantCreatedAt, type CognitiveStageSnapshot, type ContinuityAlertResolution, type CovenantAction, type StageDeliveryRecord, type SwipeBranchDiffReport } from '../types/covenant';
import type { DuplicateEntitySuggestion, ExtractionJobInfo, GeneralSubTab, ManualEditAction, ManualOverrideAction, MemoGraphController, MemoGraphRuntimeState, MemoToast, MemorySubTab, RollRecallChoice, SimulationSubTab, WorkbenchDomain, WorkbenchTab } from '../types/runtime';
import { isSimulationEnabledForChat, type SimulationExportSlice, type SimulationInjectionSnapshot, type SimulationOverrideAction, type SimulationSource } from '../types/simulation';
import { applySimulationOverrideAction, buildLocalPulseTick, projectSimulation } from '../core/simulationLedger';
import { SimulationRunner } from '../core/simulationRunner';
import { evaluateWorldTension } from '../core/tensionEngine';
import { encodeSimulationInjection } from '../core/simulationInjector';
import { compileCognitiveStage, resolveTurnStageContext } from '../core/cognitiveStage';
import { buildCovenantDraftFromEvent, createCovenantRecord, matchesBranchSourcePath, projectCovenants } from '../core/covenantEngine';
import { auditFloorContinuity } from '../core/continuityAuditor';
import { computeSwipeBranchDiff } from '../core/swipeDiff';
import type { RecallDecisionResult, RecallPerspective, RecallSnapshot, TruncationPlan } from '../types/recall';
import { GraphStorage } from '../core/storage';
import { IndexedDbChunkCache, MemoryFileTransport, StFileTransport, type LegacyMigrationStats } from '../core/localFileStore';
import { ChapterCompactor, computeChapterFingerprints, projectChapterGraph, refreshChapterStatuses } from '../core/chapterCompactor';
import { alertKnowledgeEdgeId, buildEventRedaction, captureLockedSnapshot, collectDeletedEventFloors, effectiveFloorDeltaStatus, getProjectionSource, isAlertKnowledgeId, isFloorDeltaValid, projectGraph, resolveMergedEntityId, resolveSourceEvent } from '../core/ledger';
import { filterByPerspective } from '../core/epistemic';
import { projectGraphAsOfFloor, sliceProjectedGraphAsOfFloor } from '../core/temporal';
import { findDuplicateEntitySuggestions } from '../core/entityDedupe';
import { buildSeasonHandoverMarkdown, buildSeasonWorldInfoJson } from '../core/seasonExport';
import { cleanTags } from '../core/tagCleaner';
import { detectInkframePeer, fromSharedTagCleanRules, getTagCleanBridge, readInkframeFallbackRules, toSharedTagCleanRules, writeInkframeFallbackRules, type TagCleanBridgePlugin, type TagCleanSyncPayload } from '../core/tagCleanSync';
import { canonicalJson, hashJson, hashPairedUser, hashText } from '../core/hash';
import { Extractor, reconcilePreservedKnowsEdges } from '../core/extractor';
import { EmbeddingClient, LlmClient, RerankClient, resolveApiEndpoint } from '../core/llmClient';
import { normalizeLlmGuardConfig, resolveEffectiveLlmGuard } from '../core/llmGuard';
import { buildLocalRecallContext, classifyRecallIntent, planRecallQueries, shortReplyContext } from '../core/queryPlanner';
import { prepareRecallCandidates, recall, selectRerankCandidates, type PreparedRecallCandidates } from '../core/recall';
import { decideRecallSelection, selectDecisionCandidates } from '../core/recallDecider';
import { estimateTokens, wrapWireForGuards } from '../core/wireEncoder';
import { DevLogger, redact, redactText, registerSecrets } from '../core/devLogger';
import { HostBridge, type ChatMessage } from '../st/hostBridge';
import { computeTruncationPlan, applyInterceptorTruncation, syncManagedTruncationRegex, disableManagedTruncationRegex, mapInterceptorFloors } from '../st/truncator';
import { diffMvu, findPreviousValidMvuSnapshot, MvuObserver, readMvuSnapshot } from '../st/mvuObserver';
import { registerCommands } from '../st/commands';

interface ExtractionBatch {
  chatId: string | null;
  start: number;
  end: number;
  skipSimulation: boolean;
  cancelled: () => boolean;
  aborted?: boolean;
  stop?: { floorId: number; notified: Set<number> };
}
interface Job {
  id: string; chatId: string; floorId: number; swipeId: number; message: ChatMessage; force: boolean;
  isPreviousTargetCurrent?: () => boolean;
  independent: boolean; batches: Set<ExtractionBatch>; readonly skipSimulation: boolean;
  stop?: ExtractionBatch['stop'];
  info: ExtractionJobInfo; promise: Promise<void>; resolve: () => void; reject: (reason: unknown) => void;
}
function isExtractionAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}
interface TimeMarkSnapshot {
  previous?: FloorTimeMark;
  laterSwipes: Map<number, number>;
}
function floorDeltaContentKey(delta: FloorDelta): string {
  return canonicalJson({
    ...delta,
    upsertEntities: delta.upsertEntities.map(({ embedding: _embedding, ...entity }) => entity),
    upsertEvents: delta.upsertEvents.map(({ embedding: _embedding, ...event }) => event),
    evidenceSpans: delta.evidenceSpans.map(({ embedding: _embedding, ...span }) => span),
  });
}
type SimulationBranch = Pick<ProjectedGraph, 'chatId' | 'activeFloorSwipes' | 'floorProseHashes' | 'floorDeltaStatus'>;
interface ChatIdentity { chatId: string | null; rawChatId: string | null; characterKey: string | null; firstMessage: ChatMessage | null }
type RecallLane = 'generation' | 'preview';
interface RecallLaneState {
  revision: number;
  abort?: AbortController;
  chat?: Array<{ ref: ChatMessage; mes: string; name: string; swipeId: number; isSystem: boolean }>;
}
type PreparedTurn = ReturnType<MemoGraphRuntimeController['prepareTurn']>;
type TurnSnapshot = RecallSnapshot | CognitiveStageSnapshot;

function branchSignatureFor(graph: ProjectedGraph, hiddenFloorIds: ReadonlySet<number>) {
  // Recall and stage snapshots also depend on the live text used to prepare the turn.
  const options = getProjectionSource(graph)?.options;
  return hashJson(graph.activeFloorSwipes.map(({ floorId, swipeId }) =>
    [floorId, swipeId, graph.floorProseHashes?.get(floorId), options?.currentProseHashes?.get(floorId),
      options?.currentPairedUserProseHashes?.get(floorId), hiddenFloorIds.has(floorId)]));
}

function truncationSignatureFor(plan: TruncationPlan) {
  return hashJson([plan.sentFloorIds, plan.truncatedFloorIds, plan.hiddenFloorIds]);
}

function visibleRecallGraph(graph: ProjectedGraph, authority: ProjectedGraph, perspective: RecallPerspective, asOfFloor?: number): ProjectedGraph {
  if (perspective.mode !== 'character') return graph;
  const view = filterByPerspective(authority, perspective, {
    entities: [...graph.entities.values()], events: [...graph.events.values()],
    edges: [...graph.edges.values()], spans: [...graph.spans.values()], asOfFloor,
  });
  return { ...graph,
    entities: new Map(view.entities!.map(entity => [entity.id, entity])),
    events: new Map(view.events!.map(event => [event.id, event])),
    edges: new Map(view.edges!.map(edge => [edge.id, edge])),
    spans: new Map(view.spans!.map(span => [span.id, span])),
  };
}

// hashJson sorts object keys. Convert keyed collections explicitly so insertion order
// is immaterial and the projection source (which can include a later Swipe) stays out.
function rollProjection(graph: ProjectedGraph) {
  return {
    entities: Object.fromEntries(graph.entities), events: Object.fromEntries(graph.events),
    edges: Object.fromEntries(graph.edges), spans: Object.fromEntries(graph.spans),
    embeddingKeys: Object.fromEntries(graph.embeddingKeys ?? []),
    embeddingVersions: Object.fromEntries(graph.embeddingVersions ?? []),
    invalidatedEmbeddings: [...(graph.invalidatedEmbeddingIds ?? [])].sort(),
    floorClocks: Object.fromEntries(graph.timeline?.floorClocks ?? []),
  };
}

function retrievalPresets(settings: MemoGraphSettings) {
  const { retrieval, activeExtractPresetId } = settings;
  const llm = (id: string | null) => settings.llmPresets.find(preset => preset.id === (id ?? activeExtractPresetId));
  return {
    rewritePreset: retrieval.queryRewriteEnabled ? llm(retrieval.queryRewritePresetId) : undefined,
    decisionPreset: retrieval.decisionEnabled ? llm(retrieval.decisionPresetId) : undefined,
    embedding: settings.embeddingPresets.find(preset => preset.id === settings.activeEmbeddingPresetId),
    rerankPreset: settings.rerankPresets.find(preset => preset.id === settings.activeRerankPresetId),
  };
}

function rollLlmConfig(preset?: LlmApiPreset) {
  if (!preset) return;
  const { id, protocol, stProfileId, model, stream, temperature, maxTokens, timeoutSec, thinkingEffort, excludedParams } = preset;
  const url = protocol === 'st_profile' ? undefined : resolveApiEndpoint(preset.baseUrl, { kind: 'llm', protocol, model, stream }).url;
  return { id, protocol, stProfileId, url, model, stream, temperature, maxTokens, timeoutSec, thinkingEffort, excludedParams };
}

function runtimeSettingsKey(settings: MemoGraphSettings) {
  const { quickButtons, theme, developer, retrieval: { rollRecallMode, ...retrieval }, ...runtime } = settings;
  return canonicalJson({ ...runtime, retrieval });
}

function swipeTexts(message: ChatMessage) {
  return message.swipes?.length ? message.swipes : [message.mes];
}

function nextGrantCreatedAt(overrides: ManualGraphOverrides, now = Date.now()): number {
  for (const grant of overrides.alertKnowledgeGrants ?? []) now = Math.max(now, grant.createdAt + 1);
  return now;
}

function revokeAlertKnowledge(overrides: ManualGraphOverrides, alertId: string, sourcePath: SimulationSource[], createdAt: number) {
  (overrides.alertKnowledgeGrants ??= []).push({ id: alertKnowledgeEdgeId(alertId), alertId, active: false, sourcePath, createdAt });
}

function swipeEventIndex(value: unknown): number | undefined {
  const floor = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof floor === 'number' && Number.isSafeInteger(floor) && floor >= 0) return floor;
}

function matchesExpectedBranch(
  current: ReadonlyArray<SimulationSource>,
  expected?: ReadonlyArray<SimulationSource>,
): boolean {
  if (!expected) return true;
  return current.length === expected.length
    && current.every((item, index) => item.floorId === expected[index].floorId && item.swipeId === expected[index].swipeId
      && (expected[index].proseHash === undefined || item.proseHash === expected[index].proseHash));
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

export class MemoGraphRuntimeController implements MemoGraphController {
  readonly ready: Promise<void>;
  private state: MemoGraphRuntimeState;
  private readonly listeners = new Set<(state: MemoGraphRuntimeState) => void>();
  private deltas: FloorDelta[] = [];
  private trackedChatMessages: ChatMessage[] = [];
  private refreshedSwipes: string[][] = [];
  private branchSignature = '';
  // Only snapshots produced by a live turn have verifiable provenance. Storage restores have none.
  private readonly snapshotOrigins = new WeakMap<TurnSnapshot, {
    branchSignature: string; planSignature: string; perspective: RecallPerspective;
    fromFloor?: number; asOfFloor?: number; effectiveMaxFloor: number;
  }>();
  private readonly proseCache = new WeakMap<ChatMessage, { rawMes: string; rulesKey: string; cleanedProse: string; proseHash: string }>();
  private readonly historicalGraphCache = new Map<string, { graph: ProjectedGraph; authorityGraph: ProjectedGraph }>();
  private static readonly MAX_HISTORICAL_GRAPH_CACHE = 4;
  private graphRevision = 0;
  private graphContentVersion = 0;
  private lastGraphContentKey = '';
  private chapterEmbeddingHashes = new Map<string, string>();
  private readonly residentVectors = new WeakMap<ProjectedGraph, ReadonlyMap<string, ArrayLike<number>>>();
  private loadedChatId: string | null = null;
  private readonly settleTimers = new Set<{ chatId: string; floorId: number; cancel: () => void }>();
  private generationType?: string;
  private unresolvedGroupDraft = false;
  private regenerationRemoved = false;
  private disposed = false;
  private unloading = false;
  private overrides: ManualGraphOverrides = createEmptyManualOverrides();
  private readonly jobs = new Map<string, Job>();
  private queue: Job[] = [];
  private running = false;
  private readonly preparingBatches = new Set<ExtractionBatch>();
  private batchCancelGeneration = 0;
  private currentAbort?: AbortController;
  private currentJob?: Job;
  private simulationAbort?: AbortController;
  private simulationOrigin?: 'auto' | 'manual';
  private simulationRevision = 0;
  private overrideAbort = new AbortController();
  private covenantResetEpoch = 0;
  private simResetEpoch = 0;
  private deletionWrites?: Promise<void>;
  private simulationWrites: Promise<void> = Promise.resolve();
  private covenantWrites: Promise<void> = Promise.resolve();
  private stagePreviewRevision = 0;
  private readonly pendingSwipeDeletes = new Map<string, Set<{ first: number }>>();
  private readonly failedSwipeDeletes = new Map<string, number>();
  private simulationLedger: SimulationExportSlice | null = null;
  private simRevision = 0;
  private projectionVersion = 0;
  private simulationInjectionRevision = 0;
  private readonly logger: DevLogger;
  private readonly recallLanes: Record<RecallLane, RecallLaneState> = { generation: { revision: 0 }, preview: { revision: 0 } };
  private lastGenerationRecall: RecallSnapshot | null = null;
  private pendingRollDecision?: { id: string; resolve: (choice: RollRecallChoice | null) => void };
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
  private readonly simulationRunner: SimulationRunner;
  private tagCleanBridgePlugin?: TagCleanBridgePlugin;
  constructor(private readonly host = new HostBridge(), storage?: GraphStorage, dependencies: { llm?: LlmClient; embeddings?: EmbeddingClient; extractor?: Extractor; rerank?: RerankClient } = {}) {
    const defaults = createDefaultSettings();
    const saved = (host.extensionSettings.chronoweave ?? host.extensionSettings.memograph) as Partial<MemoGraphSettings> | undefined;
    const settings = { ...defaults, ...saved, covenant: normalizeCovenantStageSettings(saved?.covenant), simulation: normalizeSimulationSettings(saved?.simulation), quickButtons: normalizeQuickButtons(saved?.quickButtons), llmGuard: normalizeLlmGuardConfig(saved?.llmGuard), compaction: normalizeCompaction(saved?.compaction), rerankPresets: saved?.rerankPresets ?? [], tagCleanPresets: Array.isArray(saved?.tagCleanPresets) ? saved.tagCleanPresets : [], activeRerankPresetId: (saved?.retrieval as { rerankEnabled?: unknown } | undefined)?.rerankEnabled === false ? null : saved?.activeRerankPresetId ?? null, retrieval: normalizeRetrieval(saved?.retrieval), truncation: { ...defaults.truncation, ...saved?.truncation }, budget: { ...defaults.budget, ...saved?.budget }, trigger: normalizeTriggerSettings(saved?.trigger), developer: { ...defaults.developer, ...saved?.developer }, compatibility: { ...defaults.compatibility, ...saved?.compatibility } };
    this.state = { initialized: false, workbenchOpen: false, activeTab: 'atlas', activeDomain: 'memory', memoryTab: 'atlas', simulationTab: 'sandbox', generalTab: 'models',
      projectedCovenants: null, lastStageBriefing: null, continuityAlerts: [], draftedSpeakerName: null,
      projectedSimulation: null, lastSimulationInjection: null, lastTensionPreview: null, simulationJob: null, chatId: null, characterKey: null, characterName: '', settings, projectedGraph: null, chapters: [], compactingChapter: false, chronicle: [], truncationPlan: null, lastRecall: null, pendingRollRecallPrompt: null, activeJobs: [], mvuDetected: false, toasts: [], devLogs: [] };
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
    this.simulationRunner = new SimulationRunner(this.llm, this.logger);
    this.extractor = dependencies.extractor ?? new Extractor(this.llm, this.embeddings, this.logger);
    this.observer = new MvuObserver(host, () => 0, undefined, error => this.reportError(error), this.logger);
    this.ready = this.initialize();
  }
  private async initialize(): Promise<void> {
    this.host.extensionSettings.chronoweave = this.host.extensionSettings.memograph = this.state.settings;
    this.tagCleanBridgePlugin = {
      id: 'chronoweave', displayName: 'ChronoWeave',
      exportRules: () => this.exportTagCleanRules(),
      importRules: async payload => {
        if (this.disposed) throw new Error('ChronoWeave 已关闭');
        const characterKey = this.host.characterKey;
        const scope = characterKey && this.state.settings.characterRuleOverrides[characterKey] !== undefined ? 'character' : 'global';
        return { count: await this.importTagCleanRules(payload, scope) };
      },
    };
    getTagCleanBridge(true)!.chronoweave = this.tagCleanBridgePlugin;
    registerCommands(this.host, this, error => this.reportError(error));
    this.observer.start();
    const reload = (event: string, args: unknown[]) => {
      this.cancelChapterCompaction();
      this.cancelSimulationJob();
      let floorId = args.find(arg => typeof arg === 'number') as number | undefined;
      const swipeDeleted = event === 'MESSAGE_SWIPE_DELETED';
      let deletedSwipeId: number | undefined;
      const deleted = swipeDeleted || event === 'MESSAGE_DELETED';
      if (deleted) {
        this.invalidateOverrideQueues();
        this.graphRevision++;
        this.historicalGraphCache.clear();
        this.setState({ lastRecall: null });
      }
      if (swipeDeleted) {
        const data = args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : undefined;
        floorId = swipeEventIndex(data ? data.messageId ?? data.message_id ?? data.floorId ?? data.mesId ?? data.id : args[0]);
        deletedSwipeId = swipeEventIndex(data?.deletedSwipeId ?? data?.swipeId ?? data?.swipe_id) ?? swipeEventIndex(args[1]);
        this.setState({ lastTensionPreview: null });
      }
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
      const chatId = this.host.chatId ?? (event === 'MESSAGE_DELETED' && !this.host.chat.length ? this.loadedChatId : null);
      const tensionFloorId = this.state.lastTensionPreview?.floorId;
      if (floorId !== undefined && tensionFloorId !== undefined
        && (event === 'MESSAGE_DELETED' || event === 'MESSAGE_SWIPED') && tensionFloorId >= floorId) this.setState({ lastTensionPreview: null });
      if (swipeDeleted && floorId !== undefined) {
        this.batchCancelGeneration++;
        const floors = new Set<number>([floorId]);
        for (let id = floorId + 1; id < this.host.chat.length; id++) floors.add(id);
        this.cancelFloorWork(floors);
      } else if (event === 'MESSAGE_EDITED') {
        if (floorId !== undefined) this.cancelFloorWork(new Set([floorId]));
      } else { this.cancelActiveJobs(); this.observer.reset(); }
      this.cancelAllRecalls();
      this.logger.log('info', 'runtime', '宿主聊天事件', { event, floorId, chatId: this.host.chatId });
      if (event === 'CHAT_DELETED') {
        const deletedChatId = this.loadedChatId ?? chatId;
        if (deletedChatId) this.clearSwipeDeletes(deletedChatId);
      }
      if (event === 'CHAT_CHANGED' || event === 'CHAT_DELETED') this.clearLoadedChat();
      if (event === 'MESSAGE_DELETED' && this.generationType === 'regenerate') this.regenerationRemoved = true;
      this.clearStagePrompt();
      this.host.setMemoryPrompt('', this.state.settings);
      syncManagedTruncationRegex(this.host, this.state.settings, this.host.chat, { generationType: this.regenerationRemoved ? undefined : this.generationType, logger: this.logger, toolsSupported: this.host.toolCallingSupported });
      if (deleted && floorId !== undefined && chatId) {
        const floor = floorId;
        const key = `${chatId}::${floor}`, deletion = { first: deletedSwipeId ?? 0 };
        const pendingDeletes = this.pendingSwipeDeletes.get(key) ?? new Set<{ first: number }>();
        if (swipeDeleted) this.pendingSwipeDeletes.set(key, pendingDeletes.add(deletion));
        // Deletions must not wait for a queued editor operation that they just invalidated.
        const invalidate = async () => {
          if (!swipeDeleted) {
            await this.storage.invalidateDeltasFromFloor(chatId, floor, preDeleteProseHashes);
            this.clearSwipeDeletes(chatId, floor, false);
            return;
          }
          if (this.pendingSwipeDeletes.get(key) !== pendingDeletes) return;
          const { first } = deletion;
          try {
            await this.storage.invalidateSwipesFromIndex(chatId, floor, deletedSwipeId);
            const failed = this.failedSwipeDeletes.get(key);
            if (failed !== undefined && first <= failed) this.failedSwipeDeletes.delete(key);
          } catch (error) {
            if (this.pendingSwipeDeletes.get(key) === pendingDeletes) {
              const failed = this.failedSwipeDeletes.get(key);
              this.failedSwipeDeletes.set(key, failed === undefined ? first : Math.min(failed, first));
            }
            this.reportError(error);
          } finally {
            pendingDeletes.delete(deletion);
            if (!pendingDeletes.size && this.pendingSwipeDeletes.get(key) === pendingDeletes) this.pendingSwipeDeletes.delete(key);
          }
        };
        const pending = this.deletionWrites ? this.deletionWrites.then(invalidate, invalidate) : invalidate();
        this.deletionWrites = pending;
        void this.refresh().catch(error => this.reportError(error)).finally(() => {
          if (this.deletionWrites === pending) this.deletionWrites = undefined;
        });
      } else void this.refresh().catch(error => this.reportError(error));
    };
    for (const event of ['CHAT_CHANGED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'CHAT_DELETED']) this.unsubscribe.push(this.host.on(event, (...args) => reload(event, args)));
    this.unsubscribe.push(this.host.on('GROUP_MEMBER_DRAFTED', (...args) => {
      let draftedSpeakerName: string | null = null;
      for (const arg of args) {
        const member = typeof arg === 'number' && Number.isSafeInteger(arg) && arg >= 0
          ? this.host.getContext()?.characters?.[arg] : arg;
        const names = member && typeof member === 'object'
          ? [(member as { name?: unknown }).name, (member as { ch_name?: unknown }).ch_name] : [member];
        const name = names.find((value): value is string => typeof value === 'string' && !!value.trim());
        if (name) { draftedSpeakerName = name.trim(); break; }
      }
      const unresolved = draftedSpeakerName === null && args.some(arg => arg != null);
      if (draftedSpeakerName !== this.state.draftedSpeakerName || unresolved !== this.unresolvedGroupDraft) {
        this.unresolvedGroupDraft = unresolved;
        this.cancelAllRecalls();
        this.clearMemoryPrompt();
        this.setState({ draftedSpeakerName, lastRecall: null });
      }
    }));
    this.unsubscribe.push(this.host.on('GENERATION_AFTER_COMMANDS', type => {
      this.generationType = typeof type === 'string' ? type : undefined;
      this.regenerationRemoved = false;
      syncManagedTruncationRegex(this.host, this.state.settings, this.host.chat, { generationType: this.generationType, logger: this.logger, toolsSupported: this.host.toolCallingSupported });
    }));
    for (const event of ['GENERATION_ENDED', 'GENERATION_STOPPED']) this.unsubscribe.push(this.host.on(event, () => {
      this.cancelRecallLane('generation');
      this.generationType = undefined; this.regenerationRemoved = false; this.unresolvedGroupDraft = false;
      if (this.state.draftedSpeakerName !== null) this.setState({ draftedSpeakerName: null });
      syncManagedTruncationRegex(this.host, this.state.settings, this.host.chat, { logger: this.logger, toolsSupported: this.host.toolCallingSupported });
    }));
    if (typeof window !== 'undefined') {
      const disable = () => { this.unloading = true; this.cancelSimulationJob(); this.host.clearAllPrompts(this.state.settings); disableManagedTruncationRegex(this.host); };
      window.addEventListener('pagehide', disable); window.addEventListener('beforeunload', disable);
      this.unsubscribe.push(() => { window.removeEventListener('pagehide', disable); window.removeEventListener('beforeunload', disable); });
    }
    for (const event of ['MESSAGE_RECEIVED', 'MESSAGE_SENT']) this.unsubscribe.push(this.host.on(event, (...args) => {
      const previous = this.state.settings.trigger.mode === 'auto_previous';
      void this.onMessage(event, args).catch(error => {
        if (previous && error instanceof DOMException && error.name === 'AbortError') return;
        this.reportError(error);
      });
    }));
    try {
      await this.host.ensureAccountResolved();
      if (this.disposed || this.unloading) return;
      await this.syncTruncationRegexNow(); await this.refresh();
    }
    catch (error) { this.reportError(error); }
    if (!this.disposed) this.setState({ initialized: true });
  }
  private clearSwipeDeletes(chatId: string, fromFloor = 0, includePending = true): void {
    const prefix = `${chatId}::`;
    for (const records of includePending ? [this.failedSwipeDeletes, this.pendingSwipeDeletes] : [this.failedSwipeDeletes]) {
      for (const key of records.keys()) {
        if (key.startsWith(prefix) && Number(key.slice(prefix.length)) >= fromFloor) records.delete(key);
      }
    }
  }
  private async retrySwipeDeletes(chatId: string): Promise<void> {
    const prefix = `${chatId}::`;
    for (const [key, minSwipeId] of [...this.failedSwipeDeletes]) {
      if (!key.startsWith(prefix)) continue;
      const floorId = Number(key.slice(prefix.length));
      if (!Number.isSafeInteger(floorId)) continue;
      try {
        await this.storage.invalidateSwipesFromIndex(chatId, floorId, minSwipeId);
        if (this.failedSwipeDeletes.get(key) === minSwipeId) this.failedSwipeDeletes.delete(key);
      } catch (error) {
        this.logger.log('warn', 'storage', '重试清理 Swipe 失败，继续隔离旧记忆', error);
      }
    }
  }
  private guardsSwipe(chatId: string, floorId: number, swipeId: number): boolean {
    const key = `${chatId}::${floorId}`;
    for (const pending of this.pendingSwipeDeletes.get(key) ?? []) if (swipeId >= pending.first) return true;
    const failed = this.failedSwipeDeletes.get(key);
    return failed !== undefined && swipeId >= failed;
  }
  private clearLoadedChat(): void {
    this.lastGenerationRecall = null;
    this.unresolvedGroupDraft = false;
    this.cancelOverrideWrites();
    this.cancelSimulationJob();
    this.simulationLedger = null; this.simRevision++; this.projectionVersion++;
    this.batchCancelGeneration++;
    this.pendingAutoChapterCheck = false;
    this.cancelChapterCompaction();
    this.refreshRevision++; this.publishedRefreshRevision = this.refreshRevision; this.refreshFailure = undefined; this.cancelAllRecalls();
    this.deltas = []; this.trackedChatMessages = []; this.overrides = createEmptyManualOverrides(); this.loadedChatId = null; this.historicalGraphCache.clear(); this.graphRevision++; this.lastGraphContentKey = '';
    this.refreshedSwipes = []; this.branchSignature = '';
    this.chapterEmbeddingHashes.clear();
    this.setState({ chatId: null, mvuDetected: false, projectedGraph: null, projectedSimulation: null, lastSimulationInjection: null,
      projectedCovenants: null, lastStageBriefing: null, continuityAlerts: [], draftedSpeakerName: null,
      lastTensionPreview: null, chapters: [], chronicle: [], truncationPlan: null, lastRecall: null });
  }
  clearMemoryPrompt(): void {
    this.clearSimulationPrompt();
    this.clearStagePrompt();
    this.host.setMemoryPrompt('', this.state.settings);
  }
  private strictDraftUnavailable(): boolean {
    const { covenant } = this.state.settings;
    return this.unresolvedGroupDraft && covenant.epistemicGuardMode === 'strict' && isCovenantStageEnabledForChat(covenant, this.host.chatId);
  }
  private clearStagePrompt(): void {
    this.stagePreviewRevision++;
    this.host.setStagePrompt('', this.state.settings);
    if (this.state.lastStageBriefing) this.setState({ lastStageBriefing: null });
  }
  private clearSimulationPrompt(): void {
    this.simulationInjectionRevision++;
    this.host.setSimulationPrompt('', this.state.settings);
    this.setState({ lastSimulationInjection: null });
  }
  private truncationPlan(generationType?: string, chatCopy?: ReadonlyArray<ChatMessage>): TruncationPlan {
    return computeTruncationPlan(this.host.chat, this.state.settings, { generationType, chatCopy, toolsSupported: this.host.toolCallingSupported, regexActive: this.host.isManagedRegexActive(MANAGED_TRUNCATION_REGEX_ID) });
  }
  getState(): MemoGraphRuntimeState { return this.state; }
  private rememberSnapshot(snapshot: TurnSnapshot, turn: PreparedTurn) {
    const { perspective, asOfFloor, effectiveMaxFloor } = turn.turnContext;
    this.snapshotOrigins.set(snapshot, { branchSignature: turn.branchSignature, planSignature: turn.planSignature,
      fromFloor: turn.initialIntent.timeConstraint?.fromFloor, asOfFloor, effectiveMaxFloor,
      perspective: { mode: perspective.mode, entityIds: perspective.entityIds?.slice() } });
  }
  private currentSnapshot<T extends TurnSnapshot>(snapshot: T | null | undefined, turn?: PreparedTurn): T | null {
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
  private recallChapters(plan: TruncationPlan) {
    const far = new Set(plan.farTruncatedFloorIds), hidden = new Set(plan.hiddenFloorIds);
    return this.state.chapters.filter(chapter => {
      if (chapter.status !== 'ok' || chapter.chatId !== this.state.chatId || chapter.floorEnd >= plan.totalFloors) return false;
      for (let f = chapter.floorStart; f <= chapter.floorEnd; f++) if (hidden.has(f) || !far.has(f)) return false;
      return true;
    });
  }
  /** Internal projection access only. No storage reads, generation lanes or prompt delivery. */
  openApiReader(onDispose: () => void) {
    if (!this.disposed) this.unsubscribe.push(onDispose);
    return {
      disposed: () => this.disposed,
      strictDraftUnavailable: () => this.strictDraftUnavailable(),
      branchSignature: () => this.branchSignature,
      lastRecall: (turn?: PreparedTurn) => this.currentSnapshot(this.state.lastRecall, turn),
      lastStage: () => this.currentSnapshot(this.state.lastStageBriefing),
      recallChapters: (plan: TruncationPlan) => this.recallChapters(plan),
      userName: () => this.host.userName,
      currentChat: () => {
        const chat = this.host.chat;
        return this.host.chatId === this.state.chatId && chat.length === this.state.chronicle.length
          && this.state.chronicle.every((item, index) => item.swipeId === (chat[index].swipe_id ?? 0)
            && item.rawText === chat[index].mes && item.speaker === (chat[index].name ?? '') && item.isHidden === !!chat[index].is_system);
      },
      vectors: (graph: ProjectedGraph) => this.residentVectors.get(graph),
      turn: (graph: ProjectedGraph, plan: TruncationPlan, query?: string, perspective?: RecallPerspective) =>
        this.prepareTurn(graph, plan, query, { perspective }),
      world: (graph: ProjectedGraph) => graph === this.state.projectedGraph ? this.state.projectedSimulation
        : this.simulationLedger && this.projectWorld(graph, this.simulationLedger),
      covenants: (graph: ProjectedGraph) => {
        const live = this.state.projectedCovenants;
        return !live || graph === this.state.projectedGraph ? live : projectCovenants({
          graph, deltas: this.deltas, manualOverrides: live.manualOverrides, ...this.covenantContext(),
        });
      },
      diffReady: (floorId: number) => {
        if (this.deletionWrites) return false;
        const message = this.host.chat[floorId], saved = this.refreshedSwipes[floorId];
        if (!message || !saved) return !message && !saved;
        const current = swipeTexts(message);
        return saved.length === current.length && saved.every((text, index) => text === current[index]);
      },
      diff: (floorId: number) => {
        const message = this.host.chat[floorId], { chatId, projectedCovenants, settings } = this.state;
        if (!chatId || !message) return null;
        const context = this.covenantContext();
        return computeSwipeBranchDiff({ chatId, floorId, activeFloorSwipes: this.branchPath(),
          currentPairedUserProseHashes: this.pairedUserHashes(this.host.chat, context),
          swipes: swipeTexts(message).map(text => this.previewTagCleaning(text).cleanedProse),
          deltas: this.deltas, manualOverrides: this.overrides, ...context,
          simDeltas: this.simulationLedger?.deltas, manualSimOverrides: this.simulationLedger?.overrides,
          manualCovenantOverrides: projectedCovenants?.manualOverrides, simulationSettings: settings.simulation });
      },
    };
  }
  subscribe(listener: (state: MemoGraphRuntimeState) => void): () => void { this.listeners.add(listener); listener(this.state); return () => this.listeners.delete(listener); }
  private setState(patch: Partial<MemoGraphRuntimeState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }
  private toast(level: MemoToast['level'], message: string): void {
    message = redactText(message);
    this.setState({ toasts: [...this.state.toasts.slice(-7), { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, level, message, createdAt: Date.now() }] });
  }
  reportError(error: unknown): void { this.clearSimulationPrompt(); this.toast('error', String(redact(error instanceof Error ? error.message : String(error)))); this.logger.log('error', 'runtime', '运行失败', error); }
  clearDevLogs(): void { this.logger.clear(); }
  exportDevLogsText(): string { return this.logger.exportText(); }
  exportDevLogsJson(): string { return this.logger.exportJson(); }
  openWorkbench(target?: WorkbenchTab | WorkbenchDomain): void {
    if (target === 'memory' || target === 'simulation' || target === 'general') this.setActiveDomain(target);
    else if (target) this.setActiveTab(target);
    this.setState({ workbenchOpen: true });
    if (!this.disposed && this.state.initialized) {
      const generation = this.activeGeneration;
      void (generation?.chatId === this.host.chatId ? generation.refreshPromise : this.refresh().catch(error => this.reportError(error)));
    }
  }
  closeWorkbench(): void { this.setState({ workbenchOpen: false }); }
  setActiveTab(activeTab: WorkbenchTab): void {
    this.setState({ activeTab, activeDomain: activeTab === 'atelier' ? 'general' : 'memory', ...(activeTab !== 'atelier' ? { memoryTab: activeTab } : {}) });
  }
  setActiveDomain(activeDomain: WorkbenchDomain): void {
    this.setState({ activeDomain, ...(activeDomain === 'general' ? { activeTab: 'atelier' } : activeDomain === 'memory' && this.state.memoryTab !== 'rules' ? { activeTab: this.state.memoryTab } : {}) });
  }
  setMemoryTab(memoryTab: MemorySubTab): void {
    this.setState({ memoryTab, activeDomain: 'memory', ...(memoryTab !== 'rules' ? { activeTab: memoryTab } : {}) });
  }
  setSimulationTab(simulationTab: SimulationSubTab): void { this.setState({ simulationTab, activeDomain: 'simulation' }); }
  setGeneralTab(generalTab: GeneralSubTab): void { this.setState({ generalTab, activeDomain: 'general', activeTab: 'atelier' }); }
  dismissToast(id: string): void { this.setState({ toasts: this.state.toasts.filter(toast => toast.id !== id) }); }
  private registerPresetSecrets(settings: MemoGraphSettings): void { registerSecrets([...settings.llmPresets, ...settings.embeddingPresets, ...settings.rerankPresets].map(preset => preset.apiKey)); }
  private persistLightSettings(settings: MemoGraphSettings): void {
    this.host.extensionSettings.chronoweave = this.host.extensionSettings.memograph = settings;
    this.host.saveSettings();
    this.setState({ settings });
    this.logger.configure(settings.developer);
  }
  async updateSettings(updater: (prev: MemoGraphSettings) => MemoGraphSettings): Promise<void> {
    const updated = updater(structuredClone(this.state.settings));
    const defaults = createDefaultSettings();
    const settings = { ...updated, covenant: normalizeCovenantStageSettings(updated.covenant), simulation: normalizeSimulationSettings(updated.simulation), quickButtons: normalizeQuickButtons(updated.quickButtons), llmGuard: normalizeLlmGuardConfig(updated.llmGuard), compaction: normalizeCompaction(updated.compaction), rerankPresets: updated.rerankPresets ?? [], tagCleanPresets: Array.isArray(updated.tagCleanPresets) ? updated.tagCleanPresets : [], retrieval: normalizeRetrieval(updated.retrieval), trigger: normalizeTriggerSettings(updated.trigger), developer: { ...defaults.developer, ...updated.developer }, compatibility: { ...defaults.compatibility, ...updated.compatibility } };
    this.registerPresetSecrets(settings);
    if (!Number.isFinite(settings.budget.totalTokens) || settings.budget.totalTokens < 0 || !Number.isFinite(settings.truncation.keepRecentFloors) || settings.truncation.keepRecentFloors < 0) throw new Error('Token 预算和保留楼层必须为非负数');
    for (const preset of settings.rerankPresets) if (!Number.isFinite(preset.topN) || preset.topN < 1 || !Number.isFinite(preset.scoreThreshold) || preset.scoreThreshold < 0 || preset.scoreThreshold > 1) throw new Error('Rerank topN 必须 >= 1，scoreThreshold 必须在 0..1 之间');
    // An unchanged update also serves as an explicit host refresh.
    if (runtimeSettingsKey(settings) === runtimeSettingsKey(this.state.settings)
      && canonicalJson(settings) !== canonicalJson(this.state.settings)) {
      const startDebugging = settings.developer.debugLogging && !this.state.settings.developer.debugLogging;
      this.persistLightSettings(settings);
      // Surface current storage errors in newly enabled logs without interrupting a generation.
      if (startDebugging && !this.activeGeneration) await this.refresh();
      return;
    }
    this.cancelChapterCompaction(); this.cancelActiveJobs(); this.cancelSimulationJob(); this.cancelAllRecalls(); this.historicalGraphCache.clear();
    if (!settings.compaction.autoChapterEnabled) this.pendingAutoChapterCheck = false;
    this.host.extensionSettings.chronoweave = this.host.extensionSettings.memograph = settings;
    this.host.saveSettings();
    this.clearStagePrompt();
    this.host.setMemoryPrompt('', settings);
    this.setState({ settings, lastRecall: null });
    this.logger.configure(settings.developer);
    await this.syncTruncationRegexNow(); await this.refresh();
  }
  saveLlmPreset(preset: LlmApiPreset): Promise<void> { return this.updateSettings(settings => ({ ...settings, llmPresets: [...settings.llmPresets.filter(p => p.id !== preset.id), preset] })); }
  deleteLlmPreset(presetId: string): Promise<void> { return this.updateSettings(settings => ({ ...settings, llmPresets: settings.llmPresets.filter(p => p.id !== presetId), activeExtractPresetId: settings.activeExtractPresetId === presetId ? null : settings.activeExtractPresetId, simulation: { ...settings.simulation, presetId: settings.simulation.presetId === presetId ? null : settings.simulation.presetId }, retrieval: { ...settings.retrieval, decisionPresetId: settings.retrieval.decisionPresetId === presetId ? null : settings.retrieval.decisionPresetId, queryRewritePresetId: settings.retrieval.queryRewritePresetId === presetId ? null : settings.retrieval.queryRewritePresetId } })); }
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
  async applyTagCleanPreset(preset: TagCleanPreset, scope: 'global' | 'character' = 'global'): Promise<void> {
    const characterKey = scope === 'character' ? this.host.characterKey : null;
    const rules = structuredClone(preset.rules);
    await this.updateSettings(settings => ({
      ...settings,
      ...(characterKey
        ? { characterRuleOverrides: { ...settings.characterRuleOverrides, [characterKey]: rules } }
        : { tagRules: rules, compatibility: { ...settings.compatibility, stripInvisibleChars: preset.stripInvisibleChars } }),
    }));
  }
  saveTagCleanPreset(preset: TagCleanPreset): Promise<void> {
    const saved = { ...structuredClone(preset), builtIn: false };
    return this.persistTagCleanPresets([...this.state.settings.tagCleanPresets.filter(value => value.id !== saved.id), saved]);
  }
  deleteTagCleanPreset(presetId: string): Promise<void> {
    return this.persistTagCleanPresets(this.state.settings.tagCleanPresets.filter(preset => preset.id !== presetId));
  }
  private async persistTagCleanPresets(presets: TagCleanPreset[]): Promise<void> {
    const nextSettings = structuredClone(this.state.settings);
    nextSettings.tagCleanPresets = structuredClone(presets);
    this.host.extensionSettings.chronoweave = this.host.extensionSettings.memograph = nextSettings;
    this.host.saveSettings();
    this.setState({ settings: nextSettings });
  }
  getInkframeTagCleanSyncStatus(): { available: boolean; mode: 'bridge' | 'settings' | 'none' } {
    return detectInkframePeer(this.host.extensionSettings);
  }
  private exportTagCleanRules(scope?: 'global' | 'character'): TagCleanSyncPayload {
    const rules = scope === 'global' ? this.state.settings.tagRules : this.getEffectiveTagRules();
    return { version: 1, source: 'chronoweave', updatedAt: Date.now(), stripInvisibleChars: this.state.settings.compatibility.stripInvisibleChars, rules: toSharedTagCleanRules(rules) };
  }
  private async importTagCleanRules(payload: TagCleanSyncPayload, scope: 'global' | 'character'): Promise<number> {
    if (payload?.version !== 1 || !['inkframe', 'chronoweave'].includes(payload.source) || typeof payload.updatedAt !== 'number' || !Number.isFinite(payload.updatedAt) || !Array.isArray(payload.rules) || typeof payload.stripInvisibleChars !== 'boolean') throw new Error('不支持的标签清洗同步数据');
    const characterKey = scope === 'character' ? this.host.characterKey : null;
    const existingRules = characterKey ? this.getEffectiveTagRules() : this.state.settings.tagRules;
    const rules = fromSharedTagCleanRules(payload.rules, existingRules);
    await this.applyTagCleanPreset({ id: 'sync', name: 'Inkframe 同步', stripInvisibleChars: payload.stripInvisibleChars, rules }, scope);
    return rules.length;
  }
  async pullTagCleanRulesFromInkframe(scope: 'global' | 'character' = 'global'): Promise<{ count: number; mode: 'bridge' | 'settings' }> {
    const { mode } = this.getInkframeTagCleanSyncStatus();
    if (mode === 'none') throw new Error('未检测到 Inkframe，请先启用 Inkframe');
    const payload = mode === 'bridge' ? getTagCleanBridge()!.inkframe!.exportRules() : readInkframeFallbackRules(this.host.extensionSettings);
    if (!payload) throw new Error('Inkframe 尚无可同步的标签清洗规则');
    const count = await this.importTagCleanRules(payload, scope);
    this.toast('success', `已从 Inkframe 同步 ${count} 条标签清洗规则`);
    return { count, mode };
  }
  async pushTagCleanRulesToInkframe(scope: 'global' | 'character' = 'global'): Promise<{ count: number; mode: 'bridge' | 'settings' }> {
    const { mode } = this.getInkframeTagCleanSyncStatus();
    if (mode === 'none') throw new Error('未检测到 Inkframe，请先启用 Inkframe');
    const payload = this.exportTagCleanRules(scope);
    const count = mode === 'bridge'
      ? (await getTagCleanBridge()!.inkframe!.importRules(payload)).count
      : writeInkframeFallbackRules(this.host.extensionSettings, payload);
    if (mode === 'settings') this.host.saveSettings();
    this.toast('success', `已向 Inkframe 同步 ${count} 条标签清洗规则`);
    return { count, mode };
  }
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
      if (this.deletionWrites) await this.deletionWrites;
      if (revision !== this.refreshRevision || chatId !== this.host.chatId || this.disposed) return;
      if (!chatId) { if (this.host.accountError) this.reportError(new Error(this.host.accountError)); this.clearLoadedChat(); this.setState({ chatId: null, characterKey: this.host.characterKey, characterName: this.host.characterName, projectedGraph: null, chronicle: [], truncationPlan: null, lastRecall: null, mvuDetected: false }); return; }
      if (this.failedSwipeDeletes.size) {
        const retry = this.deletionWrites = this.retrySwipeDeletes(chatId);
        try { await retry; }
        finally { if (this.deletionWrites === retry) this.deletionWrites = undefined; }
        if (revision !== this.refreshRevision || chatId !== this.host.chatId || this.disposed) return;
      }
      const chat = [...this.host.chat];
      const refreshedSwipes = chat.map(message => swipeTexts(message).slice());
      const [deltas, overrides, chapters, snapshots] = await Promise.all([
        this.storage.getDeltas(chatId, { includeEmbeddings: false }), this.storage.getOverrides(chatId), this.storage.getChapters(chatId),
        Promise.all(chat.map((message, floorId) => readMvuSnapshot(floorId, message, this.logger))),
      ]);
      let covenantOverrides;
      try { covenantOverrides = await this.storage.loadCovenantOverrides(chatId); }
      catch (error) {
        this.logger.log('warn', 'covenant', '默契覆盖读取失败，本次刷新暂停默契投影', error);
      }
      let simulation: SimulationExportSlice | null = null;
      try { simulation = await this.storage.loadSimulation(chatId); }
      catch (error) {
        if (revision === this.refreshRevision && chatId === this.host.chatId && !this.disposed) {
          this.logger.log('error', 'simulation', '推演账本读取失败', error);
          this.simulationLedger = null; this.simRevision++; this.projectionVersion++;
          this.setState({ projectedSimulation: null });
          this.clearSimulationPrompt();
        }
      }
      if (revision !== this.refreshRevision || chatId !== this.host.chatId || this.disposed) return;
      const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
      const { checkedDeltas, activeDeltas, liveProseHashes, branchProseHashes } = this.branchSnapshot({ deltas, chat });
      const plan = this.truncationPlan();
      const hiddenFloorIds = new Set(plan.hiddenFloorIds);
      const activeFloorSwipes = chat.map((message, floorId) => ({ floorId, swipeId: message.swipe_id ?? 0 }));
      const context = this.covenantContext(chat);
      const projection = { currentProseHashes: liveProseHashes, branchProseHashes, hiddenFloorIds,
        currentPairedUserProseHashes: this.pairedUserHashes(chat, context) };
      const projectedGraph = projectGraph(chatId, activeFloorSwipes, checkedDeltas, overrides, projection);
      const projectedCovenants = covenantOverrides ? projectCovenants({ chatId, activeFloorSwipes, activeProseHashes: branchProseHashes,
        deltas: checkedDeltas, graph: projectedGraph, manualOverrides: covenantOverrides, ...context }) : null;
      const projectedSimulation = simulation ? this.projectWorld(projectedGraph, simulation) : null;
      const chronicle = chat.map((message, floorId) => {
        const delta = activeDeltas.get(floorId);
        const clock = projectedGraph.timeline?.floorClocks.get(floorId);
        const timeKey = `${floorId}:${message.swipe_id ?? 0}`;
        return { storyClock: clock?.spanLabel ?? clock?.label, timeMark: clock?.mark, extractedTimeMark: delta?.timeMark, timeMarkOverridden: Object.hasOwn(overrides.floorTimeMarks ?? {}, timeKey), floorId, swipeId: message.swipe_id ?? 0, role: message.is_user ? 'user' as const : 'assistant' as const, speaker: message.name ?? '', previewText: this.cachedProse(message, rules, rulesKey).cleanedProse.slice(0, 150), rawText: message.mes, isHidden: !!message.is_system, zone: hiddenFloorIds.has(floorId) ? 'hidden' as const : plan.sentFloorIds.includes(floorId) ? 'active' as const : plan.bridgeFloorIds.includes(floorId) ? 'bridge' as const : 'far' as const, status: effectiveFloorDeltaStatus(delta), errorMessage: delta?.errorMessage, entityCount: delta?.upsertEntities.length ?? 0, eventCount: delta?.upsertEvents.length ?? 0, edgeCount: delta?.upsertEdges.length ?? 0, hasMvuData: snapshots[floorId].valid, mvuChangedSinceExtract: false };
      });
      let lastRecall = this.state.chatId === chatId ? this.state.lastRecall : await this.storage.getLatestRecall(chatId);
      const generationRecall = this.lastGenerationRecall?.chatId === chatId ? this.lastGenerationRecall
        : await this.storage.getLatestGenerationRecall(chatId);
      if (revision !== this.refreshRevision || chatId !== this.host.chatId || this.disposed) return;
      const trackedFloors = new Set(Array.from({ length: Math.min(12, chat.length) }, (_, index) => Math.max(0, chat.length - 12) + index));
      const firstMvuFloor = snapshots.findIndex(snapshot => snapshot.valid);
      if (firstMvuFloor >= 0) this.observer.trackHistoricalBaseline(chatId, firstMvuFloor, snapshots[firstMvuFloor], chat[firstMvuFloor]);
      for (const job of this.jobs.values()) if (job.chatId === chatId) trackedFloors.add(job.floorId);
      for (const floorId of trackedFloors) if (chat[floorId]) await this.observer.track(chatId, floorId, chat[floorId].swipe_id ?? 0, snapshots[floorId], chat[floorId], floorId < chat.length - 12);
      if (revision !== this.refreshRevision || chatId !== this.host.chatId || this.disposed) return;
      if (this.loadedChatId !== chatId) this.logger.log('info', 'runtime', '聊天已加载', { chatId, floors: chat.length, deltas: checkedDeltas.length });
      this.deltas = checkedDeltas; this.overrides = overrides;
      const refreshedChapters = refreshChapterStatuses(chapters, activeFloorSwipes, checkedDeltas, overrides, projection);
      if (lastRecall?.activatedChapterIds?.some(id => !refreshedChapters.some(chapter => chapter.id === id))
        || lastRecall?.seedScores.some(score => score.nodeType === 'chapter' && !refreshedChapters.some(chapter => chapter.id === score.nodeId))) lastRecall = null;
      if (generationRecall && this.lastGenerationRecall?.chatId !== chatId) this.lastGenerationRecall = generationRecall;
      this.chapterEmbeddingHashes.clear();
      const chapterVectors = new Map<string, ArrayLike<number>>();
      for (const chapter of refreshedChapters) {
        if (chapter.embedding === undefined) continue;
        const values = new Float32Array(chapter.embedding.map(value => value === 0 ? 0 : value));
        chapterVectors.set(chapter.id, values);
        const bytes = new Uint8Array(values.buffer);
        let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
        for (let index = 0; index < bytes.length; index++) {
          h1 = Math.imul(h1 ^ bytes[index], 0x01000193);
          h2 = Math.imul(h2 ^ bytes[index], 0x85ebca6b);
          if (index % 4 === 3) { h1 ^= h1 >>> 16; h2 ^= h2 >>> 16; }
        }
        this.chapterEmbeddingHashes.set(chapter.id, `${values.length}:${h1 >>> 0}:${h2 >>> 0}`);
      }
      this.residentVectors.set(projectedGraph, chapterVectors);
      const nextContentKey = this.computeDeltaOverrideContentKey(chatId, refreshedChapters);
      if (nextContentKey !== this.lastGraphContentKey) {
        this.graphContentVersion++;
        this.lastGraphContentKey = nextContentKey;
        this.historicalGraphCache.clear();
      }
      this.loadedChatId = chatId; this.trackedChatMessages = chat;
      this.refreshedSwipes = refreshedSwipes;
      this.branchSignature = branchSignatureFor(projectedGraph, hiddenFloorIds);
      this.simulationLedger = simulation; this.projectionVersion++;
      this.setState({ chatId, characterKey: this.host.characterKey, characterName: this.host.characterName, projectedGraph, projectedSimulation,
        projectedCovenants, continuityAlerts: projectedCovenants?.alerts ?? [],
        chapters: refreshedChapters.map(({ embedding: _embedding, ...chapter }) => chapter),
        chronicle, truncationPlan: plan, lastRecall, mvuDetected: snapshots.some(snapshot => snapshot.detected) });
      if (!projectedCovenants) this.clearStagePrompt();
      const { settings, lastSimulationInjection } = this.state;
      if (!this.state.initialized || !settings.enabled || !projectedSimulation
        || (lastSimulationInjection?.promptText && !this.activeGeneration
          && !this.encodeWorld(this.prepareTurn(projectedGraph, plan), settings.simulation.injectTokenBudget)?.promptText)) this.clearSimulationPrompt();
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
    const eventFloorId = args.find(arg => typeof arg === 'number') as number | undefined ?? this.host.chat.length - 1;
    const chatId = this.host.chatId, mode = settings.trigger.mode;
    if (!settings.enabled || !isAutoTriggerMode(mode) || !chatId
      || (mode === 'auto_async' && event === 'MESSAGE_SENT' && !settings.trigger.extractUserFloors)) { await this.refresh(); return; }
    // Bind cancellation to the target before settling. Never retarget an old event after an edit or deletion.
    const floorId = mode === 'auto_previous' ? resolveAutoPreviousTargetFloor(eventFloorId, this.host.chat, settings) : eventFloorId;
    const message = floorId === null ? undefined : this.host.chat[floorId];
    if (floorId === null || !message) { await this.refresh(); return; }
    const swipeId = message.swipe_id ?? 0, text = message.mes;
    const isTargetCurrent = () => !this.disposed && chatId === this.host.chatId && this.host.chat[floorId] === message
      && (message.swipe_id ?? 0) === swipeId && this.state.settings.enabled && this.state.settings.trigger.mode === mode
      && (mode !== 'auto_previous' || (message.mes === text && isFloorAutoExtractable(floorId, message, this.state.settings)));
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined, release: (() => void) | undefined;
    const pending = { chatId, floorId, cancel: () => { cancelled = true; clearTimeout(timer); release?.(); } };
    this.settleTimers.add(pending);
    try {
      if (event === 'MESSAGE_RECEIVED' && settings.compatibility.settleDelayMs > 0) {
        await new Promise<void>(resolve => { release = resolve; timer = setTimeout(resolve, settings.compatibility.settleDelayMs); });
      }
      if (cancelled) return;
      await this.refresh();
      if (cancelled || !isTargetCurrent()) return;
      this.settleTimers.delete(pending);
      if (mode === 'auto_previous') {
        if (resolveAutoPreviousTargetFloor(eventFloorId, this.host.chat, this.state.settings) !== floorId) return;
        const id = `${chatId}::${floorId}::${swipeId}`;
        if (isFloorDeltaValid(this.deltaForMessage(id, message))) return;
        const existing = this.jobs.get(id);
        if (existing?.message === message) { existing.independent = true; return; }
        await this.extractFloor(floorId, { isPreviousTargetCurrent: isTargetCurrent });
      } else await this.extractFloor(floorId);
    } finally { clearTimeout(timer); this.settleTimers.delete(pending); }
  }
  private deltaForMessage(id: string, message: ChatMessage): FloorDelta | undefined {
    return this.deltas.find(delta => delta.key === id && this.matchesSwipeProse(message, delta));
  }
  private publishJobs(): void {
    const current = this.currentJob;
    const activeJobs = this.queue.map(job => job.info);
    if (current && this.jobs.get(current.id) === current) activeJobs.unshift(current.info);
    this.setState({ activeJobs });
  }
  private stopFollowingJobs(stopped: Job): void {
    // A batch can still be refreshing or join while the same failure is being persisted.
    const stop = stopped.stop ??= { floorId: stopped.floorId, notified: new Set<number>() };
    for (const batch of this.preparingBatches) {
      if (batch.chatId === stopped.chatId && batch.start <= stop.floorId && stop.floorId <= batch.end) batch.stop ??= stop;
    }
    if (!stopped.batches.size) return;
    for (const batch of stopped.batches) batch.stop ??= stop;
    // A shared job can still be needed by an independent request or a different batch.
    this.queue = this.queue.filter(job => {
      if (job.chatId !== stopped.chatId || job.floorId <= stopped.floorId) return true;
      for (const batch of stopped.batches) job.batches.delete(batch);
      if (job.independent || job.batches.size) return true;
      this.jobs.delete(job.id);
      job.reject(new DOMException('前楼抽取未完成，补抽已停止', 'AbortError'));
      return false;
    });
  }
  private cancelFloorWork(floors: ReadonlySet<number>): void {
    for (const batch of this.preparingBatches) {
      if (batch.chatId !== this.host.chatId) continue;
      for (const floorId of floors) {
        if (batch.start <= floorId && floorId <= batch.end) { batch.aborted = true; break; }
      }
    }
    for (const pending of this.settleTimers) if (pending.chatId === this.host.chatId && floors.has(pending.floorId)) { pending.cancel(); this.settleTimers.delete(pending); }
    const matches = (job: Job) => job.chatId === this.host.chatId && floors.has(job.floorId);
    if (this.currentJob && matches(this.currentJob)) {
      this.stopFollowingJobs(this.currentJob);
      this.currentAbort?.abort(new DOMException('正文已编辑', 'AbortError'));
      if (this.jobs.get(this.currentJob.id) === this.currentJob) this.jobs.delete(this.currentJob.id);
    }
    for (const job of this.queue.filter(matches)) {
      this.stopFollowingJobs(job);
      this.jobs.delete(job.id);
      job.reject(new DOMException('正文已编辑', 'AbortError'));
    }
    this.queue = this.queue.filter(job => !matches(job));
    if (this.host.chatId) this.observer.cancelFloors(this.host.chatId, floors);
    this.publishJobs();
  }
  extractFloor(floorId: number, options: { force?: boolean; isPreviousTargetCurrent?: () => boolean } = {}): Promise<void> {
    return this.enqueueFloor(floorId, options);
  }
  private enqueueFloor(floorId: number, options: { force?: boolean; isPreviousTargetCurrent?: () => boolean }, batch?: ExtractionBatch): Promise<void> {
    const chatId = this.host.chatId;
    const message = this.host.chat[floorId];
    if (this.disposed || !this.state.settings.enabled) return Promise.reject(new Error('ChronoWeave 已禁用'));
    if (!chatId || !message || !Number.isInteger(floorId) || floorId < 0) return Promise.reject(new Error(this.host.accountError ?? '没有可抽取的聊天楼层'));
    if (floorId === 0 && !this.state.settings.truncation.includeFloor0InGraph) return Promise.resolve();
    if (message.is_user && message.is_system) return Promise.resolve();
    const swipeId = message.swipe_id ?? 0;
    const id = `${chatId}::${floorId}::${swipeId}`;
    const previous = this.jobs.get(id);
    if (previous?.message === message) {
      if (batch) previous.batches.add(batch);
      else previous.independent = true;
      return previous.promise;
    }
    if (previous) {
      const reason = new DOMException('楼层消息已替换', 'AbortError');
      this.stopFollowingJobs(previous);
      if (this.currentJob === previous) this.currentAbort?.abort(reason);
      this.queue = this.queue.filter(job => job !== previous);
      this.jobs.delete(previous.id); previous.reject(reason);
      this.observer.cancelFloors(previous.chatId, new Set([floorId]), previous.message);
    }
    let resolve!: () => void, reject!: (error: unknown) => void;
    const promise = new Promise<void>((success, failure) => { resolve = success; reject = failure; });
    const info: ExtractionJobInfo = { floorId, swipeId, stage: 'queued', startedAt: Date.now() };
    const job: Job = {
      id, chatId, floorId, swipeId, message, force: !!options.force, isPreviousTargetCurrent: options.isPreviousTargetCurrent, info, promise, resolve, reject,
      independent: !batch, batches: new Set(batch ? [batch] : []),
      get skipSimulation() { return !this.independent && [...this.batches].some(owner => owner.skipSimulation); },
    };
    this.jobs.set(id, job); this.queue.push(job);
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
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.preparingBatches.size) {
        const job = this.queue.shift()!;
        const abort = new AbortController(); this.currentAbort = abort; this.currentJob = job;
        const initial = this.deltas.find(delta => delta.key === job.id);
        const initialIdentity = initial ? {
          extractedAt: initial.extractedAt, status: initial.status, proseHash: initial.proseHash, inputHash: initial.inputHash,
        } : undefined;
        try {
          if (!job.independent && [...job.batches].every(batch => batch.cancelled())) throw new DOMException('补抽已取消', 'AbortError');
          await this.performExtraction(job, abort.signal);
          abort.signal.throwIfAborted();
          if (!this.extractionPublished(job)) this.stopFollowingJobs(job);
          job.resolve();
        } catch (error) {
          // Explicit cancellation already detached this job. Its late rejection must not stop a retry.
          if (!abort.signal.aborted) this.stopFollowingJobs(job);
          if (!abort.signal.aborted && !isExtractionAbort(error)) {
            this.publishJobs();
            this.reportError(error);
            await this.recordExtractionFailure(job, initialIdentity, error).catch(storageError => this.reportError(storageError));
            if (!abort.signal.aborted) this.stopFollowingJobs(job);
          }
          job.reject(abort.signal.aborted ? abort.signal.reason : error);
        } finally {
          if (this.jobs.get(job.id) === job) this.jobs.delete(job.id);
          if (this.currentAbort === abort) { this.currentAbort = undefined; this.currentJob = undefined; }
          this.publishJobs();
        }
      }
    } finally { this.running = false; }
  }
  private async recordExtractionFailure(
    job: Job,
    initialIdentity: { extractedAt: number; status: FloorDelta['status']; proseHash: string; inputHash: string } | undefined,
    error: unknown,
  ): Promise<void> {
    const { id: key, chatId, floorId, swipeId, message } = job;
    if (this.host.chatId !== chatId || this.host.chat[floorId] !== message || (message.swipe_id ?? 0) !== swipeId
      || job.isPreviousTargetCurrent?.() === false || this.guardsSwipe(chatId, floorId, swipeId)) return;
    const { proseHash } = this.cachedProse(message);
    const existing = this.deltas.find(delta => delta.key === key);
    if (!job.force && isFloorDeltaValid(existing) && existing.proseHash === proseHash) return;
    const errorMessage = redactText(String(error));
    if (initialIdentity !== undefined) {
      await this.storage.updateDeltaStatuses([{
        key,
        expectedExtractedAt: initialIdentity.extractedAt,
        expectedStatus: initialIdentity.status,
        expectedProseHash: initialIdentity.proseHash,
        expectedInputHash: initialIdentity.inputHash,
        skipIfValidProseHash: job.force ? undefined : proseHash,
        status: 'error',
        errorMessage,
      }]);
    } else {
      await this.storage.saveDeltaIfAbsent({ key, chatId, floorId, swipeId, proseHash, mvuHash: '', inputHash: '',
        extractedAt: Date.now(), upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [],
        invalidateEdgeIds: [], resolveLoopIds: [], status: 'error', errorMessage });
    }
    await this.refresh();
  }
  private collectPreservedKnowsIds(
    chatId: string, floorId: number, previous: FloorDelta | undefined, overrides: ManualGraphOverrides,
  ): Set<string> {
    const preserved = new Set<string>();
    const knowsIds = new Set(previous?.upsertEdges.filter(edge => edge.kind === 'KNOWS').map(edge => edge.id));
    if (!knowsIds.size) return preserved;
    // A shared floor can be referenced by later invalidations on any Swipe.
    for (const item of this.deltas) {
      if (item.chatId !== chatId || item.floorId <= floorId || !isFloorDeltaValid(item)) continue;
      for (const { edgeId } of item.invalidateEdgeIds) if (knowsIds.has(edgeId)) preserved.add(edgeId);
    }
    for (const id of knowsIds) {
      if (overrides.edgePatches[id]?.invalidAtFloor !== undefined) preserved.add(id);
    }
    return preserved;
  }
  private async performExtraction(job: Job, signal: AbortSignal): Promise<void> {
    await this.ready;
    if (this.deletionWrites) await this.latestRefresh;
    signal.throwIfAborted();
    if (job.chatId !== this.host.chatId) throw new Error('聊天已切换，抽取取消');
    if (this.guardsSwipe(job.chatId, job.floorId, job.swipeId)) {
      await this.retrySwipeDeletes(job.chatId);
      signal.throwIfAborted();
      if (this.guardsSwipe(job.chatId, job.floorId, job.swipeId)) throw new Error('上次删除 Swipe 的存储清理尚未完成，请稍后重试');
      await this.refresh();
      signal.throwIfAborted();
      if (job.chatId !== this.host.chatId) throw new Error('聊天已切换，抽取取消');
    }
    const settings = this.state.settings;
    const simulationIdentity = this.captureChatIdentity(), simulationSource = this.captureChatMessages();
    const preset = settings.llmPresets.find(item => item.id === settings.activeExtractPresetId);
    if (!preset) throw new Error('请先选择抽取 API 预设');
    const embedding = settings.embeddingPresets.find(item => item.id === settings.activeEmbeddingPresetId);
    const message = job.message;
    if (this.host.chat[job.floorId] !== message || (message.swipe_id ?? 0) !== job.swipeId) throw new DOMException('楼层消息已替换', 'AbortError');
    if (job.isPreviousTargetCurrent?.() === false) return;
    // A replacement can be queued before the deletion event's refresh publishes.
    if (!job.force && isFloorDeltaValid(this.deltaForMessage(job.id, message))) return;
    if (settings.trigger.mode === 'auto_async' && settings.trigger.autoWaitMvu) {
      const initial = await readMvuSnapshot(job.floorId, message, this.logger);
      const previousMessage = this.host.chat[job.floorId - 1];
      const previousSnapshot = !initial.detected && !this.state.mvuDetected && job.floorId > 0 && previousMessage ? await readMvuSnapshot(job.floorId - 1, previousMessage, this.logger) : null;
      if (initial.detected || previousSnapshot?.detected || this.state.mvuDetected) {
        const completed = this.observer.hasCompletedUpdate(job.chatId, job.floorId, job.swipeId, message);
        if (!completed) { this.stage(job, 'waiting_mvu'); await this.observer.waitForUpdate(job.chatId, job.floorId, job.swipeId, settings.trigger.mvuWaitTimeoutMs, signal); }
      }
    }
    if (this.host.chat[job.floorId] !== job.message || (job.message.swipe_id ?? 0) !== job.swipeId) throw new DOMException('楼层消息已替换', 'AbortError');
    const previous = this.deltaForMessage(job.id, message);
    if (!job.force && isFloorDeltaValid(previous)) return;
    this.stage(job, 'cleaning');
    const { cleanedProse, proseHash } = this.cachedProse(message);
    // Extraction belongs to this message. Edits to an earlier MVU baseline or a
    // paired user message do not invalidate the assistant's own Delta.
    const isCurrent = () => !signal.aborted && !this.disposed && this.host.chatId === job.chatId && job.isPreviousTargetCurrent?.() !== false
      && this.host.chat[job.floorId] === message && (message.swipe_id ?? 0) === job.swipeId && this.cachedProse(message).proseHash === proseHash;
    const snapshot = await readMvuSnapshot(job.floorId, message, this.logger);
    signal.throwIfAborted();
    if (!isCurrent()) throw new DOMException('楼层消息已替换', 'AbortError');
    const previousSnapshot = snapshot.valid && job.floorId > 0 ? await findPreviousValidMvuSnapshot(this.host.chat, job.floorId, this.logger, isCurrent) : null;
    signal.throwIfAborted();
    if (!isCurrent()) throw new DOMException('楼层消息已替换', 'AbortError');
    if (snapshot.warning) {
      if (!snapshot.warningLogged) this.logger.log('warn', 'mvu', snapshot.warning, { chatId: job.chatId, floorId: job.floorId, swipeId: job.swipeId });
      this.toast('warning', snapshot.warning);
    }
    await this.observer.track(job.chatId, job.floorId, job.swipeId, snapshot, job.message);
    if (job.isPreviousTargetCurrent && !isCurrent()) throw new DOMException('上楼层抽取已取消', 'AbortError');
    if (message.is_user && message.is_system) return;
    const previousMessage = job.floorId > 0 ? this.host.chat[job.floorId - 1] : undefined;
    const pairedUserMessage = !message.is_user && !settings.trigger.extractUserFloors && previousMessage?.is_user && !previousMessage.is_system
      ? { floorId: job.floorId - 1, speaker: previousMessage.name ?? '', cleanedProse: this.cachedProse(previousMessage).cleanedProse } : undefined;
    const { chatId, floorId, swipeId } = job;
    const { branchPath: fullBranchPath, liveProseHashes, branchProseHashes, checkedDeltas, activeDeltas } = this.branchSnapshot({ extractingFloor: floorId });
    const sourcePath = fullBranchPath.slice(0, floorId + 1);
    const checkCurrent = () => {
      signal.throwIfAborted();
      if (!isCurrent()) throw new DOMException('抽取结果已过期，未写入', 'AbortError');
    };
    const historical = floorId < this.host.chat.length - 1;
    const context = this.covenantContext();
    let priorExtractionGap = false;
    for (let prior = floorId - 1; prior >= 0; prior--) {
      if (context.hiddenFloorIds.has(prior) || !isFloorAutoExtractable(prior, this.host.chat[prior], settings)) continue;
      priorExtractionGap = !isFloorDeltaValid(activeDeltas.get(prior));
      break;
    }
    const projection = { currentProseHashes: liveProseHashes, branchProseHashes, branchFloorSwipes: fullBranchPath,
      currentPairedUserProseHashes: this.pairedUserHashes(this.host.chat, context), hiddenFloorIds: context.hiddenFloorIds, historical, preserveDeletions: true };
    const visiblePath = sourcePath.filter(source => !context.hiddenFloorIds.has(source.floorId));
    const priorDeltas = checkedDeltas.filter(item => item.floorId < floorId);
    const graph = floorId === 0 ? projectGraph(chatId, [], [], undefined, projection)
      : projectGraphAsOfFloor(chatId, visiblePath, priorDeltas, floorId - 1, this.overrides, projection);
    const manualOverrides = this.state.projectedCovenants?.manualOverrides;
    const projectedCovenants = manualOverrides && projectCovenants({ graph, deltas: priorDeltas, manualOverrides,
      activeFloorSwipes: sourcePath.slice(0, -1), alertResolutionPath: fullBranchPath, ...context });
    const enabled = isCovenantStageEnabledForChat(settings.covenant, chatId);
    const preservedEdgeIds = previous?.proseHash && previous.proseHash === proseHash
      ? this.collectPreservedKnowsIds(chatId, floorId, previous, this.overrides) : undefined;
    const prepareDelta = (target: FloorDelta, overrides: ManualGraphOverrides) => {
      reconcilePreservedKnowsEdges(target, previous, this.collectPreservedKnowsIds(chatId, floorId, previous, overrides),
        graph.events, graph.entities);
    };
    const delta = await this.extractor.extract({
      ...(preservedEdgeIds?.size ? { preservedEdgeIds } : {}),
      ...(priorExtractionGap ? { priorExtractionGap: true } : {}),
      pairedUserMessage, chatId, floorId, swipeId, cleanedProse, graph, role: message.is_user ? 'user' : 'assistant', speaker: message.name ?? '',
      previousProse: this.host.chat.slice(Math.max(0, floorId - 2), floorId).filter(item => !item.is_system)
        .map(item => this.cachedProse(item).cleanedProse),
      mvuSnapshot: snapshot.value, previousDelta: previous?.proseHash ? previous : undefined, mvuDiff: snapshot.valid ? diffMvu(previousSnapshot?.value ?? null, snapshot.value) : '',
      extractCovenants: enabled && !!projectedCovenants && settings.covenant.autoExtractCovenants,
      activeCovenants: projectedCovenants ? [...projectedCovenants.covenants.values()] : [],
    }, preset, embedding, signal, stage => this.stage(job, stage));
    checkCurrent();
    prepareDelta(delta, this.overrides);
    if (enabled && projectedCovenants && settings.covenant.continuityAuditEnabled) {
      const deltas = [...priorDeltas, delta];
      const postFloorGraph = projectGraphAsOfFloor(chatId, visiblePath, deltas, floorId, this.overrides, projection);
      const covenants = projectedCovenants.covenants.size || delta.upsertCovenants?.length
        ? projectCovenants({ graph: postFloorGraph, deltas, manualOverrides, activeFloorSwipes: sourcePath, ...context }) : projectedCovenants;
      const marks = this.overrides.floorTimeMarks, key = `${floorId}:${swipeId}`;
      const manualFloorTimeMark = marks && Object.hasOwn(marks, key) ? marks[key] : marks?.[floorId];
      const alerts = auditFloorContinuity({ delta, preFloorGraph: graph, postFloorGraph, covenants, priorCovenants: projectedCovenants,
        sourcePath, manualFloorTimeMark, now: Date.now() });
      if (alerts.length) delta.continuityAlerts = alerts;
    }
    this.stage(job, 'saving');
    checkCurrent();
    let beforeSave: TimeMarkSnapshot | undefined;
    const written = await this.storage.saveDelta(delta, signal, isCurrent, {
      skipIfValid: !job.force,
      observeBeforeSave: delta.timeMark?.days || delta.timeMark?.jump ? (previous, later, overrides) => {
        beforeSave = this.timeMarkSnapshot(job, previous, later, overrides);
      } : undefined,
      prepareDelta,
      updateOverrides: overrides => {
        const deletedEvents = previous?.proseHash ? previous.upsertEvents.filter(event => overrides.deletedEventIds.includes(event.id)) : [];
        const activePaths = new Map([[floorId, swipeId]]);
        for (const event of deletedEvents) {
          overrides.deletedEventPaths = [...new Set([...(overrides.deletedEventPaths ?? []), `${floorId}:${swipeId}`])];
          overrides.deletedEventRedactions ??= [];
          if (overrides.deletedEventRedactions.some(redaction =>
            redaction.eventId === event.id && redaction.floorId === floorId && redaction.swipeId === swipeId)) continue;
          const resolved = resolveSourceEvent(event.id, [previous!], overrides, activePaths);
          overrides.deletedEventRedactions.push(buildEventRedaction(
            resolved?.event ?? { ...event, ...overrides.eventPatches[event.id] }, resolved?.proseHash ?? previous!.proseHash,
          ));
        }
        for (const redaction of overrides.deletedEventRedactions ?? []) {
          if (delta.proseHash && redaction.floorId === floorId && (redaction.swipeId ?? 0) === swipeId) redaction.proseHash = delta.proseHash;
        }
      },
    });
    checkCurrent();
    if (!written) { await this.refresh(); return; }
    this.graphRevision++;
    this.historicalGraphCache.clear();
    this.cancelRecallLane('preview');
    this.host.chatMetadata.memograph = { version: 1, chatId: job.chatId, lastExtractedFloor: job.floorId, updatedAt: Date.now() };
    await this.host.saveMetadata();
    checkCurrent();
    await this.refresh();
    checkCurrent();
    this.toast('success', `第 ${job.floorId} 楼记忆已同步`);
    if (beforeSave) this.warnAboutLaterTimeMarks(job, beforeSave);
    if (!signal.aborted && this.isChatIdentityCurrent(simulationIdentity) && !this.hasSimulationSourceChanged(simulationSource)) this.scheduleAutomaticSimulation(delta, job.skipSimulation);
    this.scheduleCompactionMaintenance(job.chatId);
  }
  private timeMarkSnapshot({ floorId, swipeId }: Job, previous: FloorDelta | undefined, later: FloorDelta[],
    { floorTimeMarks = {} }: ManualGraphOverrides): TimeMarkSnapshot | undefined {
    if (Object.hasOwn(floorTimeMarks, `${floorId}:${swipeId}`)) return;
    const laterSwipes = new Map<number, number>();
    const chat = this.host.chat;
    for (const delta of later) {
      const message = chat[delta.floorId];
      if (!message || message.is_system || (message.swipe_id ?? 0) !== delta.swipeId || !isFloorDeltaValid(delta)
        || !this.matchesSwipeProse(message, delta) || Object.hasOwn(floorTimeMarks, `${delta.floorId}:${delta.swipeId}`)) continue;
      const mark = normalizeFloorTimeMark(delta.timeMark);
      if (mark?.days || mark?.jump) laterSwipes.set(delta.floorId, delta.swipeId);
    }
    return { previous: isFloorDeltaValid(previous) ? normalizeFloorTimeMark(previous.timeMark) : undefined, laterSwipes };
  }
  private warnAboutLaterTimeMarks({ floorId, swipeId }: Job, { previous, laterSwipes }: TimeMarkSnapshot): void {
    const after = this.state.chronicle, current = after[floorId];
    const hasMovement = (item: typeof current) => item?.status === 'ok' && !item.isHidden && !item.timeMarkOverridden
      && !!(item.timeMark?.days || item.timeMark?.jump);
    if (current?.swipeId !== swipeId || !hasMovement(current)) return;
    if (previous?.days === current.timeMark?.days && previous?.jump === current.timeMark?.jump) return;
    const affectedFloorIds = after.filter(item => laterSwipes.get(item.floorId) === item.swipeId && hasMovement(item)).map(item => item.floorId);
    if (!affectedFloorIds.length) return;
    const affectedFloors = affectedFloorIds.join('、');
    const message = `第 ${floorId} 楼跨日已更新，请核对后续第 ${affectedFloors} 楼跨日标桩`;
    this.logger.log('warn', 'extract', message, { floorId, swipeId, affectedFloorIds });
    this.toast('warning', message);
  }
  private hasSimulationSourceChanged(source: ReturnType<MemoGraphRuntimeController['captureChatMessages']>): boolean {
    const current = this.captureChatMessages();
    return current.length < source.length || source.some((entry, index) => {
      const next = current[index];
      return next.ref !== entry.ref || next.mes !== entry.mes || next.name !== entry.name || next.swipeId !== entry.swipeId || next.isSystem !== entry.isSystem;
    });
  }
  cancelSimulationJob(): void {
    this.simulationRevision++;
    this.simulationAbort?.abort(new DOMException('推演已取消', 'AbortError'));
    this.simulationAbort = undefined;
    this.simulationOrigin = undefined;
    this.clearSimulationPrompt();
    this.setState({ simulationJob: null });
  }
  private invalidateOverrideQueues(): void {
    this.covenantResetEpoch++;
    this.simResetEpoch++;
    this.covenantWrites = Promise.resolve();
    this.simulationWrites = Promise.resolve();
  }
  private cancelOverrideWrites(): void {
    this.invalidateOverrideQueues();
    this.overrideAbort.abort(new DOMException('当前聊天的人工修正已失效', 'AbortError'));
    this.overrideAbort = new AbortController();
  }
  private simulationView(floorId: number) {
    const graph = this.state.projectedGraph, ledger = this.simulationLedger;
    if (!graph || !ledger || !this.state.projectedSimulation || floorId < 0) return null;
    if (floorId >= this.host.chat.length - 1) return { graph, simulation: this.state.projectedSimulation };
    const slicedGraph = sliceProjectedGraphAsOfFloor(graph, floorId, { preserveDeletions: true });
    return { graph: slicedGraph, simulation: this.projectWorld(slicedGraph, ledger) };
  }
  private simulationBranch(graph: SimulationBranch) {
    const chat = this.host.chat;
    const paths = graph.activeFloorSwipes.map(({ floorId, swipeId }) => {
      const message = chat[floorId];
      return message && (message.swipes || this.guardsSwipe(graph.chatId, floorId, swipeId))
        ? { floorId, swipeId, proseHash: graph.floorProseHashes?.get(floorId) } : { floorId, swipeId };
    });
    const active = new Map(paths.map(path => [path.floorId, path.swipeId]));
    const matches = (path?: SimulationSource[]) => matchesBranchSourcePath(path, active, graph.floorProseHashes)
      && !path?.some(source => !source.proseHash && graph.floorDeltaStatus.get(source.floorId) === 'stale_edit');
    return { paths, active, matches };
  }
  private projectWorld(graph: ProjectedGraph, ledger: SimulationExportSlice) {
    const { paths, active, matches } = this.simulationBranch(graph);
    const onPath = (op: { sourcePath?: SimulationSource[]; source?: SimulationSource }) =>
      matches(op.sourcePath) && (!op.source || matches([op.source]));
    const overrides = { patches: ledger.overrides.patches.filter(onPath),
      lockedSnapshots: ledger.overrides.lockedSnapshots.filter(op => onPath(op) && (!op.item || onPath(op.item))),
      deletions: (ledger.overrides.deletions ?? []).filter(onPath),
      vetoes: ledger.overrides.vetoes.filter(onPath), visibilityOverrides: ledger.overrides.visibilityOverrides.filter(onPath),
      directorSeeds: ledger.overrides.directorSeeds.filter(onPath), seedCancellations: ledger.overrides.seedCancellations.filter(onPath), timeOffsets: ledger.overrides.timeOffsets.filter(onPath) };
    const deltas = ledger.deltas.filter(delta => active.get(delta.floorId) === delta.swipeId).map(delta => ({
      ...delta, ticks: delta.ticks.filter(tick => matches(tick.sourcePath ?? delta.sourcePath ?? [delta])).map(tick => ({
        ...tick, eventClocks: tick.eventClocks.filter(onPath), causalBeats: tick.causalBeats.filter(onPath),
        factionStates: tick.factionStates.filter(onPath), npcAgendas: tick.npcAgendas.filter(onPath),
      })),
    }));
    return projectSimulation(graph.chatId, paths, deltas, overrides, graph, this.state.settings.simulation);
  }
  private skipAutomaticSimulation({ floorId, chatId }: FloorDelta, skipSimulation = false,
    graph: SimulationBranch | null = this.state.projectedGraph, ledger = this.simulationLedger,
    persistedDeltas: readonly FloorDelta[] = this.deltas): boolean {
    // Check the full branch before slicing the world to the extraction floor.
    let reason;
    if (skipSimulation) reason = '本次补抽跳过推演';
    else if (graph?.chatId === chatId) {
      const localFloorCount = graph.activeFloorSwipes.length;
      for (const [id, status] of graph.floorDeltaStatus) {
        if (id > floorId && status === 'ok') { reason = '后续楼层已有有效记忆'; break; }
      }
      if (!reason && persistedDeltas.some(item => item.chatId === chatId && item.floorId > floorId
        && item.floorId >= localFloorCount && isFloorDeltaValid(item))) {
        reason = '后续楼层已有有效记忆';
      }
      if (!reason && ledger?.deltas.length) {
        const { active, matches } = this.simulationBranch(graph);
        if (ledger.deltas.some(delta => {
          if (delta.chatId !== chatId || delta.floorId < floorId) return false;
          if (delta.floorId < localFloorCount) {
            return active.get(delta.floorId) === delta.swipeId
              && delta.ticks.some(tick => tick.status !== 'error' && matches(tick.sourcePath ?? delta.sourcePath ?? [delta]));
          }
          return delta.ticks.some(tick => {
            if (tick.status === 'error') return false;
            const path = tick.sourcePath ?? delta.sourcePath ?? [delta];
            return matches(path.filter(source => source.floorId < localFloorCount));
          });
        })) {
          reason = '本楼或后续楼层已有有效推演';
        }
      }
    }
    if (reason) this.logger.log('debug', 'simulation', '跳过自动推演', { floorId, reason });
    return !!reason;
  }
  private scheduleAutomaticSimulation(delta: FloorDelta, skipSimulation = false): void {
    const { settings } = this.state;
    if (this.skipAutomaticSimulation(delta, skipSimulation)) return;
    if (this.disposed || !settings.enabled || !settings.simulation.autoEnabled || !isSimulationEnabledForChat(settings.simulation, delta.chatId)
      || this.simulationOrigin === 'manual' || this.host.chatId !== delta.chatId) return;
    const view = this.simulationView(delta.floorId);
    if (!view) return;
    const { graph, simulation } = view;
    const evaluation = evaluateWorldTension({ delta, graph, simulation, settings: settings.simulation });
    this.setState({ lastTensionPreview: { floorId: delta.floorId, mode: evaluation.mode, tension: evaluation.nextTension, reasons: evaluation.reasons, evaluatedAt: Date.now() } });
    if (evaluation.mode === 'idle') return;
    void this.startSimulationTask({ floorId: delta.floorId, mode: evaluation.mode }, delta).catch(() => {});
  }
  runSimulationStep(options: { mode?: 'ripple' | 'epoch'; timeAdvance?: FloorTimeMark; floorId?: number; expectedBranch?: ReadonlyArray<SimulationSource> } = {}): Promise<void> {
    if (options.expectedBranch && !matchesExpectedBranch(this.branchPath(), options.expectedBranch)) {
      void this.refresh().catch(error => this.reportError(error));
      return Promise.reject(new Error('当前对话分支已切换，请刷新后重试'));
    }
    return this.startSimulationTask({ ...options, mode: options.mode ?? (options.timeAdvance ? 'epoch' : 'ripple') });
  }
  private async startSimulationTask(options: { mode: 'pulse' | 'ripple' | 'epoch'; timeAdvance?: FloorTimeMark; floorId?: number }, automaticDelta?: FloorDelta): Promise<void> {
    if (automaticDelta && this.simulationOrigin === 'manual') return;
    const settings = this.state.settings;
    const chatId = this.host.chatId, floorId = options.floorId ?? this.host.chat.length - 1;
    const message = this.host.chat[floorId], swipeId = message?.swipe_id ?? 0;
    if (this.disposed || !settings.enabled || !isSimulationEnabledForChat(settings.simulation, chatId)) throw new Error('当前聊天未启用推演');
    if (!Object.values(settings.simulation.modules).some(Boolean)) throw new Error('请先在推演策略中启用至少一个推演模块');
    if (options.timeAdvance && !settings.simulation.modules.timeProgression) throw new Error('请先在推演策略中启用「时间推进」模块');
    if (!chatId || !message || !Number.isInteger(floorId) || floorId < 0) throw new Error('没有可推演的剧情楼层');
    this.cancelSimulationJob();
    const revision = this.simulationRevision, abort = new AbortController(), identity = this.captureChatIdentity();
    const source = this.captureChatMessages();
    this.simulationAbort = abort;
    this.simulationOrigin = automaticDelta ? 'auto' : 'manual';
    this.setState({ simulationJob: { chatId, floorId, swipeId, mode: options.mode, stage: 'queued', startedAt: Date.now() } });
    const current = () => !abort.signal.aborted && !this.disposed && revision === this.simulationRevision
      && this.isChatIdentityCurrent(identity) && this.host.chatId === chatId && this.host.chat[floorId] === message
      && (message.swipe_id ?? 0) === swipeId && !this.hasSimulationSourceChanged(source);
    const stage = (stage: NonNullable<MemoGraphRuntimeState['simulationJob']>['stage']) => {
      if (current() && this.state.simulationJob) this.setState({ simulationJob: { ...this.state.simulationJob, stage } });
    };
    try {
      await this.ready;
      // A newly accepted override during refresh also belongs to the input barrier.
      let writes;
      do {
        writes = this.simulationWrites;
        await writes;
        if (!current()) return;
        await this.refresh();
      } while (writes !== this.simulationWrites && current());
      if (!current()) return;
      if (automaticDelta && this.skipAutomaticSimulation(automaticDelta)) return;
      const automaticDeltaKey = automaticDelta ? floorDeltaContentKey(automaticDelta) : undefined;
      const startActiveFloorKeys = automaticDelta ? new Map<number, string>() : undefined;
      if (automaticDelta && automaticDeltaKey && startActiveFloorKeys) {
        const { activeDeltas } = this.branchSnapshot();
        const persistedSource = activeDeltas.get(floorId);
        if (!persistedSource || persistedSource.key !== automaticDelta.key || !isFloorDeltaValid(persistedSource)
          || floorDeltaContentKey(persistedSource) !== automaticDeltaKey) return;
        for (const [id, item] of activeDeltas) {
          if (id <= floorId && isFloorDeltaValid(item)) startActiveFloorKeys.set(id, floorDeltaContentKey(item));
        }
      }
      const view = this.simulationView(floorId);
      if (!view || view.graph.chatId !== chatId || view.simulation.chatId !== chatId) return;
      const { graph, simulation } = view;
      const startGraphRevision = this.graphRevision, startGraphContentVersion = this.graphContentVersion, startSimRevision = this.simRevision;
      const contentStale = () => startGraphRevision !== this.graphRevision || startGraphContentVersion !== this.graphContentVersion || startSimRevision !== this.simRevision;
      stage('evaluating');
      const delta = automaticDelta ?? this.deltas.find(delta => delta.floorId === floorId && delta.swipeId === swipeId && isFloorDeltaValid(delta));
      const evaluation = delta ? evaluateWorldTension({ delta, graph, simulation, settings: settings.simulation }) : null;
      const mode = automaticDelta ? (evaluation?.mode ?? 'idle') : options.mode;
      if (evaluation) this.setState({ lastTensionPreview: { floorId, mode, tension: evaluation.nextTension, reasons: evaluation.reasons, evaluatedAt: Date.now() } });
      if (mode === 'idle') return;
      if (current() && this.state.simulationJob && this.state.simulationJob.mode !== mode) {
        this.setState({ simulationJob: { ...this.state.simulationJob, mode } });
      }
      let tick;
      if (mode === 'pulse') {
        if (!delta) return;
        tick = buildLocalPulseTick({ delta, graph, simulation, settings: settings.simulation });
      } else {
        const presetId = settings.simulation.presetId ?? settings.activeExtractPresetId;
        const preset = settings.llmPresets.find(preset => preset.id === presetId);
        if (!preset) throw new Error('请先选择推演 API 预设');
        stage('calling_llm');
        tick = await this.simulationRunner.run({ chatId, floorId, swipeId, mode, graph, simulation,
          settings: settings.simulation, shockEntityIds: evaluation?.shockEntityIds ?? [], triggeredSeedIds: evaluation?.triggeredSeedIds ?? [],
          ...(evaluation ? { tensionReasons: evaluation.reasons } : {}),
          ...(delta ? { delta } : {}), ...(options.timeAdvance ? { timeAdvance: options.timeAdvance } : {}) }, preset, abort.signal);
      }
      await this.simulationWrites;
      if (!current() || contentStale()) return;
      stage('saving');
      if (!current() || contentStale()) return;
      // Persist only the runner's tick: timeAdvance is already part of that tick.
      const saved = await this.storage.putSimulationDelta(
        { key: `${chatId}::${floorId}::${swipeId}`, chatId, floorId, swipeId, sourcePath: tick.sourcePath, ticks: [tick] },
        abort.signal,
        () => current() && !contentStale(),
        automaticDelta ? {
          checkLatest: async ({ loadDeltas, loadSimulation }) => {
            const [deltas, ledger] = await Promise.all([loadDeltas(), loadSimulation()]);
            if (!current() || contentStale()) return false;
            const { branchPath, branchProseHashes, activeDeltas } = this.branchSnapshot({ deltas });
            const persistedSource = activeDeltas.get(floorId);
            if (!persistedSource || persistedSource.key !== automaticDelta.key || !isFloorDeltaValid(persistedSource)
              || floorDeltaContentKey(persistedSource) !== automaticDeltaKey) {
              this.logger.log('debug', 'simulation', '跳过自动推演', { floorId, reason: '来源楼层记忆已变更或回滚' });
              return false;
            }
            let prefixChanged = false;
            let validPrefixCount = 0;
            for (const [id, item] of activeDeltas) {
              if (id > floorId || !isFloorDeltaValid(item)) continue;
              validPrefixCount++;
              if (startActiveFloorKeys?.get(id) !== floorDeltaContentKey(item)) { prefixChanged = true; break; }
            }
            if (prefixChanged || validPrefixCount !== (startActiveFloorKeys?.size ?? 0)) {
              this.logger.log('debug', 'simulation', '跳过自动推演', { floorId, reason: '前序楼层记忆已变更或回滚' });
              return false;
            }
            const floorDeltaStatus = new Map([...activeDeltas].map(([id, item]) => [id, effectiveFloorDeltaStatus(item)]));
            return !this.skipAutomaticSimulation(automaticDelta, false, {
              chatId, activeFloorSwipes: branchPath, floorProseHashes: branchProseHashes, floorDeltaStatus,
            }, ledger, deltas);
          },
        } : undefined,
      );
      if (saved) this.simRevision++;
      // A rejected automatic tick can mean another window advanced this branch. Publish its clock too.
      else if (!automaticDelta || contentStale()) return;
      if (!current()) return;
      this.clearSimulationPrompt();
      await this.refresh();
    } catch (error) {
      if (!current()) return;
      this.clearSimulationPrompt();
      this.logger.log('warn', 'simulation', '后台推演未完成', error);
      this.toast('warning', '本次推演未完成，稍后可重试');
      throw error;
    } finally {
      if (this.simulationAbort === abort) { this.simulationAbort = undefined; this.simulationOrigin = undefined; this.setState({ simulationJob: null }); }
    }
  }
  applySimulationOverride(action: SimulationOverrideAction, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    const { branchPath: pinnedSwipes, liveBranchPath } = this.branchSnapshot();
    if (!matchesExpectedBranch(pinnedSwipes, options?.expectedBranch)) {
      void this.refresh().catch(error => this.reportError(error));
      return Promise.reject(new Error('当前对话分支已切换，请刷新后重试'));
    }
    if (this.state.simulationJob) this.cancelSimulationJob();
    this.clearSimulationPrompt();
    const identity = this.captureChatIdentity(), { chatId } = identity, { signal } = this.overrideAbort;
    const epoch = this.simResetEpoch;
    const current = () => !this.disposed && !signal.aborted && epoch === this.simResetEpoch
      && this.isChatIdentityCurrent(identity) && this.isLiveBranchCurrent(liveBranchPath);
    const operation = this.simulationWrites.then(async () => {
      await this.ready;
      if (!current()) return;
      await this.refresh();
      if (!current() || !chatId) return;
      const ledger = this.simulationLedger;
      if (!ledger || !this.state.projectedSimulation || this.state.projectedSimulation.chatId !== chatId) throw new Error('尚未选择聊天');
      await this.storage.mutateSimulationOverrides(chatId, async (overrides, { loadDeltas }) => {
        const deltas = await loadDeltas();
        if (!current() || !matchesExpectedBranch(this.branchSnapshot({ deltas }).branchPath, pinnedSwipes)) return false;
        const graph = this.graphForPath(chatId, pinnedSwipes, deltas);
        const targetSimulation = this.projectWorld(graph, { ...ledger, overrides });
        return applySimulationOverrideAction(overrides, action, targetSimulation);
      }, signal, current);
      if (!current()) return;
      this.simRevision++;
      this.setState({ lastSimulationInjection: null });
      await this.refresh();
    });
    this.simulationWrites = operation.catch(() => {});
    return operation;
  }
  resetCurrentChatSimulation(): Promise<void> {
    if (this.state.simulationJob) this.cancelSimulationJob();
    this.clearSimulationPrompt();
    const identity = this.captureChatIdentity(), { chatId } = identity, { signal } = this.overrideAbort;
    if (!chatId) return Promise.reject(new Error('尚未选择聊天'));
    const epoch = ++this.simResetEpoch;
    const current = () => !this.disposed && !signal.aborted && epoch === this.simResetEpoch && this.isChatIdentityCurrent(identity);
    const operation = this.simulationWrites.then(async () => {
      await this.ready;
      if (!current()) return;
      await this.storage.resetSimulation(chatId, signal);
      this.simRevision++;
      if (current()) {
        this.setState({ lastTensionPreview: null, lastSimulationInjection: null });
        await this.refresh();
        if (current()) this.toast('success', '已清空当前聊天的推演记录');
      }
    });
    this.simulationWrites = operation.catch(() => {});
    return operation;
  }
  async toggleSimulationForCurrentChat(enabled: boolean): Promise<void> {
    const chatId = this.host.chatId;
    if (!chatId) throw new Error('尚未选择聊天');
    this.cancelSimulationJob();
    await this.updateSettings(settings => ({ ...settings, simulation: { ...settings.simulation,
      disabledChatIds: enabled ? settings.simulation.disabledChatIds.filter(id => id !== chatId) : [...new Set([...settings.simulation.disabledChatIds, chatId])] } }));
  }
  applyCovenantAction(action: CovenantAction, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    return this.writeCovenantOverrides(structuredClone(action), options?.expectedBranch).then(() => {});
  }
  resetCovenants(): Promise<void> { return this.writeCovenantOverrides(null).then(() => {}); }
  private writeCovenantOverrides(
    action: CovenantAction | null,
    expectedBranch?: ReadonlyArray<SimulationSource>,
  ): Promise<boolean> {
    if (action?.type === 'resolve_alerts' && !action.alertIds.length) return Promise.resolve(false);
    const identity = this.captureChatIdentity(), { chatId } = identity, { signal } = this.overrideAbort;
    if (!chatId) return Promise.reject(new Error('尚未选择聊天'));
    const { branchPath: sourcePath, liveBranchPath } = this.branchSnapshot();
    if (action && !matchesExpectedBranch(sourcePath, expectedBranch)) {
      void this.refresh().catch(error => this.reportError(error));
      return Promise.reject(new Error('当前对话分支已切换，请刷新后重试'));
    }
    if (!sourcePath.length && (action?.type === 'resolve_alert' || action?.type === 'resolve_alerts')) {
      return Promise.reject(new Error('当前对话分支不存在该告警，请刷新后重试'));
    }
    if (!action) this.covenantResetEpoch++;
    const epoch = this.covenantResetEpoch;
    const current = () => !this.disposed && !signal.aborted && epoch === this.covenantResetEpoch
      && this.isChatIdentityCurrent(identity) && (!action || this.isLiveBranchCurrent(liveBranchPath));
    this.cancelAllRecalls();
    this.clearStagePrompt();
    const operation = this.covenantWrites.then(async () => {
      await this.ready;
      if (this.deletionWrites) await this.deletionWrites;
      if (!current()) return false;
      let committed = false, branchMismatch = false;
      if (!action) {
        await this.storage.resetCovenants(chatId, signal);
        committed = true;
        if (current()) {
          this.historicalGraphCache.clear();
          this.graphRevision++;
        }
      } else {
        const source = sourcePath.at(-1)!;
        const { floorId, swipeId } = source;
        let updatedGraph: ManualGraphOverrides | undefined;
        let rejected = false;
        await this.storage.mutateCovenantOverrides(chatId, async (overrides, { loadDeltas, loadOverrides, updateOverrides }) => {
          updatedGraph = undefined;
          rejected = false;
          branchMismatch = false;
          const deltas = await loadDeltas();
          if (!current()) { rejected = true; return false; }
          if (!matchesExpectedBranch(this.branchSnapshot({ deltas }).branchPath, sourcePath)) { rejected = true; branchMismatch = true; return false; }
          const createdAt = nextCovenantCreatedAt(overrides);
          const scope = { sourcePath, createdAt };
          const latestRecord = (id: string) => projectCovenants({
            graph: this.graphForPath(chatId, sourcePath, deltas), deltas, manualOverrides: overrides, ...this.covenantContext(),
          }).covenants.get(id);
          switch (action.type) {
            case 'create':
              overrides.creations.push(createCovenantRecord(action.draft, sourcePath, createdAt));
              break;
            case 'edit':
            case 'toggle_proactive':
            case 'set_lifecycle': {
              const patch = action.type === 'edit' ? action.patch : action.type === 'toggle_proactive'
                ? { allowProactiveInitiation: action.enabled } : { lifecycle: action.lifecycle };
              overrides.patches.push({ ...scope, id: action.id, patch });
              break;
            }
            case 'delete':
              overrides.deletions.push({ ...scope, id: action.id });
              break;
            case 'lock': {
              const snapshot = action.locked ? latestRecord(action.id) : undefined;
              if (action.locked && !snapshot) throw new Error('当前分支不存在该默契');
              overrides.locks.push({ ...scope, id: action.id, locked: action.locked, snapshot });
              break;
            }
            case 'veto':
              overrides.vetoes.push({ ...scope, id: action.id, vetoed: action.vetoed });
              break;
            case 'upsert_participant':
              overrides.participantUpdates.push({ ...scope, covenantId: action.id, participant: { ...action.participant, sourcePath } });
              break;
            case 'record_outcome': {
              const { covenantId, outcome, actorId, responderId, evidenceEventId, detail, newKnowledgeStatus, signalText } = action.update;
              const entry = { ...scope, id: `${covenantId}::manual::${createdAt}`, floorId, swipeId, outcome, actorId, responderId, evidenceEventId, note: detail ?? '' };
              overrides.outcomeOverrides.push({ ...scope, covenantId, entry });
              const entityId = responderId ?? actorId;
              if (entityId && newKnowledgeStatus && newKnowledgeStatus !== outcome) {
                overrides.participantUpdates.push({ covenantId, sourcePath, createdAt: nextCovenantCreatedAt(overrides),
                  participant: { entityId, status: newKnowledgeStatus, sourcePath, acquiredAtFloor: floorId,
                    acquiredAtSwipeId: swipeId, sourceEventId: evidenceEventId, detail } });
              }
              if (signalText && (outcome === 'initiated' || outcome === 'modified')) {
                const pendingOffer = outcome === 'initiated' ? latestRecord(covenantId)?.pendingOffer : undefined;
                if (pendingOffer || outcome === 'modified') overrides.patches.push({ id: covenantId, sourcePath, createdAt: nextCovenantCreatedAt(overrides),
                  patch: pendingOffer ? { pendingOffer: { ...pendingOffer, signalText } } : { signal: signalText } });
              }
              break;
            }
            case 'resolve_alert':
            case 'resolve_alerts': {
              const ids = new Set(action.type === 'resolve_alert' ? [action.alertId] : action.alertIds);
              const stored = await loadOverrides();
              if (!current()) { rejected = true; return false; }
              const graph = this.graphForPath(chatId, sourcePath, deltas, stored);
              const manual = graph.manualOverrides;
              const { alerts } = projectCovenants({ graph, deltas, manualOverrides: overrides, activeFloorSwipes: sourcePath, ...this.covenantContext() });
              const byId = new Map(alerts.map(alert => [alert.id, alert]));
              if ([...ids].some(id => !byId.has(id))) throw new Error('当前对话分支不存在该告警，请刷新后重试');
              const active = getProjectionSource(graph)?.activeAlertGrants;
              const { resolution, note } = action;
              let timestamp = nextGrantCreatedAt(manual, createdAt);
              let changed = false;
              for (const alertId of ids) {
                const alert = byId.get(alertId)!;
                const scope = { sourcePath, createdAt: timestamp++ };
                if (alert.kind === 'epistemic_leak') {
                  const id = alertKnowledgeEdgeId(alertId);
                  const prior = active?.get(id);
                  if (resolution === 'confirmed_retcon') {
                    const actorId = alert.involvedEntityIds[0], secretId = alert.relatedEventIds[0];
                    if (!actorId || (!graph.entities.has(actorId) && !graph.entities.has(resolveMergedEntityId(actorId, manual.mergedEntities)))
                      || !graph.events.has(secretId)) throw new Error('当前分支缺少告警关联的角色或秘密事件，请刷新后重试');
                    const edge: GraphEdge = {
                      id, kind: 'KNOWS', fromId: actorId, toId: secretId, label: '已确认知情', ...(note ? { detail: note } : {}),
                      validFromFloor: alert.floorId, sourceFloor: alert.floorId, sourceSwipeId: alert.swipeId, weight: 1,
                    };
                    if (prior && alert.resolution === resolution && alert.resolvedAt === prior.createdAt
                      && hashJson(prior.sourcePath) === hashJson(sourcePath) && hashJson(prior.edge) === hashJson(edge)) continue;
                    (manual.alertKnowledgeGrants ??= []).push({ ...scope, id, alertId, active: true, edge });
                    changed = true;
                  } else if (prior || (manual.addedEdges?.[id] && graph.edges.has(id))) {
                    revokeAlertKnowledge(manual, alertId, sourcePath, scope.createdAt);
                    changed = true;
                  }
                }
                overrides.alertResolutions.push({ ...scope, alertId, resolution, note });
              }
              if (changed) updatedGraph = await updateOverrides(current => Object.assign(current, manual));
              break;
            }
          }
        }, signal, current);
        committed = !rejected && current();
        if (updatedGraph && current()) {
          this.overrides = updatedGraph;
          this.historicalGraphCache.clear();
          this.graphRevision++;
        }
      }
      if (!current()) return false;
      if (branchMismatch) {
        await this.refresh();
        return false;
      }
      await this.refresh();
      if (current()) await this.previewCognitiveStage();
      return committed;
    });
    this.covenantWrites = operation.then(() => {}, () => {});
    return operation;
  }
  async createCovenantFromEvent(eventId: string): Promise<void> {
    const graph = this.state.projectedGraph, event = graph?.events.get(eventId);
    if (!graph || !event || graph.chatId !== this.host.chatId) throw new Error('当前聊天找不到该事件');
    const draft = buildCovenantDraftFromEvent(event, graph);
    const created = await this.writeCovenantOverrides({ type: 'create', draft });
    if (created && !this.disposed && graph.chatId === this.host.chatId) this.toast('success', `已创建默契「${draft.title}」`);
  }
  resolveContinuityAlert(alertId: string, resolution: ContinuityAlertResolution, note?: string, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    return this.applyCovenantAction({ type: 'resolve_alert', alertId, resolution, note }, options);
  }
  resolveContinuityAlerts(alertIds: string[], resolution: ContinuityAlertResolution, note?: string, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    return this.applyCovenantAction({ type: 'resolve_alerts', alertIds, resolution, note }, options);
  }
  async computeSwipeDiff(floorId: number): Promise<SwipeBranchDiffReport | null> {
    const identity = this.captureChatIdentity(), message = this.host.chat[floorId];
    const epoch = this.covenantResetEpoch, simEpoch = this.simResetEpoch;
    const stale = () => this.disposed || !this.isChatIdentityCurrent(identity) || message !== this.host.chat[floorId]
      || epoch !== this.covenantResetEpoch || simEpoch !== this.simResetEpoch;
    if (!message || !Number.isSafeInteger(floorId) || floorId < 0) return null;
    await this.ready;
    await Promise.all([this.simulationWrites, this.covenantWrites, this.deletionWrites]);
    const chatId = this.host.chatId, settings = this.state.settings;
    if (!chatId || stale()) return null;
    const [deltas, manualOverrides, simulation, manualCovenantOverrides] = await Promise.all([
      this.storage.getDeltas(chatId, { includeEmbeddings: false }), this.storage.getOverrides(chatId),
      this.storage.loadSimulation(chatId), this.storage.loadCovenantOverrides(chatId),
    ]);
    if (stale() || settings !== this.state.settings) return null;
    const rules = this.getEffectiveTagRules();
    const swipes = (message.swipes?.length ? message.swipes : [message.mes]).map(text => this.previewTagCleaning(text, rules).cleanedProse);
    const context = this.covenantContext();
    return computeSwipeBranchDiff({ chatId, floorId, activeFloorSwipes: this.branchPath(), swipes, deltas, manualOverrides, ...context,
      currentPairedUserProseHashes: this.pairedUserHashes(this.host.chat, context), simDeltas: simulation.deltas,
      manualSimOverrides: simulation.overrides, manualCovenantOverrides, simulationSettings: settings.simulation });
  }
  private async fitInjectionBudget<T extends SimulationInjectionSnapshot | CognitiveStageSnapshot>(
    channel: 'chronoweave_world' | 'chronoweave_stage', limit: number, stale: () => boolean, encode: (budget: number) => T,
  ): Promise<T | null> {
    const fence = this.state.settings.compatibility.fenceWireForGuards;
    const wrap = (text: string) => text && fence
      ? `<${channel}>\n\`\`\`chronoweave\n${text.replace(/```/g, '``\\u0060')}\n\`\`\`\n</${channel}>` : text;
    let budget = Math.max(0, limit - (fence ? estimateTokens(wrap('x')) - estimateTokens('x') : 0));
    while (!stale()) {
      const snapshot = encode(budget);
      snapshot.promptText = wrap(snapshot.promptText);
      snapshot.estimatedTokens = estimateTokens(snapshot.promptText);
      if (!snapshot.promptText) return snapshot;
      let count: number;
      try { count = await this.host.countTokens(snapshot.promptText) ?? snapshot.estimatedTokens; }
      catch (error) { if (stale()) return null; throw error; }
      if (stale()) return null;
      if (count <= limit) { snapshot.estimatedTokens = count; return snapshot; }
      budget = Math.max(0, Math.min(budget - 1, Math.floor(budget * Math.min(0.75, limit / count))));
    }
    return null;
  }
  private encodeWorld(turn: PreparedTurn, injectTokenBudget: number) {
    const { settings } = this.state;
    const { chatId, projectedSimulation: simulation, authorityForCheck: graph, turnContext } = turn;
    if (!simulation || simulation.chatId !== chatId) return null;
    return encodeSimulationInjection({ chatId, simulation, settings: { ...settings.simulation, injectTokenBudget }, graph,
      perspective: turnContext.perspective, asOfFloor: turnContext.asOfFloor, epistemicHiddenIds: turnContext.epistemicHiddenIds,
      secretTextGuard: turnContext.perspectiveView.containsSecretText,
      activeEntityIds: turnContext.onstageEntityIds, bodyClockLabel: graph.timeline?.currentClock });
  }
  private async simulationInjectionSnapshot(turn: PreparedTurn, stale: () => boolean): Promise<SimulationInjectionSnapshot | null> {
    const { settings } = this.state;
    if (!settings.enabled || turn.projectedSimulation?.chatId !== turn.chatId || !isSimulationEnabledForChat(settings.simulation, turn.chatId)) return null;
    return this.fitInjectionBudget('chronoweave_world', settings.simulation.injectTokenBudget, stale, budget => this.encodeWorld(turn, budget)!);
  }
  private async stageSnapshot(turn: PreparedTurn, recallSnapshot: RecallSnapshot | null, stale: () => boolean): Promise<CognitiveStageSnapshot | null> {
    const { settings } = this.state;
    const { chatId, turnContext, authorityForCheck: authorityGraph, projectedCovenants, queryText, recentTexts, currentFloorDeliveries } = turn;
    if (!settings.enabled || !isCovenantStageEnabledForChat(settings.covenant, chatId) || !settings.covenant.stageBriefingEnabled) return null;
    const snapshot = await this.fitInjectionBudget('chronoweave_stage', settings.covenant.injectTokenBudget, stale, injectTokenBudget =>
      compileCognitiveStage({ chatId, turnContext, authorityGraph, recallSnapshot, covenants: projectedCovenants, currentFloorDeliveries,
        covenantSettings: { ...settings.covenant, injectTokenBudget }, queryText, recentTexts }));
    if (snapshot) this.rememberSnapshot(snapshot, turn);
    return snapshot;
  }
  async previewCognitiveStage(queryOverride?: string): Promise<CognitiveStageSnapshot | null> {
    const revision = ++this.stagePreviewRevision, identity = this.captureChatIdentity(), chat = this.captureChatMessages();
    await this.ready;
    await this.latestRefresh;
    const { projectedGraph, settings, draftedSpeakerName, lastRecall } = this.state;
    const stale = () => revision !== this.stagePreviewRevision || !this.isChatIdentityCurrent(identity) || this.disposed
      || this.hasChatMessagesChanged(chat) || projectedGraph !== this.state.projectedGraph || settings !== this.state.settings
      || draftedSpeakerName !== this.state.draftedSpeakerName;
    if (stale() || this.strictDraftUnavailable() || !projectedGraph || projectedGraph.chatId !== this.host.chatId) return null;
    const turn = this.prepareTurn(this.graphForPath(projectedGraph.chatId), this.truncationPlan(), queryOverride);
    const snapshot = await this.stageSnapshot(turn, this.currentSnapshot(lastRecall, turn), stale);
    if (stale()) return null;
    this.setState({ lastStageBriefing: snapshot });
    return snapshot;
  }
  async runSimulationInjectionPreview(): Promise<SimulationInjectionSnapshot | null> {
    const revision = this.simulationRevision, identity = this.captureChatIdentity(), source = this.captureChatMessages();
    const stale = () => revision !== this.simulationRevision || this.disposed || this.strictDraftUnavailable()
      || !this.isChatIdentityCurrent(identity) || this.hasSimulationSourceChanged(source);
    await this.ready;
    if (this.deletionWrites) await this.latestRefresh;
    let writes;
    do {
      writes = this.simulationWrites;
      await writes;
      if (stale()) return null;
    } while (writes !== this.simulationWrites && !stale());
    if (stale()) return null;
    const settledWrites = this.simulationWrites;
    const simRevision = this.simRevision, projectionVersion = this.projectionVersion;
    const { projectedGraph, draftedSpeakerName } = this.state;
    if (!projectedGraph || projectedGraph.chatId !== this.host.chatId) return null;
    const cancelled = () => stale() || settledWrites !== this.simulationWrites || simRevision !== this.simRevision
      || projectionVersion !== this.projectionVersion || draftedSpeakerName !== this.state.draftedSpeakerName;
    const turn = this.prepareTurn(this.graphForPath(projectedGraph.chatId), this.truncationPlan());
    const snapshot = await this.simulationInjectionSnapshot(turn, cancelled);
    if (!cancelled()) this.setState({ lastSimulationInjection: snapshot });
    return cancelled() ? null : snapshot;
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
    const graph = projectChapterGraph(chatId, paths, deltas, floorEnd, this.overrides,
      getProjectionSource(this.state.projectedGraph!)?.options);
    const embedding = settings.embeddingPresets.find(item => item.id === settings.activeEmbeddingPresetId);
    try {
      const chapter = await new ChapterCompactor(this.llm, this.embeddings).compact(chatId, floorStart, floorEnd, paths, deltas, graph, preset, embedding, abort.signal);
      if (abort.signal.aborted || this.disposed || chatId !== this.host.chatId || this.chapterAbort !== abort) return null;
      await this.refresh();
      if (abort.signal.aborted || this.disposed || chatId !== this.host.chatId || this.chapterAbort !== abort) return null;
      const currentPaths = this.state.projectedGraph!.activeFloorSwipes;
      const currentGraph = projectChapterGraph(chatId, currentPaths, this.deltas, floorEnd, this.overrides,
        getProjectionSource(this.state.projectedGraph!)?.options);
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
    const extracted = this.state.chronicle.filter(floor => floor.floorId >= baseStart && floor.status === 'ok');
    const interval = compaction.autoChapterInterval;
    if (extracted.length < interval) return;
    let floorStart = -1, floorEnd = -1;
    const activePaths = this.state.projectedGraph!.activeFloorSwipes;
    const projection = getProjectionSource(this.state.projectedGraph!)?.options;
    for (let offset = 0; offset + interval <= extracted.length; offset += interval) {
      const segStart = offset === 0 ? baseStart : extracted[offset].floorId;
      const segEnd = extracted[offset + interval - 1].floorId;
      const graph = projectChapterGraph(chatId, activePaths, this.deltas, segEnd, this.overrides, projection);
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
  private covenantContext(chat = this.host.chat) {
    const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    return {
      hiddenFloorIds: new Set(chat.flatMap((message, floorId) => message.is_system ? [floorId] : [])),
      pairedUserHash: (floorId: number) => {
        const user = chat[floorId];
        if (user?.is_user && !user.is_system) return hashPairedUser(user.name ?? '', this.cachedProse(user, rules, rulesKey).cleanedProse);
      },
    };
  }
  private pairedUserHashes(chat = this.host.chat, { pairedUserHash } = this.covenantContext(chat)) {
    const hashes = new Map<number, string>();
    chat.forEach((message, floorId) => {
      if (message.is_user) return;
      const hash = pairedUserHash(floorId - 1);
      if (hash !== undefined) hashes.set(floorId, hash);
    });
    return hashes;
  }
  private liveBranchPath(chat = this.host.chat) {
    const rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    return chat.map((message, floorId) => ({
      floorId, swipeId: message.swipe_id ?? 0, proseHash: this.cachedProse(message, rules, rulesKey).proseHash,
    }));
  }
  private branchSnapshot({ deltas = this.deltas, chat = this.host.chat, extractingFloor }: {
    deltas?: FloorDelta[]; chat?: ChatMessage[]; extractingFloor?: number;
  } = {}) {
    const liveBranchPath = this.liveBranchPath(chat);
    const liveProseHashes = new Map(liveBranchPath.map(({ floorId, proseHash }) => [floorId, proseHash]));
    const activeDeltas = new Map<number, FloorDelta>();
    const checkedDeltas = deltas.map(delta => {
      const { floorId, swipeId } = delta;
      const active = liveBranchPath[floorId]?.swipeId === swipeId;
      if (active && !this.matchesSwipeProse(chat[floorId], delta, liveProseHashes.get(floorId))) {
        delta = { ...delta, status: 'stale_edit', proseHash: '' };
      } else {
        const status = effectiveFloorDeltaStatus(delta) as FloorDelta['status'];
        if (status !== delta.status) delta = { ...delta, status };
      }
      if (active && (activeDeltas.get(floorId)?.extractedAt ?? -Infinity) <= delta.extractedAt) activeDeltas.set(floorId, delta);
      return delta;
    });
    // Only the floor being extracted adopts its edited text before the new Delta is committed.
    const branchProseHashes = new Map<number, string>();
    const branchPath = liveBranchPath.map(source => {
      const delta = activeDeltas.get(source.floorId);
      const proseHash = source.floorId !== extractingFloor && isFloorDeltaValid(delta) ? delta.proseHash : source.proseHash;
      branchProseHashes.set(source.floorId, proseHash);
      return proseHash === source.proseHash ? source : { ...source, proseHash };
    });
    return { checkedDeltas, activeDeltas, liveProseHashes, branchProseHashes, liveBranchPath, branchPath };
  }
  private branchPath(through?: number) {
    const { branchPath } = this.branchSnapshot();
    return through === undefined ? branchPath : branchPath.slice(0, through + 1);
  }
  private isLiveBranchCurrent(path: readonly SimulationSource[]): boolean {
    const chat = this.host.chat, rules = this.getEffectiveTagRules(), rulesKey = this.proseRulesKey(rules);
    return path.every(({ floorId, swipeId, proseHash }) => {
      const message = chat[floorId];
      return message && (message.swipe_id ?? 0) === swipeId && this.cachedProse(message, rules, rulesKey).proseHash === proseHash;
    });
  }
  private matchesSwipeProse(_message: ChatMessage, delta: FloorDelta, _currentHash?: string) {
    return !this.guardsSwipe(delta.chatId, delta.floorId, delta.swipeId);
  }
  private graphForPath(chatId: string, pinned?: SimulationSource[], deltas = this.deltas, overrides = this.overrides): ProjectedGraph {
    const graph = this.state.projectedGraph;
    const chat = pinned ? this.host.chat.slice(0, pinned.length) : this.host.chat;
    const context = this.covenantContext(chat);
    const { hiddenFloorIds } = context;
    const currentPairedUserProseHashes = this.pairedUserHashes(chat, context);
    const previous = graph && getProjectionSource(graph)?.options;
    const { branchPath, checkedDeltas, liveProseHashes, branchProseHashes } = this.branchSnapshot({ deltas, chat });
    if (!matchesExpectedBranch(branchPath, pinned)) throw new Error('当前对话分支已切换，请刷新后重试');
    if (deltas === this.deltas && overrides === this.overrides && graph?.chatId === chatId && graph.activeFloorSwipes.length === branchPath.length
      && branchPath.every(({ floorId, swipeId, proseHash }) => graph.activeFloorSwipes[floorId]?.swipeId === swipeId
        && graph.floorProseHashes?.get(floorId) === proseHash && previous?.currentProseHashes?.get(floorId) === liveProseHashes.get(floorId)
        && previous?.currentPairedUserProseHashes?.get(floorId) === currentPairedUserProseHashes.get(floorId)
        && !!previous?.hiddenFloorIds?.has(floorId) === hiddenFloorIds.has(floorId))) return graph;
    return projectGraph(chatId, branchPath, checkedDeltas, overrides, { currentProseHashes: liveProseHashes, branchProseHashes, hiddenFloorIds, currentPairedUserProseHashes });
  }
  private extractionPublished({ floorId, swipeId }: { floorId: number; swipeId: number }): boolean {
    const item = this.state.chronicle[floorId], message = this.host.chat[floorId];
    return !!message && (message.swipe_id ?? 0) === swipeId && item?.swipeId === swipeId && item.status === 'ok';
  }
  async extractPendingFloors(options?: { floorStart?: number; floorEnd?: number; skipSimulation?: boolean }): Promise<{
    processed: number; failed: number; skipped: number; cancelled: boolean; failedFloorId?: number; remaining?: number;
  }> {
    const generation = this.batchCancelGeneration, identity = this.captureChatIdentity();
    const cancelled = () => generation !== this.batchCancelGeneration || !this.isChatIdentityCurrent(identity) || this.disposed;
    const cancelledResult = { processed: 0, failed: 0, skipped: 0, cancelled: true };
    const start = options?.floorStart ?? 0, end = options?.floorEnd ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) throw new Error('楼层区间必须为合法整数，且 0 <= floorStart <= floorEnd');

    // Keep queued work behind the batch until refresh, deduplication and ordering are complete.
    const batch: ExtractionBatch = { chatId: identity.chatId, start, end, cancelled, skipSimulation: options?.skipSimulation === true };
    const failure = (failedFloorId: number, skipped: number, remaining: number, processed = 0) => {
      if (remaining > 0 && !batch.stop?.notified.has(remaining)) {
        batch.stop?.notified.add(remaining);
        this.toast('warning', `第 ${failedFloorId} 楼失败，已暂停剩余 ${remaining} 楼补抽`);
      }
      return { processed, failed: 1, skipped, cancelled: false, failedFloorId, remaining };
    };
    const selectFloors = () => {
      const extractable = this.state.chronicle.filter(item => isFloorAutoExtractable(item.floorId, this.host.chat[item.floorId], this.state.settings))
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
      if (included || this.state.chronicle[floorId]?.status === 'error') {
        return failure(floorId, skipped, pending.length - Number(included));
      }
    };
    this.preparingBatches.add(batch);
    let selection, outcomes;
    try {
      await this.ready;
      batch.chatId ??= this.host.chatId;
      let result = interrupted();
      if (result) return result;
      for (;;) {
        await this.refresh();
        result = interrupted();
        if (result) return result;
        selection = selectFloors();
        const running = this.currentJob, { pending, skipped } = selection;
        if (!running || this.jobs.get(running.id) !== running || running.chatId !== batch.chatId || !pending.length || running.floorId <= pending[0].floorId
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
      const ordered = this.queue.filter(job => job.batches.size).sort((a, b) => a.floorId - b.floorId);
      let index = 0;
      this.queue = this.queue.map(job => job.batches.size ? ordered[index++] : job);
      this.publishJobs();
    } finally {
      this.preparingBatches.delete(batch);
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
  reextractFloor(floorId: number): Promise<void> { return this.extractFloor(floorId, { force: true }); }
  cancelActiveJobs(): void {
    this.batchCancelGeneration++;
    this.preparingBatches.clear();
    for (const pending of this.settleTimers) pending.cancel();
    this.settleTimers.clear();
    this.currentAbort?.abort(new DOMException('抽取已取消', 'AbortError'));
    for (const job of this.queue) { this.jobs.delete(job.id); job.reject(new DOMException('抽取已取消', 'AbortError')); }
    this.queue = []; this.jobs.clear();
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
      this.finishRollDecision(null);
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
  private askRollRecallChoice(generationType: 'swipe' | 'regenerate', reusableCandidate: RecallSnapshot, signal: AbortSignal): Promise<RollRecallChoice | null> {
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
    if (!this.isChatIdentityCurrent(identity) || this.strictDraftUnavailable()) return null;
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
      // The workbench can inspect hidden assistant history, but paired player quotes remain private.
      const hiddenFloorIds = plan.hiddenFloorIds.filter(id => this.host.chat[id]?.is_user);
      const turn = this.prepareTurn(this.state.projectedGraph, { ...plan, hiddenFloorIds }, queryOverride);
      const snapshot = await this.computeRecall('preview', turn, plan, revision, abort, chat, rollback => { rollbackSavedRecall = rollback; });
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
  private computeDeltaOverrideContentKey(chatId: string, chapters = this.state.chapters, deltas = this.deltas): string {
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
      mixStr(d.key);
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
      mixStr(chapter.sourceDeltaHash); mixStr(chapter.swipeSignature);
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
    for (const p of fullPaths) {
      mixNum(p.floorId);
      mixNum(p.swipeId);
      mixNum(hiddenFloors.has(p.floorId) ? 1 : 0);
      mixStr(liveProseHashes.get(p.floorId));
      mixStr(branchProseHashes.get(p.floorId));
      mixStr(currentPairedUserProseHashes.get(p.floorId));
    }
    mixStr(this.computeDeltaOverrideContentKey(chatId));
    return `${chatId}::${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }
  private getOrBuildHistoricalGraph(projected: ProjectedGraph, plan: TruncationPlan, cache = true): { graph: ProjectedGraph; authorityGraph: ProjectedGraph } {
    const hidden = new Set(plan.hiddenFloorIds);
    const historical = new Set(plan.truncatedFloorIds.filter(id => !hidden.has(id)));
    const firstTruncatedFloor = Math.min(Infinity, ...historical);
    const entityOnlyFloors = new Set(plan.sentFloorIds.filter(floorId => historical.size > 0 && floorId < firstTruncatedFloor));
    const maxFloor = Math.max(-1, ...plan.sentFloorIds, ...historical);
    // Later Swipes identify the branch of a revocation even when its floor is outside the recall window.
    const fullBranchFloorSwipes = projected.activeFloorSwipes;
    const fullPaths = fullBranchFloorSwipes.filter(path => path.floorId <= maxFloor && !hidden.has(path.floorId));
    const paths = fullPaths.filter(path => historical.has(path.floorId) || entityOnlyFloors.has(path.floorId));
    const provenance = getProjectionSource(projected);
    const liveProseHashes = provenance?.options.currentProseHashes ?? this.branchSnapshot().liveProseHashes;
    const branchProseHashes = provenance?.options.branchProseHashes ?? projected.floorProseHashes ?? liveProseHashes;
    const currentPairedUserProseHashes = provenance?.options.currentPairedUserProseHashes ?? this.pairedUserHashes();
    const cacheKey = cache ? this.computeHistoricalGraphCacheKey(projected.chatId, paths, entityOnlyFloors, maxFloor, fullBranchFloorSwipes, liveProseHashes, branchProseHashes, currentPairedUserProseHashes, hidden) : '';
    const cached = cache && this.historicalGraphCache.get(cacheKey);
    if (cached) {
      this.historicalGraphCache.delete(cacheKey);
      this.historicalGraphCache.set(cacheKey, cached);
      return cached;
    }
    const source = provenance?.deltas ?? this.deltas;
    // Paired evidence belongs to an assistant Delta but cites the player's floor.
    // Remove it before projection so a later as-of replay cannot restore it.
    const deltas = !hidden.size ? source : source.map(delta => {
      if (!hidden.has(delta.floorId - 1)) return delta;
      const removed = delta.evidenceSpans.filter(span => hidden.has(span.floorId));
      if (!delta.pairedUserProseHash && !removed.length) return delta;
      const hiddenText = removed.map(span => span.text).join('');
      return { ...delta, continuityAlerts: [], evidenceSpans: delta.evidenceSpans.filter(span => !hidden.has(span.floorId)),
        upsertEvents: delta.upsertEvents.map(event => ({ ...event, verbatimQuotes: event.verbatimQuotes.filter(quote => !hiddenText.includes(quote)) })) };
    });
    const projection = { currentProseHashes: liveProseHashes, branchProseHashes, currentPairedUserProseHashes, branchFloorSwipes: fullBranchFloorSwipes, hiddenFloorIds: hidden };
    const authorityGraph = fullPaths.length === fullBranchFloorSwipes.length
      ? projected
      : projectGraphAsOfFloor(projected.chatId, fullPaths, deltas, Math.max(0, maxFloor), this.overrides,
        { ...projection, historical: true, preserveDeletions: true });
    const graph = projectGraph(projected.chatId, paths, deltas, authorityGraph.manualOverrides, { ...projection, entityOnlyFloors });
    graph.timeline = authorityGraph.timeline;
    const entry = { graph, authorityGraph };
    if (!cache) return entry;
    this.historicalGraphCache.set(cacheKey, entry);
    if (this.historicalGraphCache.size > MemoGraphRuntimeController.MAX_HISTORICAL_GRAPH_CACHE) {
      const oldestKey = this.historicalGraphCache.keys().next().value;
      if (oldestKey !== undefined) this.historicalGraphCache.delete(oldestKey);
    }
    return entry;
  }
  private prepareTurn(projected: ProjectedGraph, plan: TruncationPlan, queryOverride?: string, apiView?: { perspective?: RecallPerspective }) {
    const { graph, authorityGraph: historicalAuthority } = this.getOrBuildHistoricalGraph(projected, plan, !apiView);
    const authorityGraph = historicalAuthority.activeFloorSwipes.length === projected.activeFloorSwipes.length ? projected : historicalAuthority;
    const { chatId } = authorityGraph;
    const effectiveMaxFloor = authorityGraph.activeFloorSwipes.at(-1)?.floorId ?? -1;
    const sentFloorIds = [...plan.sentFloorIds].reverse();
    const sentFloorSet = new Set(plan.sentFloorIds);
    const queryFloorId = sentFloorIds.find(id => this.host.chat[id]?.is_user)
      ?? sentFloorIds.find(id => !!this.host.chat[id]) ?? -1;
    const queryMessage = this.host.chat[queryFloorId];
    const rawQueryText = queryOverride ?? (queryMessage ? this.cachedProse(queryMessage).cleanedProse : '');
    const settings = this.state.settings;
    let latestAssistantId = sentFloorIds.find(id => !this.host.chat[id]?.is_user);
    if (queryMessage?.is_user && queryFloorId === effectiveMaxFloor && shortReplyContext({ latestUserText: rawQueryText }) !== undefined) {
      // The question may be just outside a one-message send window.
      for (let index = authorityGraph.activeFloorSwipes.length - 2; index >= 0; index--) {
        const id = authorityGraph.activeFloorSwipes[index].floorId;
        if (!this.host.chat[id].is_user) { latestAssistantId = id; break; }
      }
    }
    const latestAssistantText = latestAssistantId === undefined ? '' : this.cachedProse(this.host.chat[latestAssistantId]).cleanedProse;
    const recentFloors = plan.sentFloorIds.slice(-3).filter(id => id !== queryFloorId);
    const recent = recentFloors.map(id => this.cachedProse(this.host.chat[id]).cleanedProse);
    const live = this.state.projectedCovenants;
    const covenantsFor = (view: ProjectedGraph) => {
      if (!live || view === this.state.projectedGraph) return live;
      // Visibility removes content, but an unrelated hidden floor still identifies the branch of a veto or revocation.
      const through = view.activeFloorSwipes.at(-1)?.floorId ?? -1;
      return projectCovenants({ graph: view, deltas: this.deltas, manualOverrides: live.manualOverrides, ...this.covenantContext(),
        activeFloorSwipes: projected.activeFloorSwipes.filter(source => source.floorId <= through), activeProseHashes: projected.floorProseHashes });
    };
    let projectedCovenants = covenantsFor(authorityGraph);
    const awaiting = () => !!projectedCovenants && isCovenantStageEnabledForChat(settings.covenant, chatId) && [...projectedCovenants.covenants.values()]
      .some(record => !record.vetoed && record.lifecycle === 'awaiting_response');
    const initialIntent = classifyRecallIntent({ latestUserText: rawQueryText, latestAssistantText, recentTexts: recent,
      hasAwaitingCovenant: awaiting(), graph: authorityGraph });
    const currentFloorDeliveries = covenantsFor(projected)?.deliveries.filter(item => item.floorId === effectiveMaxFloor);
    const bound = initialIntent.timeConstraint?.asOfFloor ?? initialIntent.timeConstraint?.toFloor;
    const authorityForCheck = bound === undefined || effectiveMaxFloor < 0 ? authorityGraph
      : sliceProjectedGraphAsOfFloor(authorityGraph, Math.min(bound, effectiveMaxFloor), { preserveDeletions: true });
    if (authorityForCheck !== authorityGraph) projectedCovenants = covenantsFor(authorityForCheck);
    const turnContext = resolveTurnStageContext({ chatId, authorityGraph: authorityForCheck, effectiveMaxFloor, initialIntent,
      queryText: rawQueryText, recentTexts: recent, covenants: projectedCovenants, covenantSettings: settings.covenant,
      userName: this.host.userName, characterName: this.host.characterName, draftedSpeakerName: this.state.draftedSpeakerName });
    const perspective = apiView?.perspective ?? turnContext.perspective;
    const upperFloor = turnContext.asOfFloor, fromFloor = initialIntent.timeConstraint?.fromFloor;
    const projectedSimulation = authorityForCheck === this.state.projectedGraph ? this.state.projectedSimulation
      : this.simulationLedger && this.projectWorld(authorityForCheck, this.simulationLedger);
    const activeDeltasByFloor = new Map<number, FloorDelta>();
    for (const delta of this.deltas) {
      if (delta.chatId !== chatId || delta.swipeId !== (this.host.chat[delta.floorId]?.swipe_id ?? 0)) continue;
      const latest = activeDeltasByFloor.get(delta.floorId);
      if (!latest || latest.extractedAt <= delta.extractedAt) activeDeltasByFloor.set(delta.floorId, delta);
    }
    const deletedEventFloors = collectDeletedEventFloors(authorityForCheck, [...activeDeltasByFloor.values()]);
    const checkFloorProseAllowed = (floorId: number): boolean => {
      if (deletedEventFloors.has(floorId)) return false;
      if (upperFloor !== undefined && floorId > upperFloor || fromFloor !== undefined && floorId < fromFloor) return false;
      const message = this.host.chat[floorId];
      if (!message) return false;
      const text = this.cachedProse(message).cleanedProse;
      const delta = activeDeltasByFloor.get(floorId);
      if (delta && (!isFloorDeltaValid(delta)
        || delta.upsertEvents.some(event => this.overrides.deletedEventIds.includes(event.id) || !authorityForCheck.events.has(event.id)))) return false;
      if (perspective.mode === 'character') {
        if (!delta) return false;
        const events = [...authorityForCheck.events.values()].filter(event => event.floorId === floorId);
        const view = filterByPerspective(authorityForCheck, perspective, {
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
    const recentTexts = recentFloors.flatMap((floorId, index) => isFloorProseAllowed(floorId) ? [recent[index]] : []);
    if (queryText.trim()) recentTexts.push(queryText);
    const deltas = this.deltas.filter(delta => sentFloorSet.has(delta.floorId)
      && (!(perspective.mode === 'character' || upperFloor !== undefined || fromFloor !== undefined || safeQueryText !== rawQueryText)
        || isFloorProseAllowed(delta.floorId)));
    const branchSignature = projected === this.state.projectedGraph && plan.hiddenFloorIds === this.state.truncationPlan?.hiddenFloorIds
      ? this.branchSignature : branchSignatureFor(projected, new Set(plan.hiddenFloorIds));
    let localGraph: ProjectedGraph | undefined;
    return { chatId, branchSignature, planSignature: truncationSignatureFor(plan), graph, authorityGraph, authorityForCheck,
      get localGraph() { return localGraph ??= visibleRecallGraph(authorityForCheck, authorityForCheck, perspective, upperFloor); },
      turnContext, initialIntent, projectedCovenants, projectedSimulation, currentFloorDeliveries,
      covenantResetEpoch: this.covenantResetEpoch, simResetEpoch: this.simResetEpoch,
      hasAwaitingCovenant: awaiting(), queryText, recentTexts, deltas, sanitized: queryText !== rawQueryText,
      latestAssistantText: latestAssistantId !== undefined && isFloorProseAllowed(latestAssistantId) ? latestAssistantText : '' };
  }
  private computeRollContextKey(turn: PreparedTurn, plan: TruncationPlan, settings: MemoGraphSettings): string {
    const { perspective, asOfFloor, effectiveMaxFloor } = turn.turnContext;
    // A background extraction of the reply being replaced must not change its input history.
    const active = new Map(turn.authorityGraph.activeFloorSwipes.map(path => [path.floorId, path.swipeId]));
    const deltas = this.deltas.filter(delta => delta.chatId === turn.chatId && delta.floorId <= effectiveMaxFloor
      && active.get(delta.floorId) === delta.swipeId && isFloorDeltaValid(delta));
    const historyKey = this.computeDeltaOverrideContentKey(turn.chatId, this.recallChapters(plan), deltas);
    const { rollRecallMode, queryRewritePresetId, decisionPresetId, ...retrieval } = settings.retrieval;
    const { rewritePreset, decisionPreset, embedding, rerankPreset } = retrievalPresets(settings);
    // A restriction can itself be hidden from the speaker while still blocking other evidence.
    const restrictions = perspective.mode === 'character' && {
      edges: Object.fromEntries([...turn.authorityForCheck.edges].filter(([, edge]) =>
        ['KNOWS', 'UNAWARE_OF', 'CONCEALS', 'MISBELIEVES'].includes(edge.kind))),
      secretTerms: [...turn.turnContext.perspectiveView.secretTerms].sort(),
      secretFloors: [...turn.turnContext.perspectiveView.secretFloors].sort((a, b) => a - b),
    };
    return hashJson([
      turn.chatId, turn.planSignature, branchSignatureFor(turn.authorityGraph, new Set(plan.hiddenFloorIds)),
      historyKey, rollProjection(turn.graph), rollProjection(turn.localGraph), restrictions,
      turn.queryText, turn.latestAssistantText, turn.recentTexts, turn.hasAwaitingCovenant, turn.sanitized,
      perspective.mode, perspective.entityIds?.slice().sort(), this.state.draftedSpeakerName,
      turn.initialIntent.timeConstraint, asOfFloor, effectiveMaxFloor,
      settings.budget, settings.truncation, settings.compatibility.fenceWireForGuards, settings.compatibility.stripInvisibleChars,
      settings.covenant.epistemicGuardMode, settings.covenant.enabled,
      rollLlmConfig(rewritePreset), rollLlmConfig(decisionPreset),
      rewritePreset || decisionPreset ? resolveEffectiveLlmGuard(settings.llmGuard).effective : undefined,
      settings.activeEmbeddingPresetId, embedding && [resolveApiEndpoint(embedding.baseUrl, { kind: 'embedding' }).url,
        embedding.model, embedding.dimensions, embedding.timeoutSec, embedding.excludedParams],
      settings.activeRerankPresetId, rerankPreset && [resolveApiEndpoint(rerankPreset.baseUrl, { kind: 'rerank' }).url,
        rerankPreset.model, rerankPreset.topN, rerankPreset.scoreThreshold, rerankPreset.timeoutSec, rerankPreset.excludedParams],
      retrieval, this.proseRulesKey(this.getEffectiveTagRules()),
    ]);
  }
  private reusableRollRecall(chatId: string, rollContextKey: string, plan: TruncationPlan): RecallSnapshot | undefined {
    const candidate = this.lastGenerationRecall;
    if (candidate?.chatId !== chatId || !candidate.rollContextKey || candidate.rollContextKey !== rollContextKey) return;
    const chapters = new Set(this.recallChapters(plan).map(chapter => chapter.id));
    if (candidate.activatedChapterIds?.some(id => !chapters.has(id))
      || candidate.seedScores.some(score => score.nodeType === 'chapter' && !chapters.has(score.nodeId))) return;
    return candidate;
  }
  private async fitsRollBudget(wireText: string, totalBudget: number): Promise<boolean> {
    try {
      const hostTokens = await this.host.countTokens(wireText, { throwOnError: true });
      return Math.max(estimateTokens(wireText), hostTokens ?? 0) <= totalBudget;
    } catch (error) {
      this.logger.log('warn', 'recall', 'Roll 复核 Token 失败，重新召回', error);
      return false;
    }
  }
  private async computeRecall(lane: RecallLane, turn: PreparedTurn, plan: TruncationPlan, revision: number, abort: AbortController, initialChat: NonNullable<RecallLaneState['chat']>, onSaved?: (rollback: () => Promise<void>) => void): Promise<RecallSnapshot | null> {
    const state = this.recallLanes[lane];
    if (revision !== state.revision) return null;
    const startGraphRevision = this.graphRevision;
    const startGraphContentVersion = this.graphContentVersion;
    const contentStale = () => this.graphContentVersion !== startGraphContentVersion;
    const chatChanged = () => this.hasChatMessagesChanged(initialChat);
    const { settings } = this.state;
    const { chatId, graph, authorityGraph, authorityForCheck, turnContext, initialIntent, queryText, recentTexts } = turn;
    const { asOfFloor: upperFloor, perspective } = turnContext, fromFloor = initialIntent.timeConstraint?.fromFloor;
    const nextOptions = {
      intent: initialIntent, authorityGraph,
      ...(perspective.mode === 'character' ? { perspective } : {}),
      // A range already carries its upper bound. An explicit override would erase its lower bound.
      ...(fromFloor === undefined ? { asOfFloor: upperFloor } : {}),
      usePmi: false, usePrf: false,
    };
    const { localGraph } = turn;
    const local = buildLocalRecallContext({ latestUserText: queryText, recentTexts, latestAssistantText: turn.latestAssistantText,
      hasAwaitingCovenant: turn.hasAwaitingCovenant, truncationPlan: plan, deltas: turn.deltas, graph: localGraph });
    nextOptions.intent = turn.sanitized ? initialIntent : local.intent;
    // A sanitized assistant turn can legitimately have no text on Swipe.
    const silent = !!queryText.trim() && local.intent.primary === 'low_info' && local.queries.length === 0;
    let queries = local.queries, rewrittenQueries: string[] = [], plannerEntityIds: string[] = [], plannerLoopIds: string[] = [];
    let prepared: PreparedRecallCandidates | undefined;
    let decisionResult: RecallDecisionResult | undefined;
    const chapters = this.recallChapters(plan);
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
      const { rewritePreset, decisionPreset, embedding: preset, rerankPreset } = retrievalPresets(settings);
      if (!silent && plan.farTruncatedFloorIds.length > 0 && rewritePreset) {
        try {
          let plannerGraph = upperFloor === undefined ? graph : sliceProjectedGraphAsOfFloor(graph, upperFloor, {
            historical: authorityGraph.activeFloorSwipes.some(path => path.floorId > upperFloor)
              || getProjectionSource(authorityGraph)?.deltas.some(delta => delta.floorId > upperFloor),
            preserveDeletions: true,
          });
          plannerGraph = { ...plannerGraph,
            events: new Map([...plannerGraph.events].filter(([, event]) => fromFloor === undefined || event.floorId >= fromFloor)
              .map(([id, event]) => [id, { ...event, openLoop: authorityForCheck.events.get(id)?.openLoop }])),
            edges: new Map([...plannerGraph.edges].filter(([, edge]) => fromFloor === undefined || edge.sourceFloor >= fromFloor)),
          };
          plannerGraph.spans = new Map([...plannerGraph.spans].filter(([, span]) => (fromFloor === undefined || span.floorId >= fromFloor)
            && span.eventIds.every(id => plannerGraph.events.has(id))));
          plannerGraph = visibleRecallGraph(plannerGraph, authorityForCheck, perspective, upperFloor);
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
          if (this.state.projectedGraph === authorityGraph) this.residentVectors.set(authorityGraph, nodeEmbeddings);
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
      const request = { nextOptions, chapters, queryText, recentTexts, latestAssistantText: turn.latestAssistantText, hasAwaitingCovenant: turn.hasAwaitingCovenant,
        queries, rewrittenQueries, usedQueryRewrite: rewrittenQueries.length > 0,
        queryEmbeddings, nodeEmbeddings, activeEntityAnchors: local.activeEntityAnchors, plannerEntityIds, plannerLoopIds, truncationPlan: plan, budget: settings.budget };
      prepared = prepareRecallCandidates(graph, request);
      if (plan.farTruncatedFloorIds.length > 0 && rerankPreset) {
        const documents = selectRerankCandidates(graph, request, prepared);
        if (documents.length) {
          if (!await awaitPendingRefreshIfNeeded()) return null;
          try {
            const scores = await this.rerank.rerank(rerankPreset, prepared.queries.join('\n'), documents.map(document => document.text), abort.signal);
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
      if (!silent && plan.farTruncatedFloorIds.length > 0 && decisionPreset) {
        const candidates = selectDecisionCandidates(graph, { ...request, rerankScores }, prepared, settings.retrieval.decisionMaxCandidates);
        if (candidates.events.length || candidates.chapters.length) {
          if (!await awaitPendingRefreshIfNeeded()) return null;
          try {
            decisionResult = await decideRecallSelection(this.llm, decisionPreset, { queryText, recentTexts, activeEntityNames: [...new Set([
              ...local.activeEntityAnchors.map(anchor => anchor.entityId), ...plannerEntityIds,
            ])].flatMap(id => {
              const entity = prepared!.entities.get(id) ?? localGraph.entities.get(id);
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
      const result = recall(graph, { nextOptions, decisionResult, decisionAllowSkipRecall: settings.retrieval.decisionAllowSkipRecall, chapters, queryText, recentTexts,
        latestAssistantText: turn.latestAssistantText, hasAwaitingCovenant: turn.hasAwaitingCovenant, queries, queryEmbeddings, nodeEmbeddings, activeEntityAnchors: local.activeEntityAnchors, plannerEntityIds, plannerLoopIds, rewrittenQueries, usedQueryRewrite: rewrittenQueries.length > 0, rerankScores, rerankThreshold, truncationPlan: plan, budget: { ...budget, totalTokens: encodingBudget } }, this.logger, prepared);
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
    if (lane === 'generation') {
      // A preview of the same query can share the timestamp used by recall() for its ID.
      // rollContextKey is persisted only after prompt delivery succeeds, so no reader can reuse an uninjected snapshot.
      snapshot.id += `_g${revision}`;
    }
    let evictedRecalls: RecallSnapshot[] | undefined;
    let rolledBack = false;
    const rollbackSavedRecall = async () => {
      if (rolledBack) return;
      rolledBack = true;
      try {
        if (evictedRecalls !== undefined) await this.storage.rollbackRecall(snapshot.id, evictedRecalls);
      } catch (error) {
        this.logger.log('error', 'recall', '召回快照回滚失败', error);
      }
      if (this.state.lastRecall === snapshot) this.setState({ lastRecall: null });
    };
    onSaved?.(rollbackSavedRecall);
    try { evictedRecalls = await this.storage.saveRecall(snapshot, abort.signal, () => stale() || contentStale()); }
    catch (error) {
      if (stale()) return null;
      if (contentStale()) return lane === 'generation' ? null : snapshot;
      this.toast('warning', `召回快照保存失败，仍继续注入记忆：${redactText(String(error))}`);
    }
    if (!await awaitPendingRefreshIfNeeded(true) || stale() || contentStale()) {
      await rollbackSavedRecall();
      return stale() || lane === 'generation' ? null : snapshot;
    }
    this.rememberSnapshot(snapshot, turn);
    this.setState({ lastRecall: snapshot });
    if (stale() || contentStale() || (this.refreshRevision !== this.publishedRefreshRevision && !await awaitPendingRefreshIfNeeded(true))) {
      await rollbackSavedRecall();
      return stale() || lane === 'generation' ? null : snapshot;
    }
    return snapshot;
  }
  private recordDelivery(turn: PreparedTurn, stage: CognitiveStageSnapshot | null, world: SimulationInjectionSnapshot | null): void {
    const opportunity = stage?.opportunity, injectedWorldItemIds = world?.injectedItemIds ?? [];
    if (!turn.projectedCovenants || (!opportunity && !injectedWorldItemIds.length) || !this.host.getContext()?.setExtensionPrompt) return;
    const { chatId, authorityGraph, turnContext } = turn;
    const sourcePath = authorityGraph.activeFloorSwipes.map(path => ({ ...path, proseHash: authorityGraph.floorProseHashes?.get(path.floorId) }));
    const liveProseHashes = getProjectionSource(authorityGraph)?.options.currentProseHashes;
    const liveBranchPath = sourcePath.map(path => ({ ...path, proseHash: liveProseHashes?.get(path.floorId) }));
    const source = sourcePath.at(-1);
    if (!source) return;
    const createdAt = nextCovenantCreatedAt(turn.projectedCovenants.manualOverrides);
    const delivery: StageDeliveryRecord = {
      id: `delivery::${source.floorId}::${source.swipeId}::${createdAt}`, createdAt, floorId: source.floorId, swipeId: source.swipeId,
      sourcePath, speakerEntityId: turnContext.speakerEntityId, perspectiveMode: turnContext.perspective.mode,
      perspectiveEntityIds: turnContext.perspective.entityIds ?? [], injectedWorldItemIds,
      ...(opportunity ? { injectedCovenantId: opportunity.covenantId, covenantMode: opportunity.mode } : {}),
    };
    const identity = this.captureChatIdentity(), { signal } = this.overrideAbort;
    const current = () => !this.disposed && !signal.aborted && chatId === this.host.chatId && this.isChatIdentityCurrent(identity)
      && turn.covenantResetEpoch === this.covenantResetEpoch && turn.simResetEpoch === this.simResetEpoch && this.isLiveBranchCurrent(liveBranchPath);
    if (!current()) return;
    void this.storage.recordStageDelivery(chatId, delivery, undefined, signal, current).then(() => {
      // A local preview can run before the next refresh reads the committed receipt.
      const live = this.state.projectedCovenants;
      if (!current() || live?.chatId !== chatId || live.deliveries.some(item => item.id === delivery.id)) return;
      this.setState({ projectedCovenants: { ...live, deliveries: [...live.deliveries, delivery] } });
    }).catch(error => { if (current()) this.logger.log('warn', 'stage', '舞台投递记录保存失败', error); });
  }
  async generateInterceptor(chatCopy: ChatMessage[], generationType?: string): Promise<void> {
    this.cancelRecallLane('generation');
    const lane = this.recallLanes.generation, entryRevision = lane.revision;
    const identity = this.captureChatIdentity();
    await this.ready;
    if (entryRevision !== lane.revision || !this.isChatIdentityCurrent(identity) || this.disposed) return;
    const chatId = this.host.chatId;
    if (chatId && this.loadedChatId !== null && this.loadedChatId !== chatId) this.clearLoadedChat();
    this.cancelRecallLane('preview');
    const revision = lane.revision;
    const settings = this.state.settings;
    const isRoll = generationType === 'swipe' || generationType === 'regenerate';
    let decision: { key: string; choice: RollRecallChoice } | undefined;
    this.clearSimulationPrompt();
    this.clearStagePrompt();
    this.host.setMemoryPrompt('', settings);
    if (!settings.enabled || !chatId) return;
    if (chatCopy === this.host.chat && settings.truncation.mode !== 'disabled') throw new Error('宿主传入原始 chat；ChronoWeave 拒绝修改原始记录');
    const initialChat = this.captureChatMessages(), abort = new AbortController();
    lane.abort = abort; lane.chat = initialChat;
    let resolve!: (snapshot: RecallSnapshot | null) => void;
    const promise = new Promise<RecallSnapshot | null>(success => { resolve = success; });
    const refreshPromise = this.refresh();
    const generation = { chatId, truncationMode: settings.truncation.mode, refreshPromise, promise, resolve };
    this.activeGeneration = generation;
    const previousGenerationRecall = this.lastGenerationRecall;
    let rollbackSavedRecall: (() => Promise<void>) | undefined;
    let snapshot: RecallSnapshot | null = null;
    let injected = false;
    let generationPlan = this.truncationPlan(generationType === 'regenerate' && this.regenerationRemoved ? undefined : generationType, chatCopy);
    try {
      try { await refreshPromise; }
      catch (error) {
        if (abort.signal.aborted || revision !== lane.revision || this.hasChatMessagesChanged(initialChat) || this.disposed || chatId !== this.host.chatId || !this.state.settings.enabled) return;
        throw error;
      }
      let writes, covenantWrites;
      do {
        writes = this.simulationWrites; covenantWrites = this.covenantWrites;
        await Promise.all([writes, covenantWrites]);
      } while (writes !== this.simulationWrites || covenantWrites !== this.covenantWrites);
      if (abort.signal.aborted || revision !== lane.revision || this.hasChatMessagesChanged(initialChat) || this.disposed || !chatId || chatId !== this.host.chatId || this.loadedChatId !== chatId || !this.state.settings.enabled || !this.state.truncationPlan) return;
      if (this.strictDraftUnavailable()) return;
      const speaker = this.state.draftedSpeakerName;
      // Changes to operational settings already invalidate the lane. Remembering a Roll choice keeps it live.
      const cancelled = () => abort.signal.aborted || revision !== lane.revision || this.hasChatMessagesChanged(initialChat)
        || this.disposed || !this.isChatIdentityCurrent(identity) || chatId !== this.host.chatId || !this.state.settings.enabled
        || speaker !== this.state.draftedSpeakerName;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (cancelled()) return;
        const plan = this.truncationPlan(generationType === 'regenerate' && this.regenerationRemoved ? undefined : generationType, chatCopy);
        generationPlan = plan;
        this.logger.log('info', 'truncator', '生成拦截计划', { generationType, sent: plan.sentFloorIds, truncated: plan.truncatedFloorIds, bridge: plan.bridgeFloorIds, far: plan.farTruncatedFloorIds });
        this.setState({ truncationPlan: plan });
        if (cancelled() || !this.state.projectedGraph) return;
        const graphRevision = this.graphRevision, contentVersion = this.graphContentVersion;
        const injectionRevision = this.simulationInjectionRevision, projectionVersion = this.projectionVersion;
        // A remote veto can change the projection without changing the memory graph.
        const staleProjection = () => cancelled() || projectionVersion !== this.projectionVersion;
        const staleWorld = () => staleProjection() || injectionRevision !== this.simulationInjectionRevision;
        const turn = this.prepareTurn(this.state.projectedGraph, plan);
        const rollContextKey = this.computeRollContextKey(turn, plan, settings);
        const mode = this.state.settings.retrieval.rollRecallMode;
        const totalBudget = Math.max(0, Math.floor(settings.budget.totalTokens));
        let reusableCandidate = isRoll && mode !== 'rerun' ? this.reusableRollRecall(chatId, rollContextKey, plan) : undefined;
        if (reusableCandidate?.wireText) {
          if (!await this.fitsRollBudget(reusableCandidate.wireText, totalBudget)) reusableCandidate = undefined;
          if (cancelled()) return;
          if (staleProjection()) continue;
        }
        if (isRoll && mode !== 'rerun' && !reusableCandidate) {
          this.logger.log('info', 'recall', 'Roll 未命中可复用记忆，已自动重新召回', { generationType, mode });
        }
        if (isRoll && mode === 'ask' && reusableCandidate && decision?.key !== rollContextKey) {
          const choice = await this.askRollRecallChoice(generationType, reusableCandidate, abort.signal);
          if (!choice || cancelled()) return;
          decision = { key: rollContextKey, choice };
          if (staleProjection()) continue;
          // The host model can change independently while the prompt is open.
          if (choice === 'reuse' && reusableCandidate.wireText) {
            if (!await this.fitsRollBudget(reusableCandidate.wireText, totalBudget)) reusableCandidate = undefined;
            if (cancelled()) return;
            if (staleProjection()) continue;
          }
        }
        const world = await this.simulationInjectionSnapshot(turn, staleWorld);
        if (cancelled()) return;
        let reusedOnRoll = false;
        if (reusableCandidate && (mode === 'reuse' || decision?.choice === 'reuse')) {
          const reusedSnapshot = { ...structuredClone(reusableCandidate), truncationPlan: plan, rollContextKey,
            reusedOnRoll: true, reusedFromRecallId: reusableCandidate.reusedFromRecallId ?? reusableCandidate.id };
          this.rememberSnapshot(reusedSnapshot, turn);
          this.logger.log('info', 'recall', 'Roll 沿用上次召回记忆', { generationType, recallId: reusedSnapshot.reusedFromRecallId, totalUsed: reusedSnapshot.tokenUsage.totalUsed });
          snapshot = reusedSnapshot;
          reusedOnRoll = true;
        } else {
          snapshot = await this.computeRecall('generation', turn, plan, revision, abort, initialChat, rollback => { rollbackSavedRecall = rollback; });
        }
        const briefing = snapshot && !staleProjection() ? await this.stageSnapshot(turn, snapshot, staleProjection) : null;
        if (snapshot) {
          const { isCancelled, isContentStale } = await this.checkPublishedRecall(abort, cancelled, graphRevision, contentVersion);
          if (isCancelled || isContentStale) {
            snapshot = null;
            if (isCancelled) return;
          }
        }
        if (cancelled()) return;
        if (this.graphRevision !== graphRevision || this.graphContentVersion !== contentVersion) snapshot = null;
        if (!snapshot) {
          await rollbackSavedRecall?.();
          rollbackSavedRecall = undefined;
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
        const simulation = staleWorld() ? null : world;
        const stage = staleProjection() ? null : briefing;
        const deliverySettings = this.state.settings;
        this.host.setSimulationPrompt(simulation?.promptText ?? '', deliverySettings);
        this.host.setStagePrompt(stage?.promptText ?? '', deliverySettings);
        this.host.setMemoryPrompt(snapshot.wireText, deliverySettings);
        injected = true;
        snapshot.rollContextKey = rollContextKey;
        this.lastGenerationRecall = snapshot;
        this.setState({ lastRecall: snapshot, lastSimulationInjection: simulation, lastStageBriefing: stage });
        this.recordDelivery(turn, stage, simulation);
        if (!reusedOnRoll) {
          try {
            await this.storage.commitGenerationRecall(chatId, snapshot.id, rollContextKey, () => this.disposed);
          } catch (error) {
            this.logger.log('warn', 'recall', '提交生成召回缓存失败', error);
          }
        }
        return;
      }
    } catch (error) {
      if (this.activeGeneration !== generation || !this.isChatIdentityCurrent(identity) || this.disposed) return;
      this.clearMemoryPrompt();
      throw error;
    } finally {
      if (!injected && rollbackSavedRecall) {
        await rollbackSavedRecall();
        if (snapshot && this.lastGenerationRecall?.id === snapshot.id && this.activeGeneration === generation) {
          this.lastGenerationRecall = previousGenerationRecall;
        }
      }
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
      generation.resolve(injected ? snapshot : null);
      if (this.activeGeneration === generation) this.activeGeneration = undefined;
    }
  }
  applyManualEdit(action: ManualEditAction, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    return this.applyManualOverride(action, options);
  }
  async applyManualOverride(action: ManualOverrideAction, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    const pendingGrant = 'edgeId' in action && isAlertKnowledgeId(action.edgeId)
      ? { action, chatId: this.host.chatId, liveBranchPath: this.liveBranchPath() } : undefined;
    await this.ready;
    const branchChanged = (): never => {
      void this.refresh().catch(error => this.reportError(error));
      throw new Error('当前对话分支已切换，请刷新后重试');
    };
    const graph = this.state.projectedGraph;
    const chatId = this.host.chatId;
    if (pendingGrant && (pendingGrant.chatId !== chatId || !this.isLiveBranchCurrent(pendingGrant.liveBranchPath))) branchChanged();
    if (!graph || !chatId || this.loadedChatId === null || this.loadedChatId !== chatId || graph.chatId !== this.loadedChatId) throw new Error('聊天尚未加载完成或已切换，拒绝写入人工修正');
    const grantEdit = pendingGrant && { ...pendingGrant, branchPath: this.branchPath() };
    const grantCurrent = () => !grantEdit || (this.host.chatId === grantEdit.chatId && this.isLiveBranchCurrent(grantEdit.liveBranchPath)
      && matchesExpectedBranch(this.branchPath(), grantEdit.branchPath));
    const checkBranch = () => {
      if (!grantCurrent() || (options?.expectedBranch && !matchesExpectedBranch(grantEdit?.branchPath ?? this.branchPath(), options.expectedBranch))) branchChanged();
    };
    checkBranch();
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
      case 'toggle_lock_edge': if (!grantEdit && !graph.edges.has(action.edgeId)) throw new Error('节点不存在'); break;
    }
    this.cancelAllRecalls();
    this.graphRevision++;
    this.clearStagePrompt();
    this.host.setMemoryPrompt('', this.state.settings);
    const { overrides, committed } = await this.storage.updateOverrides(chatId, async (overrides, { loadDeltas }) => {
      checkBranch();
      if (grantEdit) {
        const { action: edit, branchPath: sourcePath } = grantEdit;
        const deltas = await loadDeltas();
        if (!grantCurrent() || !matchesExpectedBranch(this.branchSnapshot({ deltas }).branchPath, sourcePath)) branchChanged();
        const current = this.graphForPath(chatId, sourcePath, deltas, overrides);
        const grant = getProjectionSource(current)?.activeAlertGrants?.get(edit.edgeId);
        const missing = '当前对话分支不存在该知情边，请刷新后重试';
        if (!current.edges.has(edit.edgeId)) throw new Error(missing);
        const createdAt = nextGrantCreatedAt(overrides);
        if (edit.type === 'delete_edge') {
          const alertId = grant?.alertId ?? this.state.continuityAlerts?.find(alert => alertKnowledgeEdgeId(alert.id) === edit.edgeId)?.id;
          if (!alertId) throw new Error(missing);
          revokeAlertKnowledge(overrides, alertId, sourcePath, createdAt);
          return;
        }
        if (!grant?.edge) throw new Error(missing);
        const projected = current.edges.get(edit.edgeId)!;
        // The projected edge may already have a merged actor or a later floor's invalidation.
        const { id, fromId, toId, sourceFloor, sourceSwipeId, validFromFloor } = grant.edge;
        let patch: Partial<GraphEdge>;
        if (edit.type === 'patch_edge') {
          patch = edit.patch;
        } else {
          const locked = !grant.edge.locked;
          patch = { locked };
          if (locked && projected.invalidAtFloor !== undefined && grant.edge.invalidAtFloor === undefined) {
            patch.invalidAtFloor = projected.invalidAtFloor;
          } else if (!locked && grant.edge.invalidAtFloor !== undefined) {
            const pathMap = new Map(sourcePath.map(item => [item.floorId, item]));
            const matchesPath = (path: SimulationSource[]) => path.every(item => {
              const active = pathMap.get(item.floorId);
              return active?.swipeId === item.swipeId && (!item.proseHash || active.proseHash === item.proseHash);
            });
            const prevUnlocked = [...(overrides.alertKnowledgeGrants ?? [])]
              .filter(item => item.alertId === grant.alertId && item.active && item.edge && !item.edge.locked && matchesPath(item.sourcePath))
              .sort((a, b) => b.createdAt - a.createdAt)[0];
            const fromDelta = deltas.some(delta => delta.chatId === chatId && pathMap.get(delta.floorId)?.swipeId === delta.swipeId
              && delta.invalidateEdgeIds.some(entry => entry.edgeId === id && entry.invalidAtFloor === grant.edge!.invalidAtFloor));
            if (prevUnlocked && prevUnlocked.edge!.invalidAtFloor === undefined && fromDelta) patch.invalidAtFloor = undefined;
          }
        }
        const edge: GraphEdge = { ...grant.edge, ...patch, id, fromId, toId, sourceFloor, sourceSwipeId, validFromFloor };
        if (edge.invalidAtFloor === undefined) delete edge.invalidAtFloor;
        (overrides.alertKnowledgeGrants ??= []).push({ id, alertId: grant.alertId, active: true, edge, sourcePath, createdAt });
        return;
      }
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
    }, undefined, grantEdit ? grantCurrent : undefined);
    if (!committed) branchChanged();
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
    const options = { characterName: this.state.characterName, covenants: [...this.state.projectedCovenants?.covenants.values() ?? []] };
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
  async importChatMemoryJson(jsonText: string, options?: { expectedChatId?: string }): Promise<void> {
    const identity = this.captureChatIdentity(), initialAccountId = this.host.accountId;
    let targetChatId = options?.expectedChatId ?? identity.chatId, targetAccountId = initialAccountId;
    const checkIdentity = () => {
      if (this.disposed || targetAccountId !== null && targetAccountId !== this.host.accountId
        || targetChatId !== null && targetChatId !== this.host.chatId || identity.characterKey !== this.host.characterKey
        || !this.isChatIdentityCurrent(identity)) throw new Error('聊天或账号已切换，导入已取消');
    };
    if (options?.expectedChatId && options.expectedChatId !== identity.chatId) throw new Error('聊天或账号已切换，导入已取消');
    if (!identity.rawChatId || !identity.firstMessage) throw new Error(this.host.accountError ?? '尚未选择聊天');
    this.cancelOverrideWrites();
    this.cancelSimulationJob();
    await this.ready;
    checkIdentity();
    targetChatId ??= this.host.chatId; targetAccountId ??= this.host.accountId;
    await this.host.ensureAccountResolved();
    checkIdentity();
    targetChatId ??= this.host.chatId; targetAccountId ??= this.host.accountId;
    if (!targetChatId) throw new Error(this.host.accountError ?? '尚未选择聊天');
    this.cancelOverrideWrites();
    this.cancelChapterCompaction(); this.cancelActiveJobs(); this.cancelSimulationJob(); this.cancelAllRecalls(); this.historicalGraphCache.clear();
    this.lastGenerationRecall = null;
    this.clearStagePrompt(); this.host.setMemoryPrompt('', this.state.settings); this.setState({ lastRecall: null });
    await this.storage.importJson(jsonText, targetChatId);
    this.clearSwipeDeletes(targetChatId);
    this.simRevision++;
    checkIdentity();
    await this.refresh();
    checkIdentity();
    this.toast('success', '聊天记忆已导入');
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
    const bridge = getTagCleanBridge();
    if (bridge && bridge.chronoweave === this.tagCleanBridgePlugin) delete bridge.chronoweave;
    this.pendingAutoChapterCheck = false;
    this.lastGenerationRecall = null;
    this.disposed = true; this.refreshRevision++; this.cancelAllRecalls(); this.historicalGraphCache.clear();
    this.cancelOverrideWrites();
    this.clearMemoryPrompt();
    disableManagedTruncationRegex(this.host);
    this.cancelChapterCompaction(); this.cancelActiveJobs(); this.cancelSimulationJob(); this.observer.stop();
    this.llm.dispose(); this.embeddings.dispose(); this.rerank.dispose();
    void this.storage.close().catch(() => {});
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.listeners.clear();
  }
}
export const createMemoGraphController = (host?: HostBridge, storage?: GraphStorage): MemoGraphRuntimeController => new MemoGraphRuntimeController(host, storage);

export const createChronoWeaveController = createMemoGraphController;

function normalizeCompaction(value?: Partial<MemoGraphSettings['compaction']>): MemoGraphSettings['compaction'] {
  const settings = { ...createDefaultSettings().compaction, ...value };
  if (typeof settings.autoChapterEnabled !== 'boolean' || !Number.isInteger(settings.autoChapterInterval) || settings.autoChapterInterval < 5 || settings.autoChapterInterval > 500) throw new Error('自动章节间隔必须是 5..500 的整数');
  if (!Number.isInteger(settings.spanVectorKeepRecentFloors) || settings.spanVectorKeepRecentFloors < 0) throw new Error('切片向量保留楼层必须为非负整数');
  return settings;
}

function normalizeRetrieval(value?: Partial<MemoGraphSettings['retrieval']>): MemoGraphSettings['retrieval'] {
  const settings = { ...createDefaultSettings().retrieval, ...value };
  return { rollRecallMode: settings.rollRecallMode === 'reuse' || settings.rollRecallMode === 'ask' ? settings.rollRecallMode : 'rerun',
    queryRewriteEnabled: settings.queryRewriteEnabled === true, queryRewritePresetId: typeof settings.queryRewritePresetId === 'string' && settings.queryRewritePresetId ? settings.queryRewritePresetId : null, decisionEnabled: settings.decisionEnabled === true,
    decisionPresetId: typeof settings.decisionPresetId === 'string' && settings.decisionPresetId ? settings.decisionPresetId : null,
    decisionMaxCandidates: Number.isFinite(settings.decisionMaxCandidates) ? Math.max(10, Math.min(48, Math.floor(settings.decisionMaxCandidates))) : 30,
    decisionAllowSkipRecall: settings.decisionAllowSkipRecall === true };
}

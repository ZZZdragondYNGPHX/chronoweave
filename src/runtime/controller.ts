import type { GeneralSubTab, MemoGraphController, MemorySubTab, SimulationSubTab, WorkbenchDomain, WorkbenchTab } from '../types/runtime';
import { GraphStorage } from '../core/storage';
import { getTagCleanBridge } from '../core/tagCleanSync';
import { Extractor } from '../core/extractor';
import { EmbeddingClient, LlmClient, RerankClient } from '../core/llmClient';
import { HostBridge } from '../st/hostBridge';
import { disableManagedTruncationRegex } from '../st/truncator';
import { registerCommands } from '../st/commands';
import { RuntimeSession, type RuntimeActions } from './services/runtimeSession';
import { SettingsService } from './services/settingsService';
import { SnapshotService } from './services/snapshotService';
import { ExtractionService, isExtractionAbort } from './services/extractionService';
import { ConsolidationService } from './services/consolidationService';
import { RevisionService } from './services/revisionService';
import { TurnAssembler } from './services/turnAssembler';
import { RetrievalService } from './services/retrievalService';
import { GenerationInterceptor } from './services/generationInterceptor';
import { BackupService } from './services/backupService';

export class MemoGraphRuntimeController implements MemoGraphController {
  readonly ready: Promise<void>;
  private readonly session: RuntimeSession;
  private readonly settings: SettingsService;
  private readonly snapshot: SnapshotService;
  private readonly extraction: ExtractionService;
  private readonly consolidation: ConsolidationService;
  private readonly revision: RevisionService;
  private readonly assembler: TurnAssembler;
  private readonly retrieval: RetrievalService;
  private readonly generation: GenerationInterceptor;
  private readonly backup: BackupService;

  constructor(host = new HostBridge(), storage?: GraphStorage, dependencies: { llm?: LlmClient; embeddings?: EmbeddingClient; extractor?: Extractor; rerank?: RerankClient } = {}) {
    const actions: RuntimeActions = {
      askRollRecallChoice: (...args) => this.askRollRecallChoice(...args),
      branchPath: (...args) => this.branchPath(...args),
      branchSnapshot: (...args) => this.branchSnapshot(...args),
      cancelActiveJobs: (...args) => this.cancelActiveJobs(...args),
      cancelAllRecalls: (...args) => this.cancelAllRecalls(...args),
      cancelChapterCompaction: (...args) => this.consolidation.cancelChapterCompaction(...args),
      cancelOverrideWrites: (...args) => this.revision.cancelOverrideWrites(...args),
      cancelRecallLane: (...args) => this.cancelRecallLane(...args),
      cancelSimulationJob: (...args) => this.cancelSimulationJob(...args),
      checkPublishedRecall: (...args) => this.retrieval.checkPublishedRecall(...args),
      clearLoadedChat: (...args) => this.snapshot.clearLoadedChat(...args),
      clearMemoryPrompt: (...args) => this.clearMemoryPrompt(...args),
      clearSwipeDeletes: (...args) => this.extraction.clearSwipeDeletes(...args),
      closeWorkbench: (...args) => this.closeWorkbench(...args),
      computeDeltaOverrideContentKey: (...args) => this.computeDeltaOverrideContentKey(...args),
      computeRecall: (...args) => this.computeRecall(...args),
      computeRollContextKey: (...args) => this.assembler.computeRollContextKey(...args),
      encodeWorld: (...args) => this.consolidation.encodeWorld(...args),
      extractFloor: (...args) => this.extractFloor(...args),
      fitsRollBudget: (...args) => this.retrieval.fitsRollBudget(...args),
      getOrBuildHistoricalGraph: (...args) => this.getOrBuildHistoricalGraph(...args),
      graphForPath: (...args) => this.snapshot.graphForPath(...args),
      hasSimulationSourceChanged: (...args) => this.consolidation.hasSimulationSourceChanged(...args),
      invalidateOverrideQueues: (...args) => this.revision.invalidateOverrideQueues(...args),
      prepareTurn: (...args) => this.assembler.prepareTurn(...args),
      previewCognitiveStage: (...args) => this.previewCognitiveStage(...args),
      previewTagCleaning: (...args) => this.previewTagCleaning(...args),
      projectWorld: (...args) => this.consolidation.projectWorld(...args),
      recallChapters: (...args) => this.snapshot.recallChapters(...args),
      refresh: (...args) => this.refresh(...args),
      reportError: (...args) => this.reportError(...args),
      retrySwipeDeletes: (...args) => this.extraction.retrySwipeDeletes(...args),
      reusableRollRecall: (...args) => this.retrieval.reusableRollRecall(...args),
      scheduleAutomaticSimulation: (...args) => this.scheduleAutomaticSimulation(...args),
      scheduleL2Consolidation: (...args) => this.consolidation.scheduleL2Consolidation(...args),
      scheduleCompactionMaintenance: (...args) => this.consolidation.scheduleCompactionMaintenance(...args),
      simulationInjectionSnapshot: (...args) => this.consolidation.simulationInjectionSnapshot(...args),
      simulationView: (...args) => this.simulationView(...args),
      stageSnapshot: (...args) => this.stageSnapshot(...args),
      syncTruncationRegex: (...args) => this.settings.syncTruncationRegex(...args),
      updateSettings: (...args) => this.updateSettings(...args),
    };
    this.session = new RuntimeSession(actions, host, storage, dependencies);
    this.settings = new SettingsService(this.session, actions);
    this.snapshot = new SnapshotService(this.session, actions);
    this.extraction = new ExtractionService(this.session, actions);
    this.consolidation = new ConsolidationService(this.session, actions);
    this.revision = new RevisionService(this.session, actions);
    this.assembler = new TurnAssembler(this.session, actions);
    this.retrieval = new RetrievalService(this.session, actions);
    this.generation = new GenerationInterceptor(this.session, actions);
    this.backup = new BackupService(this.session, actions);
    this.ready = this.session.ready = this.initialize();
  }

  private async initialize(): Promise<void> {
    this.session.host.extensionSettings.chronoweave = this.session.state.settings;
    this.settings.warnIfLegacyRegexActive();
    this.session.tagCleanBridgePlugin = {
      id: 'chronoweave', displayName: 'ChronoWeave',
      exportRules: options => this.settings.exportTagCleanRules(options),
      listScopes: () => this.settings.listTagCleanScopes(),
      importRules: async payload => {
        if (this.session.disposed) throw new Error('ChronoWeave 已关闭');
        const characterKey = this.session.host.characterKey;
        const scope = characterKey && this.session.state.settings.characterRuleOverrides[characterKey] !== undefined ? 'character' : 'global';
        return { count: await this.settings.importTagCleanRules(payload, scope) };
      },
    };
    getTagCleanBridge(true)!.chronoweave = this.session.tagCleanBridgePlugin;
    registerCommands(this.session.host, this, error => this.reportError(error));
    for (const event of ['CHAT_CHANGED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'CHAT_DELETED']) this.session.unsubscribe.push(this.session.host.on(event, (...args) => {
      if (event === 'CHAT_DELETED') {
        const deletedName = typeof args[0] === 'string' ? args[0].trim().replace(/\.jsonl$/i, '') : '';
        const targetChatId = deletedName && this.session.host.accountId
          ? `${this.session.host.accountId}::${this.session.host.characterKey ?? 'chat'}::${deletedName}`
          : null;
        if (targetChatId) {
          for (const entry of this.session.invalidatedMinorEditDeltas) {
            // Entry format: `${chatId}::${floorId}::${swipeId}::${proseHash}`
            const parts = entry.split('::');
            if (parts.length >= 4 && parts.slice(0, -3).join('::') === targetChatId) {
              this.session.invalidatedMinorEditDeltas.delete(entry);
            }
          }
        }
      }
      this.session.sentinel.onBranchEvent(event, args);
      this.extraction.reload(event, args);
    }));
    this.session.unsubscribe.push(this.session.host.on('GROUP_MEMBER_DRAFTED', (...args) => {
      let draftedSpeakerName: string | null = null;
      for (const arg of args) {
        const member = typeof arg === 'number' && Number.isSafeInteger(arg) && arg >= 0
          ? this.session.host.getContext()?.characters?.[arg] : arg;
        const names = member && typeof member === 'object'
          ? [(member as { name?: unknown }).name, (member as { ch_name?: unknown }).ch_name] : [member];
        const name = names.find((value): value is string => typeof value === 'string' && !!value.trim());
        if (name) { draftedSpeakerName = name.trim(); break; }
      }
      const unresolved = draftedSpeakerName === null && args.some(arg => arg != null);
      if (draftedSpeakerName !== this.session.state.draftedSpeakerName || unresolved !== this.session.unresolvedGroupDraft) {
        this.session.unresolvedGroupDraft = unresolved;
        this.cancelAllRecalls();
        this.clearMemoryPrompt();
        this.setState({ draftedSpeakerName, lastRecall: null });
      }
    }));
    this.session.unsubscribe.push(this.session.host.on('GENERATION_AFTER_COMMANDS', type => {
      const generationType = typeof type === 'string' ? type : 'normal';
      this.session.startGenerationSession(generationType);
      this.session.sentinel.startGeneration(generationType);
      this.settings.syncTruncationRegex();
    }));
    for (const event of ['GENERATION_ENDED', 'GENERATION_STOPPED']) this.session.unsubscribe.push(this.session.host.on(event, () => {
      this.session.sentinel.disarm();
      if (event === 'GENERATION_STOPPED') this.session.sentinel.cancelDirectedReroll();
      this.cancelRecallLane('generation');
      this.session.clearGenerationSession();
      if (this.session.state.draftedSpeakerName !== null || this.session.unresolvedGroupDraft) {
        this.cancelRecallLane('preview');
        this.session.stagePreviewRevision++;
        this.session.simulationPreviewRevision++;
        this.session.unresolvedGroupDraft = false;
        this.setState({ draftedSpeakerName: null });
      }
      this.settings.syncTruncationRegex();
      this.snapshot.restoreTruncationPlan();
    }));
    if (typeof window !== 'undefined') {
      const onFactRevised = (event: Event) => {
        const detail = (event as CustomEvent<unknown>).detail;
        if (this.session.disposed || !detail || typeof detail !== 'object' || Array.isArray(detail)) return;
        const { floorId, swipeId, expectedRawText } = detail as Record<string, unknown>;
        if (typeof floorId !== 'number' || !Number.isSafeInteger(floorId) || floorId < 0
          || typeof swipeId !== 'number' || !Number.isSafeInteger(swipeId) || swipeId < 0 || typeof expectedRawText !== 'string') return;
        const { chatId, chat } = this.session.host;
        const msg = chat[floorId];
        if (!chatId || !msg || (msg.swipe_id ?? 0) !== swipeId || msg.mes !== expectedRawText) return;
        const key = `${chatId}::${floorId}::${swipeId}`;
        const newProseHash = this.session.cachedProse(msg).proseHash;
        for (const delta of this.session.deltas) {
          if (delta.key === key && delta.proseHash && delta.proseHash !== newProseHash) {
            this.session.invalidatedMinorEditDeltas.add(`${delta.key}::${delta.proseHash}`);
          }
        }
        this.extraction.reload('MESSAGE_EDITED', [floorId]);
      };
      window.addEventListener('veriweave:fact-revised', onFactRevised);
      this.session.unsubscribe.push(() => window.removeEventListener('veriweave:fact-revised', onFactRevised));
      const disable = () => { this.session.unloading = true; this.session.sentinel.reset(); this.cancelSimulationJob(); this.session.host.clearAllPrompts(this.session.state.settings); disableManagedTruncationRegex(this.session.host); };
      window.addEventListener('pagehide', disable); window.addEventListener('beforeunload', disable);
      this.session.unsubscribe.push(() => { window.removeEventListener('pagehide', disable); window.removeEventListener('beforeunload', disable); });
    }
    for (const event of ['MESSAGE_RECEIVED', 'MESSAGE_SENT']) this.session.unsubscribe.push(this.session.host.on(event, (...args) => {
      this.session.sentinel.onMessage(event, args);
      let reported = false;
      void this.onMessage(event, args, () => { reported = true; }).catch(error => {
        if (reported || isExtractionAbort(error)) return;
        this.reportError(error);
      });
    }));
    try {
      await this.session.host.ensureAccountResolved();
      if (this.session.disposed || this.session.unloading) return;
      await this.syncTruncationRegexNow(); await this.refresh();
    }
    catch (error) { this.reportError(error); }
    if (!this.session.disposed) this.setState({ initialized: true });
  }
  openWorkbench(target?: WorkbenchTab | WorkbenchDomain): void {
    if (target === 'memory' || target === 'simulation' || target === 'general') this.setActiveDomain(target);
    else if (target) this.setActiveTab(target);
    this.setState({ workbenchOpen: true });
    if (!this.session.disposed && this.session.state.initialized) {
      const generation = this.session.activeGeneration;
      void (generation?.chatId === this.session.host.chatId ? generation.refreshPromise : this.refresh().catch(error => this.reportError(error)));
    }
  }
  closeWorkbench(): void { this.setState({ workbenchOpen: false }); }
  setActiveTab(activeTab: WorkbenchTab): void {
    this.setState({ activeTab, activeDomain: activeTab === 'atelier' ? 'general' : 'memory', ...(activeTab !== 'atelier' ? { memoryTab: activeTab } : {}) });
  }
  setActiveDomain(activeDomain: WorkbenchDomain): void {
    this.setState({ activeDomain, ...(activeDomain === 'general' ? { activeTab: 'atelier' } : activeDomain === 'memory' && this.session.state.memoryTab !== 'rules' ? { activeTab: this.session.state.memoryTab } : {}) });
  }
  setMemoryTab(memoryTab: MemorySubTab): void {
    this.setState({ memoryTab, activeDomain: 'memory', ...(memoryTab !== 'rules' ? { activeTab: memoryTab } : {}) });
  }
  setSimulationTab(simulationTab: SimulationSubTab): void { this.setState({ simulationTab, activeDomain: 'simulation' }); }
  setGeneralTab(generalTab: GeneralSubTab): void { this.setState({ generalTab, activeDomain: 'general', activeTab: 'atelier' }); }
  dismissToast(id: string): void { this.setState({ toasts: this.session.state.toasts.filter(toast => toast.id !== id) }); }

  clearMemoryPrompt(...args: Parameters<RuntimeSession['clearMemoryPrompt']>) { return this.session.clearMemoryPrompt(...args); }
  getState(...args: Parameters<RuntimeSession['getState']>) { return this.session.getState(...args); }
  subscribe(...args: Parameters<RuntimeSession['subscribe']>) { return this.session.subscribe(...args); }
  private setState(...args: Parameters<RuntimeSession['setState']>) { return this.session.setState(...args); }
  private toast(...args: Parameters<RuntimeSession['toast']>) { return this.session.toast(...args); }
  reportError(...args: Parameters<RuntimeSession['reportError']>) { return this.session.reportError(...args); }
  clearDevLogs(...args: Parameters<RuntimeSession['clearDevLogs']>) { return this.session.clearDevLogs(...args); }
  exportDevLogsText(...args: Parameters<RuntimeSession['exportDevLogsText']>) { return this.session.exportDevLogsText(...args); }
  exportDevLogsJson(...args: Parameters<RuntimeSession['exportDevLogsJson']>) { return this.session.exportDevLogsJson(...args); }
  getEffectiveTagRules(...args: Parameters<RuntimeSession['getEffectiveTagRules']>) { return this.session.getEffectiveTagRules(...args); }
  previewTagCleaning(...args: Parameters<RuntimeSession['previewTagCleaning']>) { return this.session.previewTagCleaning(...args); }
  private branchSnapshot(...args: Parameters<RuntimeSession['branchSnapshot']>) { return this.session.branchSnapshot(...args); }
  private branchPath(...args: Parameters<RuntimeSession['branchPath']>) { return this.session.branchPath(...args); }
  private cancelRecallLane(...args: Parameters<RuntimeSession['cancelRecallLane']>) { return this.session.cancelRecallLane(...args); }
  private cancelAllRecalls(...args: Parameters<RuntimeSession['cancelAllRecalls']>) { return this.session.cancelAllRecalls(...args); }
  private askRollRecallChoice(...args: Parameters<RuntimeSession['askRollRecallChoice']>) { return this.session.askRollRecallChoice(...args); }
  resolveRollRecallChoice(...args: Parameters<RuntimeSession['resolveRollRecallChoice']>) { return this.session.resolveRollRecallChoice(...args); }
  private computeDeltaOverrideContentKey(...args: Parameters<RuntimeSession['computeDeltaOverrideContentKey']>) { return this.session.computeDeltaOverrideContentKey(...args); }
  private getOrBuildHistoricalGraph(...args: Parameters<RuntimeSession['getOrBuildHistoricalGraph']>) { return this.session.getOrBuildHistoricalGraph(...args); }

  updateSettings(...args: Parameters<SettingsService['updateSettings']>) { return this.settings.updateSettings(...args); }
  saveLlmPreset(...args: Parameters<SettingsService['saveLlmPreset']>) { return this.settings.saveLlmPreset(...args); }
  deleteLlmPreset(...args: Parameters<SettingsService['deleteLlmPreset']>) { return this.settings.deleteLlmPreset(...args); }
  saveEmbeddingPreset(...args: Parameters<SettingsService['saveEmbeddingPreset']>) { return this.settings.saveEmbeddingPreset(...args); }
  deleteEmbeddingPreset(...args: Parameters<SettingsService['deleteEmbeddingPreset']>) { return this.settings.deleteEmbeddingPreset(...args); }
  fetchModelsForLlmPreset(...args: Parameters<SettingsService['fetchModelsForLlmPreset']>) { return this.settings.fetchModelsForLlmPreset(...args); }
  fetchModelsForEmbeddingPreset(...args: Parameters<SettingsService['fetchModelsForEmbeddingPreset']>) { return this.settings.fetchModelsForEmbeddingPreset(...args); }
  testLlmPreset(...args: Parameters<SettingsService['testLlmPreset']>) { return this.settings.testLlmPreset(...args); }
  testEmbeddingPreset(...args: Parameters<SettingsService['testEmbeddingPreset']>) { return this.settings.testEmbeddingPreset(...args); }
  saveRerankPreset(...args: Parameters<SettingsService['saveRerankPreset']>) { return this.settings.saveRerankPreset(...args); }
  deleteRerankPreset(...args: Parameters<SettingsService['deleteRerankPreset']>) { return this.settings.deleteRerankPreset(...args); }
  fetchModelsForRerankPreset(...args: Parameters<SettingsService['fetchModelsForRerankPreset']>) { return this.settings.fetchModelsForRerankPreset(...args); }
  testRerankPreset(...args: Parameters<SettingsService['testRerankPreset']>) { return this.settings.testRerankPreset(...args); }
  listStConnectionProfiles(...args: Parameters<SettingsService['listStConnectionProfiles']>) { return this.settings.listStConnectionProfiles(...args); }
  applyTagCleanPreset(...args: Parameters<SettingsService['applyTagCleanPreset']>) { return this.settings.applyTagCleanPreset(...args); }
  saveTagCleanPreset(...args: Parameters<SettingsService['saveTagCleanPreset']>) { return this.settings.saveTagCleanPreset(...args); }
  deleteTagCleanPreset(...args: Parameters<SettingsService['deleteTagCleanPreset']>) { return this.settings.deleteTagCleanPreset(...args); }
  getInkframeTagCleanSyncStatus(...args: Parameters<SettingsService['getInkframeTagCleanSyncStatus']>) { return this.settings.getInkframeTagCleanSyncStatus(...args); }
  pullTagCleanRulesFromInkframe(...args: Parameters<SettingsService['pullTagCleanRulesFromInkframe']>) { return this.settings.pullTagCleanRulesFromInkframe(...args); }
  pushTagCleanRulesToInkframe(...args: Parameters<SettingsService['pushTagCleanRulesToInkframe']>) { return this.settings.pushTagCleanRulesToInkframe(...args); }
  recheckLegacyRegexConflict() { return this.settings.recheckLegacyRegexConflict(); }
  inspectActorPerspective(...args: Parameters<SnapshotService['inspectActorPerspective']>) { return this.snapshot.inspectActorPerspective(...args); }
  previewNearFloorMasking(...args: Parameters<TurnAssembler['previewNearFloorMasking']>) { return this.assembler.previewNearFloorMasking(...args); }
  syncTruncationRegexNow(...args: Parameters<SettingsService['syncTruncationRegexNow']>) { return this.settings.syncTruncationRegexNow(...args); }

  openApiReader(...args: Parameters<SnapshotService['openApiReader']>) { return this.snapshot.openApiReader(...args); }
  private async refresh() {
    if (!this.session.host.accountId) await this.session.host.ensureAccountResolved();
    return this.snapshot.refresh();
  }
  getDuplicateEntitySuggestions(...args: Parameters<SnapshotService['getDuplicateEntitySuggestions']>) { return this.snapshot.getDuplicateEntitySuggestions(...args); }
  jumpToFloor(...args: Parameters<SnapshotService['jumpToFloor']>) { return this.snapshot.jumpToFloor(...args); }

  private onMessage(...args: Parameters<ExtractionService['onMessage']>) { return this.extraction.onMessage(...args); }
  extractFloor(...args: Parameters<ExtractionService['extractFloor']>) { return this.extraction.extractFloor(...args); }
  extractPendingFloors(...args: Parameters<ExtractionService['extractPendingFloors']>) { return this.extraction.extractPendingFloors(...args); }
  reextractFloor(...args: Parameters<ExtractionService['reextractFloor']>) { return this.extraction.reextractFloor(...args); }
  cancelActiveJobs(...args: Parameters<ExtractionService['cancelActiveJobs']>) { return this.extraction.cancelActiveJobs(...args); }

  cancelSimulationJob(...args: Parameters<ConsolidationService['cancelSimulationJob']>) { return this.consolidation.cancelSimulationJob(...args); }
  private simulationView(...args: Parameters<ConsolidationService['simulationView']>) { return this.consolidation.simulationView(...args); }
  private scheduleAutomaticSimulation(...args: Parameters<ConsolidationService['scheduleAutomaticSimulation']>) { return this.consolidation.scheduleAutomaticSimulation(...args); }
  recordSimulationReception(...args: Parameters<ConsolidationService['recordSimulationReception']>) { return this.consolidation.recordSimulationReception(...args); }
  runSimulationStep(...args: Parameters<ConsolidationService['runSimulationStep']>) { return this.consolidation.runSimulationStep(...args); }
  toggleSimulationForCurrentChat(...args: Parameters<ConsolidationService['toggleSimulationForCurrentChat']>) { return this.consolidation.toggleSimulationForCurrentChat(...args); }
  runSimulationInjectionPreview(...args: Parameters<ConsolidationService['runSimulationInjectionPreview']>) { return this.consolidation.runSimulationInjectionPreview(...args); }
  generateChapterSummary(...args: Parameters<ConsolidationService['generateChapterSummary']>) { return this.consolidation.generateChapterSummary(...args); }
  deleteChapterSummary(...args: Parameters<ConsolidationService['deleteChapterSummary']>) { return this.consolidation.deleteChapterSummary(...args); }
  pruneOldSpanVectors(...args: Parameters<ConsolidationService['pruneOldSpanVectors']>) { return this.consolidation.pruneOldSpanVectors(...args); }

  applySimulationOverride(...args: Parameters<RevisionService['applySimulationOverride']>) { return this.revision.applySimulationOverride(...args); }
  resetCurrentChatSimulation(...args: Parameters<RevisionService['resetCurrentChatSimulation']>) { return this.revision.resetCurrentChatSimulation(...args); }
  applyCovenantAction(...args: Parameters<RevisionService['applyCovenantAction']>) { return this.revision.applyCovenantAction(...args); }
  resetCovenants(...args: Parameters<RevisionService['resetCovenants']>) { return this.revision.resetCovenants(...args); }
  createCovenantFromEvent(...args: Parameters<RevisionService['createCovenantFromEvent']>) { return this.revision.createCovenantFromEvent(...args); }
  requestDirectedReroll(alertId: string) { return this.session.sentinel.requestDirectedReroll(alertId); }
  cancelDirectedReroll() { this.session.sentinel.cancelDirectedReroll(); }
  reviewContinuityAlerts(...args: Parameters<NonNullable<MemoGraphController['reviewContinuityAlerts']>>) { return this.session.sentinel.reviewAlerts(...args); }
  resolveContinuityAlert(...args: Parameters<RevisionService['resolveContinuityAlert']>) { return this.revision.resolveContinuityAlert(...args); }
  resolveContinuityAlerts(...args: Parameters<RevisionService['resolveContinuityAlerts']>) { return this.revision.resolveContinuityAlerts(...args); }
  computeSwipeDiff(...args: Parameters<RevisionService['computeSwipeDiff']>) { return this.revision.computeSwipeDiff(...args); }
  applyManualEdit(...args: Parameters<RevisionService['applyManualEdit']>) { return this.revision.applyManualEdit(...args); }
  applyManualOverride(...args: Parameters<RevisionService['applyManualOverride']>) { return this.revision.applyManualOverride(...args); }

  runRecallPreview(...args: Parameters<RetrievalService['runRecallPreview']>) { return this.retrieval.runRecallPreview(...args); }
  private computeRecall(...args: Parameters<RetrievalService['computeRecall']>) { return this.retrieval.computeRecall(...args); }

  private stageSnapshot(...args: Parameters<GenerationInterceptor['stageSnapshot']>) { return this.generation.stageSnapshot(...args); }
  previewCognitiveStage(...args: Parameters<GenerationInterceptor['previewCognitiveStage']>) { return this.generation.previewCognitiveStage(...args); }
  generateInterceptor(...args: Parameters<GenerationInterceptor['generateInterceptor']>) { return this.generation.generateInterceptor(...args); }

  exportChatMemoryJson(...args: Parameters<BackupService['exportChatMemoryJson']>) { return this.backup.exportChatMemoryJson(...args); }
  exportSeasonHandover(...args: Parameters<BackupService['exportSeasonHandover']>) { return this.backup.exportSeasonHandover(...args); }
  importChatMemoryJson(...args: Parameters<BackupService['importChatMemoryJson']>) { return this.backup.importChatMemoryJson(...args); }
  clearLocalChunkCache(...args: Parameters<BackupService['clearLocalChunkCache']>) { return this.backup.clearLocalChunkCache(...args); }

  private get llm() { return this.session.llm; }
  private get embeddings() { return this.session.embeddings; }
  private get rerank() { return this.session.rerank; }
  private get extractor() { return this.session.extractor; }
  private get storage() { return this.session.storage; }
  private get simulationRunner() { return this.session.simulationRunner; }
  private get historicalGraphCache() { return this.session.historicalGraphCache; }
  private get chapterEmbeddingHashes() { return this.session.chapterEmbeddingHashes; }
  private get recallLanes() { return this.session.recallLanes; }
  private get activeGeneration() { return this.session.activeGeneration; }
  private set activeGeneration(value: RuntimeSession['activeGeneration']) { this.session.activeGeneration = value; }
  private get lastGenerationRecall() { return this.session.lastGenerationRecall; }
  private set lastGenerationRecall(value: RuntimeSession['lastGenerationRecall']) { this.session.lastGenerationRecall = value; }
  private get pendingRollDecision() { return this.session.pendingRollDecision; }
  private set pendingRollDecision(value: RuntimeSession['pendingRollDecision']) { this.session.pendingRollDecision = value; }
  private get simulationWrites() { return this.session.simulationWrites; }
  private set simulationWrites(value: RuntimeSession['simulationWrites']) { this.session.simulationWrites = value; }
  private get latestRefresh() { return this.session.latestRefresh; }
  private set latestRefresh(value: RuntimeSession['latestRefresh']) { this.session.latestRefresh = value; }
  private get graphRevision() { return this.session.graphRevision; }
  private set graphRevision(value: RuntimeSession['graphRevision']) { this.session.graphRevision = value; }
  private get graphContentVersion() { return this.session.graphContentVersion; }
  private set graphContentVersion(value: RuntimeSession['graphContentVersion']) { this.session.graphContentVersion = value; }
  private get lastGraphContentKey() { return this.session.lastGraphContentKey; }
  private set lastGraphContentKey(value: RuntimeSession['lastGraphContentKey']) { this.session.lastGraphContentKey = value; }
  private get simRevision() { return this.session.simRevision; }
  private set simRevision(value: RuntimeSession['simRevision']) { this.session.simRevision = value; }
  private get refreshRevision() { return this.session.refreshRevision; }
  private set refreshRevision(value: RuntimeSession['refreshRevision']) { this.session.refreshRevision = value; }
  private get publishedRefreshRevision() { return this.session.publishedRefreshRevision; }
  private set publishedRefreshRevision(value: RuntimeSession['publishedRefreshRevision']) { this.session.publishedRefreshRevision = value; }
  private get deltas() { return this.session.deltas; }
  private set deltas(value: RuntimeSession['deltas']) { this.session.deltas = value; }

  dispose(): void {
    const bridge = getTagCleanBridge();
    if (bridge && bridge.chronoweave === this.session.tagCleanBridgePlugin) delete bridge.chronoweave;
    this.session.sentinel.reset();
    this.session.invalidatedMinorEditDeltas.clear();
    this.session.pendingAutoChapterCheck = false;
    this.session.lastGenerationRecall = null;
    this.session.cancelL2?.();
    this.session.l2Summary = undefined;
    this.session.disposed = true; this.session.refreshRevision++; this.cancelAllRecalls(); this.session.historicalGraphCache.clear();
    this.revision.cancelOverrideWrites();
    this.clearMemoryPrompt();
    disableManagedTruncationRegex(this.session.host);
    this.consolidation.cancelChapterCompaction(); this.cancelActiveJobs(); this.cancelSimulationJob();
    this.session.llm.dispose(); this.session.embeddings.dispose(); this.session.rerank.dispose();
    void this.session.storage.close().catch(() => {});
    for (const unsubscribe of this.session.unsubscribe) unsubscribe();
    this.session.listeners.clear();
  }
}
export const createChronoWeaveController = (host?: HostBridge, storage?: GraphStorage): MemoGraphRuntimeController => new MemoGraphRuntimeController(host, storage);

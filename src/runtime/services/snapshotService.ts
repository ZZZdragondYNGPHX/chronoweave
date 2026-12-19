import { buildAdjudicatedActorView } from '../../core/epistemic';
import { compareWorldVsActorBeliefs } from '../../core/cognitive';
import { consolidateL2ForAudience } from '../../core/l2Consolidator';
import { actorMemoryFuzzinessIndex } from '../../core/forgetting';
import { sliceProjectedGraphAsOfFloor } from '../../core/temporal';
import type { ActorPerspectiveInspection, FloorZone } from '../../types/runtime';
import { computeTruncationPlan, hasActiveLegacyTruncationRegex } from '../../st/truncator';
import { activeEmbeddingFingerprint, compatibleEmbedding } from '../../core/llmClient';
import { canonicalJson, hashJson } from '../../core/hash';
import type { ProjectedGraph } from '../../types/graph';
import { createEmptyManualOverrides } from '../../types/graph';
import type { DuplicateEntitySuggestion } from '../../types/runtime';
import { type SimulationExportSlice, type SimulationSource } from '../../types/simulation';
import { projectCovenants } from '../../core/covenantEngine';
import { computeSwipeBranchDiff } from '../../core/swipeDiff';
import type { RecallPerspective, TruncationPlan } from '../../types/recall';
import { chapterInFarRange, refreshChapterStatuses } from '../../core/chapterCompactor';
import { effectiveFloorDeltaStatus, getProjectionSource, isFloorDeltaValid, projectGraph } from '../../core/ledger';
import { findDuplicateEntitySuggestions } from '../../core/entityDedupe';
import { type ChatMessage } from '../../st/hostBridge';
import { readMvuSnapshot } from '../../st/mvuObserver';
import { type RuntimeSession, branchSignatureFor, matchesExpectedBranch, type RuntimeActions } from './runtimeSession';
import { type PreparedTurn } from './turnAssembler';

function userFloors(chat: readonly ChatMessage[]) {
  return new Set(chat.flatMap((message, id) => message.is_user ? [id] : []));
}

function chronicleZones(plan: TruncationPlan) {
  const hiddenFloorIds = new Set(plan.hiddenFloorIds);
  const active = new Set(plan.sentFloorIds), bridge = new Set(plan.bridgeFloorIds);
  const zoneFor = (id: number): FloorZone => hiddenFloorIds.has(id) ? 'hidden'
    : active.has(id) ? 'active' : bridge.has(id) ? 'bridge' : 'far';
  return { hiddenFloorIds, zoneFor };
}

function swipeTexts(message: ChatMessage) {
  return message.swipes?.length ? message.swipes : [message.mes];
}

export class SnapshotService {
  private erasedSignatures = new Map<number, string>();
  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'branchPath' | 'branchSnapshot' | 'cancelAllRecalls' | 'cancelChapterCompaction' | 'cancelOverrideWrites'
      | 'cancelSimulationJob' | 'closeWorkbench' | 'computeDeltaOverrideContentKey' | 'encodeWorld' | 'prepareTurn'
      | 'previewTagCleaning' | 'projectWorld' | 'reportError' | 'retrySwipeDeletes' | 'scheduleL2Consolidation'
      | 'syncTruncationRegex'>,
  ) {}

  clearLoadedChat(): void {
    this.session.autoRetryFailures.clear();
    this.session.cancelL2?.();
    this.session.l2Summary = undefined;
    this.session.sentinel.reset();
    this.session.lastGenerationRecall = null;
    this.session.unresolvedGroupDraft = false;
    this.actions.cancelOverrideWrites();
    this.actions.cancelSimulationJob();
    this.session.simulationLedger = null; this.session.simRevision++; this.session.projectionVersion++;
    this.session.batchCancelGeneration++;
    this.session.pendingAutoChapterCheck = false;
    this.actions.cancelChapterCompaction();
    this.session.refreshRevision++; this.session.publishedRefreshRevision = this.session.refreshRevision; this.session.refreshFailure = undefined; this.actions.cancelAllRecalls();
    this.session.deltas = []; this.session.trackedChatMessages = []; this.session.overrides = createEmptyManualOverrides(); this.session.loadedChatId = null; this.session.historicalGraphCache.clear(); this.session.graphRevision++; this.session.lastGraphContentKey = '';
    this.erasedSignatures.clear();
    this.session.refreshedSwipes = []; this.session.branchSignature = '';
    this.session.chapterEmbeddingHashes.clear();
    this.session.setState({ chatId: null, mvuDetected: false, projectedGraph: null, projectedSimulation: null, lastSimulationInjection: null,
      tier1aAlerts: [], pendingRerollIntent: null, lastSentinelAudit: null,
      projectedCovenants: null, lastStageBriefing: null, continuityAlerts: [], draftedSpeakerName: null,
      lastTensionPreview: null, chapters: [], chronicle: [], truncationPlan: null, lastRecall: null });
  }
  recallChapters(plan: TruncationPlan) {
    const far = new Set(plan.farTruncatedFloorIds), hidden = new Set(plan.hiddenFloorIds);
    return this.session.state.chapters.filter(chapter => {
      if (chapter.status !== 'ok' || chapter.chatId !== this.session.state.chatId || chapter.floorEnd >= plan.totalFloors) return false;
      return chapterInFarRange(chapter, far, hidden, plan.alwaysKeptFloor0);
    });
  }
  inspectActorPerspective(id: string, options: { asOfFloor?: number } = {}): ActorPerspectiveInspection | null {
    const { session } = this;
    const source = session.state.projectedGraph;
    if (session.disposed || !source || source.chatId !== session.host.chatId || source.chatId !== session.loadedChatId) return null;
    const asOfFloor = options.asOfFloor ?? source.activeFloorSwipes.at(-1)?.floorId ?? 0;
    if (!Number.isSafeInteger(asOfFloor) || asOfFloor < 0) return null;
    const graph = options.asOfFloor === undefined ? source : sliceProjectedGraphAsOfFloor(source, asOfFloor, { preserveDeletions: true });
    const world = graph.world, actorId = world?.mergedEntities.get(id) ?? id;
    if (!world || world.entities.get(actorId)?.kind !== 'character') return null;
    const view = buildAdjudicatedActorView(graph, [actorId]);
    const differences = compareWorldVsActorBeliefs(world, actorId);
    const [l2] = consolidateL2ForAudience(graph, this.covenantsAt(graph), [actorId], { targetActorId: actorId });
    const activeCommitments = l2.commitments.filter(c => c.status === 'pending');
    const fuzziness = actorMemoryFuzzinessIndex(world, actorId, asOfFloor, new Set(activeCommitments.map(c => c.claimId)));
    const name = (key: string) => view.entities.get(key)?.knownName ?? key;
    const facts = [...view.claims.values()].map(({ id: claimId, subject, predicate, value }) => {
      const text = value.kind === 'entity' ? name(value.id) : String(value.value);
      return { claimId, text: predicate === 'event' ? text : `${name(subject)} · ${predicate} · ${text}`, fuzziness: fuzziness(claimId) };
    });
    const held = new Map(view.beliefs.map(a => [a.claim, a.scope]));
    const byClaim = new Map(facts.map(f => [f.claimId, f]));
    const staleBeliefs: ActorPerspectiveInspection['staleBeliefs'] = [];
    const hiddenGapSummary = { unawareCount: 0, staleCount: 0, falseBeliefCount: 0 };
    for (const { kind, beliefClaim, worldClaim } of differences) {
      if (kind === 'unaware') { hiddenGapSummary.unawareCount++; continue; }
      if (kind === 'stale') hiddenGapSummary.staleCount++;
      else hiddenGapSummary.falseBeliefCount++;
      // 否决某个世界命题只计入差异，不能把被否决的客观文本当成角色的误信内容。
      const own = beliefClaim && beliefClaim !== worldClaim && byClaim.get(beliefClaim);
      if (own && held.has(own.claimId) && !staleBeliefs.some(b => b.claimId === own.claimId)) {
        staleBeliefs.push({ claimId: own.claimId, text: own.text, kind });
      }
    }
    return { actorId, actorName: name(actorId), asOfFloor, knownEntities: [...view.entities.values()],
      knownFacts: facts.filter(f => {
        const belief = held.get(f.claimId);
        return !belief || belief.kind === 'belief' && belief.attitude === 'accepts';
      }), staleBeliefs, secondOrderMeta: view.meta, hiddenGapSummary,
      activeCommitments,
      styleExemplars: l2.styleExemplars, relationships: l2.relationships };
  }

  private covenantsAt(graph: ProjectedGraph) {
    const live = this.session.state.projectedCovenants;
    return !live || graph === this.session.state.projectedGraph ? live : projectCovenants({
      graph, deltas: this.session.deltas, manualOverrides: live.manualOverrides, ...this.session.covenantContext(),
    });
  }

  /** Internal projection access only. No storage reads, generation lanes or prompt delivery. */
  openApiReader(onDispose: () => void) {
    if (!this.session.disposed) this.session.unsubscribe.push(onDispose);
    return {
      l2Summary: () => this.session.l2Summary?.snapshotRevision === this.session.projectionVersion ? this.session.l2Summary : undefined,
      disposed: () => this.session.disposed,
      strictDraftUnavailable: () => this.session.strictDraftUnavailable(),
      planThrough: (end?: number) => {
        const { truncationPlan, settings } = this.session.state;
        if (!truncationPlan || end === undefined || end >= truncationPlan.totalFloors - 1) return truncationPlan;
        const chat = this.session.host.chat.slice(0, end + 1);
        return computeTruncationPlan(chat, settings, {
          ...this.session.baseTruncationOptions(chat), regexActive: this.session.regexActive,
        });
      },
      branchSignature: () => this.session.branchSignature,
      lastRecall: (turn?: PreparedTurn) => this.session.currentSnapshot(this.session.state.lastRecall, turn),
      lastStage: () => this.session.currentSnapshot(this.session.state.lastStageBriefing),
      recallChapters: (plan: TruncationPlan) => this.recallChapters(plan),
      userName: () => this.session.host.userName,
      erasedFloors: (graph: ProjectedGraph) => this.session.resolveErasedFloors(graph),
      currentChat: () => {
        const chat = this.session.host.chat;
        return this.session.host.chatId === this.session.state.chatId && chat.length === this.session.state.chronicle.length
          && this.session.state.chronicle.every((item, index) => item.swipeId === (chat[index].swipe_id ?? 0)
            && item.role === (chat[index].is_user ? 'user' : 'assistant')
            && (this.erasedSignatures.has(index)
              ? this.erasedSignatures.get(index) === hashJson([chat[index].mes, chat[index].name])
              : item.rawText === chat[index].mes && item.speaker === (chat[index].name ?? '')) && item.isHidden === !!chat[index].is_system);
      },
      vectors: (graph: ProjectedGraph) => {
        const entry = this.session.residentVectors.get(graph);
        if (entry?.embeddingFingerprint === activeEmbeddingFingerprint(this.session.state.settings)) return entry.vectors;
      },
      turn: (graph: ProjectedGraph, plan: TruncationPlan, query?: string, perspective?: RecallPerspective) =>
        this.actions.prepareTurn(graph, plan, query, { perspective }),
      world: (graph: ProjectedGraph) => graph === this.session.state.projectedGraph ? this.session.state.projectedSimulation
        : this.session.simulationLedger && this.actions.projectWorld(graph, this.session.simulationLedger),
      covenants: (graph: ProjectedGraph) => this.covenantsAt(graph),
      diffReady: (floorId: number) => {
        if (this.session.deletionWrites) return false;
        const message = this.session.host.chat[floorId], saved = this.session.refreshedSwipes[floorId];
        if (!message || !saved) return !message && !saved;
        const current = swipeTexts(message);
        return saved.length === current.length && saved.every((text, index) => text === current[index]);
      },
      diff: (floorId: number) => {
        const message = this.session.host.chat[floorId], { chatId, projectedCovenants, settings } = this.session.state;
        if (!chatId || !message) return null;
        const context = this.session.covenantContext();
        return computeSwipeBranchDiff({ chatId, floorId, activeFloorSwipes: this.actions.branchPath(),
          currentPairedUserProseHashes: this.session.pairedUserHashes(this.session.host.chat, context),
          swipes: swipeTexts(message).map(text => this.actions.previewTagCleaning(text).cleanedProse),
          deltas: this.session.deltas, manualOverrides: this.session.overrides, ...context,
          simDeltas: this.session.simulationLedger?.deltas, manualSimOverrides: this.session.simulationLedger?.overrides,
          manualCovenantOverrides: projectedCovenants?.manualOverrides, simulationSettings: settings.simulation });
      },
    };
  }
  restoreTruncationPlan(): void {
    const { chatId, truncationPlan, chronicle } = this.session.state;
    if (!truncationPlan || chatId !== this.session.host.chatId) return;
    const nextPlan = this.session.truncationPlan();
    if (canonicalJson(truncationPlan) === canonicalJson(nextPlan)) return;
    const { zoneFor } = chronicleZones(nextPlan);
    this.session.setState({
      truncationPlan: nextPlan,
      chronicle: chronicle.map(item => {
        const zone = zoneFor(item.floorId);
        return zone === item.zone ? item : { ...item, zone };
      }),
    });
  }

  async refresh(): Promise<void> {
    if (this.session.disposed) return;
    const legacyRegexConflict = hasActiveLegacyTruncationRegex(this.session.host);
    if (legacyRegexConflict !== this.session.state.legacyRegexConflict) this.session.setState({ legacyRegexConflict });
    const chatId = this.session.host.chatId;
    if (this.session.loadedChatId !== null && this.session.loadedChatId !== chatId) this.clearLoadedChat();
    let refresh = (async () => {
      const revision = ++this.session.refreshRevision;
      this.session.refreshFailure = undefined;
      if (this.session.deletionWrites) await this.session.deletionWrites;
      if (revision !== this.session.refreshRevision || chatId !== this.session.host.chatId || this.session.disposed) return;
      if (!chatId) { if (this.session.host.accountError) this.actions.reportError(new Error(this.session.host.accountError)); this.clearLoadedChat(); this.session.setState({ chatId: null, characterKey: this.session.host.characterKey, characterName: this.session.host.characterName, projectedGraph: null, chronicle: [], truncationPlan: null, lastRecall: null, mvuDetected: false }); return; }
      if (this.session.failedSwipeDeletes.size) {
        const retry = this.session.deletionWrites = this.actions.retrySwipeDeletes(chatId);
        try { await retry; }
        finally { if (this.session.deletionWrites === retry) this.session.deletionWrites = undefined; }
        if (revision !== this.session.refreshRevision || chatId !== this.session.host.chatId || this.session.disposed) return;
      }
      const chat = [...this.session.host.chat];
      const refreshedSwipes = chat.map(message => swipeTexts(message).slice());
      const { embeddingPresets, activeEmbeddingPresetId } = this.session.state.settings;
      const includeEmbeddings = embeddingPresets.some(preset => preset.id === activeEmbeddingPresetId);
      const [deltas, overrides, chapters, snapshots] = await Promise.all([
        this.session.storage.getDeltas(chatId, { includeEmbeddings: false }), this.session.storage.getOverrides(chatId), this.session.storage.getChapters(chatId, { includeEmbeddings }),
        Promise.all(chat.map((message, floorId) => readMvuSnapshot(floorId, message, this.session.logger))),
      ]);
      if (!includeEmbeddings && chapters.some(chapter => chapter.embeddingMetadata)) {
        this.session.logger.log('warn', 'embed', '未启用向量预设，章节仅使用关键词召回');
      }
      let covenantOverrides;
      try { covenantOverrides = await this.session.storage.loadCovenantOverrides(chatId); }
      catch (error) {
        this.session.logger.log('warn', 'covenant', '默契覆盖读取失败，本次刷新暂停默契投影', error);
      }
      let simulation: SimulationExportSlice | null = null;
      try { simulation = await this.session.storage.loadSimulation(chatId); }
      catch (error) {
        if (revision === this.session.refreshRevision && chatId === this.session.host.chatId && !this.session.disposed) {
          this.session.logger.log('error', 'simulation', '推演账本读取失败', error);
          this.session.simulationLedger = null; this.session.simRevision++; this.session.projectionVersion++;
          this.session.setState({ projectedSimulation: null });
          this.session.clearSimulationPrompt();
        }
      }
      if (revision !== this.session.refreshRevision || chatId !== this.session.host.chatId || this.session.disposed) return;
      // Resolve the generation lock only after the last await so a late refresh cannot restore an expired window.
      let lastRecall = this.session.state.chatId === chatId ? this.session.state.lastRecall : await this.session.storage.getLatestRecall(chatId);
      const generationRecall = this.session.lastGenerationRecall?.chatId === chatId ? this.session.lastGenerationRecall
        : await this.session.storage.getLatestGenerationRecall(chatId);
      if (revision !== this.session.refreshRevision || chatId !== this.session.host.chatId || this.session.disposed) return;
      const rules = this.session.getEffectiveTagRules(), rulesKey = this.session.proseRulesKey(rules);
      const { checkedDeltas, activeDeltas, originalDeltas, currentProse, currentRawProse, liveProseHashes, branchProseHashes } = this.actions.branchSnapshot({ deltas, chat });
      const extracted = new Set<number>();
      for (const [id, delta] of activeDeltas) if (isFloorDeltaValid(delta)) extracted.add(id);
      this.session.deltas = deltas;
      this.actions.syncTruncationRegex({ extractedFloorIds: extracted });
      const plan = this.session.truncationPlan(undefined, undefined, extracted);
      const { hiddenFloorIds, zoneFor } = chronicleZones(plan);
      const activeFloorSwipes = chat.map((message, floorId) => ({ floorId, swipeId: message.swipe_id ?? 0 }));
      const context = this.session.covenantContext(chat, deltas);
      const projection = { currentProse, currentRawProse, currentProseHashes: liveProseHashes, branchProseHashes, hiddenFloorIds, userFloorIds: userFloors(chat),
        currentPairedUserProseHashes: this.session.pairedUserHashes(chat, context) };
      const projectedGraph = projectGraph(chatId, activeFloorSwipes, checkedDeltas, overrides, projection);
      const projectedCovenants = covenantOverrides ? projectCovenants({ chatId, activeFloorSwipes, activeProseHashes: branchProseHashes,
        deltas: checkedDeltas, graph: projectedGraph, manualOverrides: covenantOverrides, ...context }) : null;
      const projectedSimulation = simulation ? this.actions.projectWorld(projectedGraph, simulation) : null;
      const erasedFloors = this.session.resolveErasedFloors(projectedGraph, chat, deltas);
      const erasedSignatures = new Map<number, string>();
      const chronicle = chat.map((message, floorId) => {
        const erased = erasedFloors.has(floorId);
        if (erased) erasedSignatures.set(floorId, hashJson([message.mes, message.name]));
        const delta = activeDeltas.get(floorId);
        const originalDelta = originalDeltas.get(floorId);
        const withinLiveMvuWindow = chat.length - 1 - floorId < 6;
        const mvuChangedSinceExtract = withinLiveMvuWindow && !erased && !hiddenFloorIds.has(floorId)
          && originalDelta?.status === 'ok' && isFloorDeltaValid(delta) && snapshots[floorId].valid
          && !!delta.mvuHash && delta.mvuHash !== hashJson(null) && snapshots[floorId].hash !== delta.mvuHash;
        const clock = projectedGraph.timeline?.floorClocks.get(floorId);
        return { storyClock: clock?.spanLabel ?? clock?.label, timeMark: clock?.mark, extractedTimeMark: erased ? undefined : delta?.timeMark, timeMarkOverridden: projectedGraph.world!.manualTimeMarks.has(floorId), floorId, swipeId: message.swipe_id ?? 0, role: message.is_user ? 'user' as const : 'assistant' as const, speaker: erased ? '' : message.name ?? '', previewText: erased ? '' : this.session.cachedProse(message, rules, rulesKey).cleanedProse.slice(0, 150), rawText: erased ? '' : message.mes, isHidden: !!message.is_system, zone: zoneFor(floorId), status: delta ? projectedGraph.floorDeltaStatus.get(floorId) ?? effectiveFloorDeltaStatus(delta) : 'unextracted' as const, errorMessage: erased ? undefined : delta?.errorMessage, entityCount: delta?.upsertEntities.length ?? 0, eventCount: delta?.upsertEvents.length ?? 0, edgeCount: delta?.upsertEdges.length ?? 0, hasMvuData: snapshots[floorId].valid, mvuChangedSinceExtract };
      });
      if (revision !== this.session.refreshRevision || chatId !== this.session.host.chatId || this.session.disposed) return;
      if (this.session.loadedChatId !== chatId) this.session.logger.log('info', 'runtime', '聊天已加载', { chatId, floors: chat.length, deltas: checkedDeltas.length });
      this.session.overrides = overrides;
      const refreshedChapters = refreshChapterStatuses(chapters, activeFloorSwipes, checkedDeltas, overrides, projection, projectedGraph);
      if (lastRecall?.activatedChapterIds?.some(id => !refreshedChapters.some(chapter => chapter.status === 'ok' && chapter.id === id))
        || lastRecall?.seedScores.some(score => score.nodeType === 'chapter' && !refreshedChapters.some(chapter => chapter.status === 'ok' && chapter.id === score.nodeId))) lastRecall = null;
      if (generationRecall && this.session.lastGenerationRecall?.chatId !== chatId) this.session.lastGenerationRecall = generationRecall;
      this.session.chapterEmbeddingHashes.clear();
      const embeddingFingerprint = activeEmbeddingFingerprint(this.session.state.settings);
      const chapterVectors = new Map<string, ArrayLike<number>>();
      for (const chapter of refreshedChapters) {
        if (chapter.embedding === undefined) continue;
        const values = new Float32Array(chapter.embedding.map(value => value === 0 ? 0 : value));
        if (compatibleEmbedding(chapter.embeddingMetadata, embeddingFingerprint)) chapterVectors.set(chapter.id, values);
        const bytes = new Uint8Array(values.buffer);
        let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
        for (let index = 0; index < bytes.length; index++) {
          h1 = Math.imul(h1 ^ bytes[index], 0x01000193);
          h2 = Math.imul(h2 ^ bytes[index], 0x85ebca6b);
          if (index % 4 === 3) { h1 ^= h1 >>> 16; h2 ^= h2 >>> 16; }
        }
        this.session.chapterEmbeddingHashes.set(chapter.id, `${values.length}:${h1 >>> 0}:${h2 >>> 0}`);
      }
      this.session.residentVectors.set(projectedGraph, { embeddingFingerprint, vectors: chapterVectors });
      const nextContentKey = this.actions.computeDeltaOverrideContentKey(chatId, refreshedChapters);
      const signature = branchSignatureFor(projectedGraph, hiddenFloorIds);
      // Refreshing an identical projection must not re-run an in-flight generation.
      if (nextContentKey !== this.session.lastGraphContentKey || signature !== this.session.branchSignature
        || canonicalJson(simulation) !== canonicalJson(this.session.simulationLedger)
        || canonicalJson(projectedCovenants?.manualOverrides) !== canonicalJson(this.session.state.projectedCovenants?.manualOverrides)) {
        this.session.projectionVersion++;
      }
      if (nextContentKey !== this.session.lastGraphContentKey) {
        this.session.graphContentVersion++;
        this.session.lastGraphContentKey = nextContentKey;
        this.session.historicalGraphCache.clear();
      }
      this.session.loadedChatId = chatId; this.session.trackedChatMessages = chat;
      this.erasedSignatures = erasedSignatures;
      this.session.refreshedSwipes = refreshedSwipes;
      this.session.branchSignature = signature;
      this.session.simulationLedger = simulation;
      this.session.setState({ chatId, characterKey: this.session.host.characterKey, characterName: this.session.host.characterName, projectedGraph, projectedSimulation,
        projectedCovenants, continuityAlerts: projectedCovenants?.alerts ?? projectCovenants({
          graph: projectedGraph, deltas: checkedDeltas, activeFloorSwipes, activeProseHashes: branchProseHashes, ...context,
        }).alerts,
        chapters: refreshedChapters.map(({ embedding: _embedding, ...chapter }) => chapter),
        chronicle, truncationPlan: plan, lastRecall, mvuDetected: snapshots.some(snapshot => snapshot.detected) });
      this.actions.scheduleL2Consolidation(chatId);
      if (!projectedCovenants) this.session.clearStagePrompt();
      const { settings, lastSimulationInjection } = this.session.state;
      if (!this.session.state.initialized || !settings.enabled || !projectedSimulation) this.session.clearSimulationPrompt();
      else if (lastSimulationInjection?.promptText && !this.session.activeGeneration && !this.session.recallLanes.preview.abort) {
        const turn = this.actions.prepareTurn(projectedGraph, plan);
        if (turn.failClosedReason || !this.actions.encodeWorld(turn, settings.simulation.injectTokenBudget)?.promptText) {
          this.session.clearSimulationPrompt();
        }
      }
      if (revision === this.session.refreshRevision) this.session.publishedRefreshRevision = revision;
      this.session.logger.log('debug', 'mvu', '聊天 MVU 扫描完成', { floors: chat.length, mvuDetectedFloors: snapshots.filter(snapshot => snapshot.detected).length });
    })();
    this.session.latestRefresh = refresh;
    let awaitedRevision = this.session.refreshRevision;
    // Track only publication work so superseded callers never wait on one another.
    try {
      while (true) {
        try { await refresh; }
        catch (error) {
          if (awaitedRevision === this.session.refreshRevision) { this.session.refreshFailure = { revision: awaitedRevision, error }; throw error; }
          if (this.session.disposed || chatId !== this.session.host.chatId) throw error;
        }
        if (!this.session.latestRefresh && this.session.refreshFailure?.revision === this.session.refreshRevision) throw this.session.refreshFailure.error;
        if (this.session.disposed || chatId !== this.session.host.chatId || !this.session.latestRefresh || this.session.latestRefresh === refresh) return;
        refresh = this.session.latestRefresh;
        awaitedRevision = this.session.refreshRevision;
      }
    } finally {
      if (this.session.latestRefresh === refresh) this.session.latestRefresh = undefined;
    }
  }
  graphForPath(chatId: string, pinned?: SimulationSource[], deltas = this.session.deltas, overrides = this.session.overrides): ProjectedGraph {
    const graph = this.session.state.projectedGraph;
    const chat = pinned ? this.session.host.chat.slice(0, pinned.length) : this.session.host.chat;
    const context = this.session.covenantContext(chat, deltas);
    const { hiddenFloorIds } = context;
    const currentPairedUserProseHashes = this.session.pairedUserHashes(chat, context);
    const previous = graph && getProjectionSource(graph)?.options;
    const { branchPath, checkedDeltas, currentProse, currentRawProse, liveProseHashes, branchProseHashes } = this.actions.branchSnapshot({ deltas, chat });
    if (!matchesExpectedBranch(branchPath, pinned)) throw new Error('当前对话分支已切换，请刷新后重试');
    if (deltas === this.session.deltas && overrides === this.session.overrides && graph?.chatId === chatId && graph.activeFloorSwipes.length === branchPath.length
      && branchPath.every(({ floorId, swipeId, proseHash }) => graph.activeFloorSwipes[floorId]?.swipeId === swipeId
        && graph.floorProseHashes?.get(floorId) === proseHash && previous?.currentProseHashes?.get(floorId) === liveProseHashes.get(floorId)
        && previous?.currentPairedUserProseHashes?.get(floorId) === currentPairedUserProseHashes.get(floorId)
        && !!previous?.userFloorIds?.has(floorId) === !!chat[floorId].is_user
        && !!previous?.hiddenFloorIds?.has(floorId) === hiddenFloorIds.has(floorId))) return graph;
    return projectGraph(chatId, branchPath, checkedDeltas, overrides, { currentProse, currentRawProse, currentProseHashes: liveProseHashes, branchProseHashes, hiddenFloorIds, userFloorIds: userFloors(chat), currentPairedUserProseHashes });
  }
  async getDuplicateEntitySuggestions(): Promise<DuplicateEntitySuggestion[]> {
    await this.session.ready;
    const chatId = this.session.host.chatId, graph = this.session.state.projectedGraph;
    if (!chatId) throw new Error(this.session.host.accountError ?? '尚未选择聊天');
    if (!graph || graph.chatId !== chatId || this.session.loadedChatId !== chatId) throw new Error('当前聊天投影尚未加载完成');
    const embeddingFingerprint = activeEmbeddingFingerprint(this.session.state.settings);
    const entityEmbeddings = new Map<string, ArrayLike<number>>();
    const entityFingerprints = new Map<string, string>();
    for (const entity of graph.entities.values()) {
      if (!entity.embedding || graph.invalidatedEmbeddingIds?.has(entity.id)) continue;
      if (!compatibleEmbedding(entity.embeddingMetadata, embeddingFingerprint)) continue;
      entityEmbeddings.set(entity.id, entity.embedding);
      if (entity.embeddingMetadata?.modelFingerprint) entityFingerprints.set(entity.id, entity.embeddingMetadata.modelFingerprint);
    }
    try {
      const stored = await this.session.storage.getEmbeddingsForChat(chatId);
      for (const [id, key] of graph.embeddingKeys ?? []) {
        const entity = graph.entities.get(id);
        if (!entity || entityEmbeddings.has(id) || graph.invalidatedEmbeddingIds?.has(id)) continue;
        if (!compatibleEmbedding(entity.embeddingMetadata, embeddingFingerprint)) continue;
        const record = stored.get(key);
        if (record?.vector.length && record.extractedAt === graph.embeddingVersions?.get(id)
          && compatibleEmbedding(record, embeddingFingerprint)) {
          entityEmbeddings.set(id, record.vector);
          const fp = record.modelFingerprint ?? entity.embeddingMetadata?.modelFingerprint;
          if (fp) entityFingerprints.set(id, fp);
        }
      }
    } catch { /* Suggestions remain available without stored vectors. */ }
    if (this.session.host.chatId !== chatId || this.session.state.projectedGraph !== graph) throw new Error('聊天或投影已改变，请重新获取实体建议');
    return findDuplicateEntitySuggestions(graph, entityEmbeddings, { embeddingFingerprints: entityFingerprints });
  }
  jumpToFloor(floorId: number): void {
    this.actions.closeWorkbench();
    const execute = this.session.host.getContext()?.executeSlashCommandsWithOptions;
    if (execute && this.session.host.hasCommand('chat-jump')) { void execute(`/chat-jump ${Math.max(0, Math.floor(floorId))}`).catch(error => this.actions.reportError(error)); return; }
    if (typeof document === 'undefined') return;
    document.querySelector(`[mesid="${Math.max(0, Math.floor(floorId))}"]`)?.scrollIntoView({ behavior: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
  }
}

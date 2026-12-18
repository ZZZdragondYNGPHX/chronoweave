import { isCovenantStageEnabledForChat, isRestrictedCovenantChat, type MemoGraphSettings } from '../../types/settings';
import { nextCovenantCreatedAt, type CognitiveStageSnapshot, type StageDeliveryRecord } from '../../types/covenant';
import type { RollRecallChoice } from '../../types/runtime';
import { type SimulationInjectionSnapshot } from '../../types/simulation';
import { requiresIsolatedGeneration } from '../../core/epistemicPolicy';
import { compileCognitiveStage, insertRoleAnchors } from '../../core/cognitiveStage';
import type { RecallSnapshot, TruncationPlan } from '../../types/recall';
import { getProjectionSource } from '../../core/ledger';
import { resolveDualPassPreset, runDualPassIsolatedGeneration } from '../../core/dualPassGenerator';
import { formatRerollAnchorPrompt } from '../../core/sentinel';
import { estimateTokens } from '../../core/wireEncoder';
import { type ChatMessage } from '../../st/hostBridge';
import { applyInterceptorTruncation, mapInterceptorFloors } from '../../st/truncator';
import { type RuntimeSession, type RuntimeActions } from './runtimeSession';
import { type PreparedTurn } from './turnAssembler';

const warnings = {
  unresolved_group_speaker: '群聊发言角色尚未唯一确定，已启用安全中断以防视角越权泄露。',
  ambiguous_floor_mapping: '近楼层物理映射存在歧义，已启用安全中断以防私密内容泄露。',
  restricted_generation: '视角防护未能完成，已安全中止本次生成。',
  isolated_generation: '分角色独立生成未通过隔离校验或预设不可用，已安全中止本次生成。',
};

export class GenerationInterceptor {
  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'askRollRecallChoice' | 'cancelRecallLane' | 'checkPublishedRecall' | 'clearLoadedChat' | 'clearMemoryPrompt'
      | 'computeRecall' | 'computeRollContextKey' | 'fitsRollBudget' | 'graphForPath' | 'prepareTurn' | 'refresh'
      | 'reusableRollRecall' | 'simulationInjectionSnapshot' | 'stageSnapshot'>,
  ) {}

  async stageSnapshot(turn: PreparedTurn, recallSnapshot: RecallSnapshot | null, stale: () => boolean, proposalsPromptText = ''): Promise<CognitiveStageSnapshot | null> {
    const { settings } = this.session.state;
    const { chatId, turnContext, authorityForCheck: authorityGraph, projectedCovenants, queryText, recentTexts, currentFloorDeliveries } = turn;
    const ordinary = isCovenantStageEnabledForChat(settings.covenant, chatId) && settings.covenant.stageBriefingEnabled;
    if (!settings.enabled || !ordinary && !turn.reroll) return null;
    const { policy } = turnContext;
    const reroll = requiresIsolatedGeneration(policy) ? undefined : turn.reroll;
    const partitioned = policy.mode === 'scene_partitioned' && policy.audienceEntityIds.length > 1;
    const reserved = proposalsPromptText ? estimateTokens(proposalsPromptText + '\n') : 0;
    const compile = (budget: number, suppressNarrativeBeat = false) => {
      const anchors = reroll?.positiveAnchors.slice() ?? [];
      let block = anchors.length ? formatRerollAnchorPrompt(anchors) : '';
      while (anchors.length && estimateTokens(block) > budget) {
        anchors.pop();
        block = anchors.length ? formatRerollAnchorPrompt(anchors) : '';
      }
      const available = Math.max(0, budget - (block ? estimateTokens(block + '\n') : 0));
      const stage: CognitiveStageSnapshot = ordinary ? compileCognitiveStage({ chatId, turnContext, authorityGraph, recallSnapshot, covenants: projectedCovenants,
        currentFloorDeliveries, hasRerollAnchor: !!turn.reroll, suppressNarrativeBeat,
        covenantSettings: { ...settings.covenant, injectTokenBudget: available }, queryText, recentTexts })
        : { chatId, floorId: turnContext.effectiveMaxFloor, speakerEntityId: turnContext.speakerEntityId,
          onstageEntityIds: turnContext.policy.onstageNpcIds, perspective: turnContext.perspective, lanes: [], trajectories: [],
          actionableLoops: [], reconciledFacts: [], opportunity: null, promptText: '', estimatedTokens: 0 };
      if (proposalsPromptText) {
        const end = stage.promptText.lastIndexOf('</performance>');
        stage.promptText = end < 0 ? proposalsPromptText
          : stage.promptText.slice(0, end) + proposalsPromptText + '\n' + stage.promptText.slice(end);
      }
      if (block && reroll && partitioned) {
        const scoped = insertRoleAnchors(stage.promptText, reroll.actorId, block);
        if (scoped) stage.promptText = scoped;
        else {
          const shared = this.session.sentinel.sharedAnchors(turn).filter(line => anchors.includes(line));
          if (shared.length) stage.promptText = [formatRerollAnchorPrompt(shared), stage.promptText].filter(Boolean).join('\n');
        }
      } else if (block) stage.promptText = [block, stage.promptText].filter(Boolean).join('\n');
      return stage;
    };
    const snapshot = await this.session.fitInjectionBudget('chronoweave_stage', settings.covenant.injectTokenBudget, stale,
      compile, reserved, ({ narrativeBeat, narrativeAssessment }) => {
        if (!narrativeBeat) return;
        return budget => ({ ...compile(budget, true), narrativeAssessment, narrativeBeat: null });
      });
    if (snapshot) this.session.rememberSnapshot(snapshot, turn);
    return snapshot;
  }
  async previewCognitiveStage(queryOverride?: string): Promise<CognitiveStageSnapshot | null> {
    const revision = ++this.session.stagePreviewRevision, identity = this.session.captureChatIdentity(), chat = this.session.captureChatMessages();
    await this.session.ready;
    await this.session.latestRefresh;
    const { projectedGraph, settings, draftedSpeakerName, lastRecall } = this.session.state;
    const stale = () => revision !== this.session.stagePreviewRevision || !this.session.isChatIdentityCurrent(identity) || this.session.disposed
      || this.session.hasChatMessagesChanged(chat) || projectedGraph !== this.session.state.projectedGraph || settings !== this.session.state.settings
      || draftedSpeakerName !== this.session.state.draftedSpeakerName;
    if (stale() || this.session.strictDraftUnavailable() || !projectedGraph || projectedGraph.chatId !== this.session.host.chatId) return null;
    const turn = this.actions.prepareTurn(this.actions.graphForPath(projectedGraph.chatId), this.session.truncationPlan(), queryOverride);
    if (turn.failClosedReason) return null;
    const snapshot = await this.actions.stageSnapshot(turn, this.session.currentSnapshot(lastRecall, turn), stale);
    if (stale()) return null;
    this.session.setState({ lastStageBriefing: snapshot });
    return snapshot;
  }
  private recordDelivery(turn: PreparedTurn, stage: CognitiveStageSnapshot | null, world: SimulationInjectionSnapshot | null): void {
    const opportunity = stage?.opportunity, injectedWorldItemIds = world?.injectedItemIds ?? [];
    if (!turn.projectedCovenants || (!opportunity && !injectedWorldItemIds.length) || !this.session.host.getContext()?.setExtensionPrompt) return;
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
    const identity = this.session.captureChatIdentity(), { signal } = this.session.overrideAbort;
    const current = () => !this.session.disposed && !signal.aborted && chatId === this.session.host.chatId && this.session.isChatIdentityCurrent(identity)
      && turn.covenantResetEpoch === this.session.covenantResetEpoch && turn.simResetEpoch === this.session.simResetEpoch && this.session.isLiveBranchCurrent(liveBranchPath);
    if (!current()) return;
    void this.session.storage.recordStageDelivery(chatId, delivery, undefined, signal, current).then(() => {
      // A local preview can run before the next refresh reads the committed receipt.
      const live = this.session.state.projectedCovenants;
      if (!current() || live?.chatId !== chatId || live.deliveries.some(item => item.id === delivery.id)) return;
      this.session.setState({ projectedCovenants: { ...live, deliveries: [...live.deliveries, delivery] } });
    }).catch(error => { if (current()) this.session.logger.log('warn', 'stage', '舞台投递记录保存失败', error); });
  }
  private deliveryCopy(chatCopy: ChatMessage[], turn: PreparedTurn, plan: TruncationPlan, settings: MemoGraphSettings) {
    const { host } = this.session;
    const mode = settings.truncation.mode;
    if (mode === 'disabled' && !turn.masking) return;
    const floors = mapInterceptorFloors(chatCopy, host.chat, host.toolCallingSupported);
    if (turn.masking && (floors.length !== turn.floorIds?.length || floors.some((id, i) => id !== turn.floorIds![i]))) {
      return null;
    }
    if (mode === 'interceptor') {
      // Retain the physical mapping even when ST has already cropped or reordered the copy.
      const messages = chatCopy.map(message => ({ ...message }));
      const positions = new Map(messages.map((message, i) => [message, floors[i]]));
      try {
        const kept = applyInterceptorTruncation(messages, settings, host.chat, plan, host.toolCallingSupported);
        return kept.map(message => turn.maskedMessages.get(positions.get(message)!) ?? message);
      } catch {
        return null;
      }
    }
    const truncated = new Set(plan.truncatedFloorIds);
    const result: ChatMessage[] = [];
    for (let index = 0; index < chatCopy.length; index++) {
      const message = chatCopy[index], floorId = floors[index];
      if (mode === 'regex' && truncated.has(floorId)) {
        const extra = { ...message.extra };
        const hasAttachments = !!(extra.file || extra.files || extra.media || extra.tool_invocations || extra.display_text);
        for (const key of ['file', 'files', 'fileLength', 'media', 'tool_invocations', 'display_text',
          'reasoning', 'reasoning_duration', 'reasoning_signature', 'reasoning_display_text', 'swipe_info']) delete extra[key];
        if (hasAttachments) this.session.logger.log('warn', 'truncator', '已清除截断楼层在 Regex 后拼入的附件文本与临时引用', { floorId });
        const scrubbed: ChatMessage = { ...message, mes: '', extra };
        delete scrubbed.swipes;
        delete scrubbed.swipe_info;
        result.push(scrubbed);
        continue;
      }
      const masked = turn.maskedMessages.get(floorId);
      if (masked) { result.push(masked); continue; }
      if (turn.masking && !message.is_system) return null;
      result.push(message);
    }
    return result;
  }

  private async isolatedBriefing(turn: PreparedTurn, recall: RecallSnapshot, stale: () => boolean, signal: AbortSignal) {
    const { settings } = this.session.state;
    const { policy } = turn.turnContext;
    const world = turn.authorityForCheck.world;
    if (!world || settings.retrieval.mode === 'local_only') throw new Error('无法启用分角色独立生成');
    const { promptText } = await runDualPassIsolatedGeneration({
      world, authorityGraph: turn.authorityForCheck, policy, reroll: turn.reroll, llm: this.session.llm, signal,
      preset: resolveDualPassPreset(settings), containsWithheldText: turn.containsWithheldText,
      sanitizedQueryText: turn.queryText, sanitizedRecentTexts: turn.recentTexts,
      sentMessages: turn.sentMessages, sentFloorIds: turn.sentFloorIds, queryFloorId: turn.queryFloorId, cleanProse: turn.cleanProse,
    });
    if (stale()) return null;
    const stage = await this.actions.stageSnapshot(turn, recall, stale, promptText);
    if (!stage && !stale()) throw new Error('独立提议超出舞台预算');
    return stage;
  }

  async generateInterceptor(chatCopy: ChatMessage[], generationType: string | undefined = this.session.generationType, abort?: (stopInterceptors: boolean) => void): Promise<void> {
    this.session.sentinel.startGeneration(generationType);
    const pending = this.session.state.pendingRerollIntent;
    this.actions.cancelRecallLane('generation');
    const lane = this.session.recallLanes.generation, entryRevision = lane.revision;
    const identity = this.session.captureChatIdentity();
    await this.session.ready;
    if (entryRevision !== lane.revision || !this.session.isChatIdentityCurrent(identity) || this.session.disposed) return;
    const chatId = this.session.host.chatId;
    if (chatId && this.session.loadedChatId !== null && this.session.loadedChatId !== chatId) this.actions.clearLoadedChat();
    this.actions.cancelRecallLane('preview');
    const revision = lane.revision;
    const settings = this.session.state.settings;
    const { covenant } = settings;
    const restricted = isRestrictedCovenantChat(covenant, chatId);
    const masking = restricted && (covenant.maskNearFloorExplicitTags || covenant.epistemicGuardMode === 'scene_partitioned' && covenant.dualPassIsolatedGeneration)
      || !!this.session.state.projectedGraph?.world?.erasedSourceIds.size
      || !!this.session.state.projectedGraph?.world?.erasedContentHashes.size;
    if (chatCopy === this.session.host.chat && (settings.truncation.mode !== 'disabled' || masking)) {
      this.session.sentinel.cancelDirectedReroll();
      throw new Error('宿主传入原始 chat；ChronoWeave 拒绝修改原始记录');
    }
    const isRoll = generationType === 'swipe' || generationType === 'regenerate';
    let decision: { key: string; choice: RollRecallChoice } | undefined;
    try {
      this.session.clearSimulationPrompt();
      this.session.clearStagePrompt();
      this.session.host.setMemoryPrompt('', settings);
    } catch (error) {
      this.session.sentinel.cancelDirectedReroll();
      throw error;
    }
    if (!settings.enabled || !chatId) return this.session.sentinel.cancelDirectedReroll();
    const initialChat = this.session.captureChatMessages(), generationAbort = new AbortController();
    lane.abort = generationAbort; lane.chat = initialChat;
    let resolve!: (snapshot: RecallSnapshot | null) => void;
    const promise = new Promise<RecallSnapshot | null>(success => { resolve = success; });
    const refreshPromise = (async () => this.actions.refresh())();
    const generation = { chatId, truncationMode: settings.truncation.mode, refreshPromise, promise, resolve };
    this.session.activeGeneration = generation;
    const simResetEpoch = this.session.simResetEpoch;
    const previousGenerationRecall = this.session.lastGenerationRecall;
    let rollbackSavedRecall: (() => Promise<void>) | undefined;
    let snapshot: RecallSnapshot | null = null;
    let injected = false, abortedFailClosed = false;
    const failClosed = (reason: keyof typeof warnings, detail?: object) => {
      abortedFailClosed = true;
      const message = warnings[reason];
      try {
        this.session.host.publishGenerationPrompts('', '', '', settings);
        this.session.setState({ lastStageBriefing: null, lastSimulationInjection: null, lastRecall: null });
      } finally {
        try { abort?.(true); }
        finally {
          this.session.logger.log('warn', 'runtime', message, detail);
          this.session.toast('warning', message);
        }
      }
    };
    let generationPlan: TruncationPlan | undefined;
    try {
      generationPlan = this.session.truncationPlan(generationType === 'regenerate' && this.session.regenerationRemoved ? undefined : generationType, chatCopy);
      await Promise.all([refreshPromise, this.session.host.ensurePromptHelpersLoaded()]);
      let writes, covenantWrites;
      do {
        writes = this.session.simulationWrites; covenantWrites = this.session.covenantWrites;
        await Promise.all([writes, covenantWrites]);
      } while (writes !== this.session.simulationWrites || covenantWrites !== this.session.covenantWrites);
      if (generationAbort.signal.aborted || revision !== lane.revision || this.session.hasChatMessagesChanged(initialChat) || this.session.disposed || !chatId || chatId !== this.session.host.chatId || this.session.loadedChatId !== chatId || !this.session.state.settings.enabled || !this.session.state.truncationPlan) return;
      const speaker = this.session.state.draftedSpeakerName;
      // Changes to operational settings already invalidate the lane. Remembering a Roll choice keeps it live.
      const cancelled = () => generationAbort.signal.aborted || revision !== lane.revision || this.session.hasChatMessagesChanged(initialChat)
        || this.session.disposed || !this.session.isChatIdentityCurrent(identity) || chatId !== this.session.host.chatId || !this.session.state.settings.enabled
        || speaker !== this.session.state.draftedSpeakerName;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (cancelled()) return;
        const plan = this.session.truncationPlan(generationType === 'regenerate' && this.session.regenerationRemoved ? undefined : generationType, chatCopy);
        generationPlan = plan;
        this.session.logger.log('info', 'truncator', '生成拦截计划', { generationType, sent: plan.sentFloorIds, truncated: plan.truncatedFloorIds, bridge: plan.bridgeFloorIds, far: plan.farTruncatedFloorIds });
        this.session.setState({ truncationPlan: plan });
        if (cancelled() || !this.session.state.projectedGraph) return;
        const graphRevision = this.session.graphRevision, contentVersion = this.session.graphContentVersion;
        const injectionRevision = this.session.simulationInjectionRevision, projectionVersion = this.session.projectionVersion;
        // A remote veto can change the projection without changing the memory graph.
        const staleProjection = () => cancelled() || projectionVersion !== this.session.projectionVersion;
        const staleWorld = () => staleProjection() || simResetEpoch !== this.session.simResetEpoch || injectionRevision !== this.session.simulationInjectionRevision;
        const prepared = this.actions.prepareTurn(this.session.state.projectedGraph, plan, undefined, undefined, chatCopy, generationType);
        if (prepared.failClosedReason) return failClosed(prepared.failClosedReason, prepared.failClosedDetail);
        const turn: PreparedTurn = prepared;
        if (pending && pending === this.session.state.pendingRerollIntent) turn.reroll = this.session.sentinel.match(turn, generationType);
        const isolated = requiresIsolatedGeneration(turn.turnContext.policy);
        if (isolated && !covenant.stageBriefingEnabled) return failClosed('isolated_generation');
        const rollContextKey = this.actions.computeRollContextKey(turn, plan, settings);
        const mode = this.session.state.settings.retrieval.rollRecallMode;
        const totalBudget = Math.max(0, Math.floor(settings.budget.totalTokens));
        let reusableCandidate = isRoll && !turn.reroll && mode !== 'rerun' ? this.actions.reusableRollRecall(chatId, rollContextKey, plan) : undefined;
        if (reusableCandidate?.wireText) {
          if (!await this.actions.fitsRollBudget(reusableCandidate.wireText, totalBudget)) reusableCandidate = undefined;
          if (cancelled()) return;
          if (staleProjection()) continue;
        }
        if (isRoll && mode !== 'rerun' && !reusableCandidate) {
          this.session.logger.log('info', 'recall', 'Roll 未命中可复用记忆，已自动重新召回', { generationType, mode });
        }
        if (isRoll && mode === 'ask' && reusableCandidate && decision?.key !== rollContextKey) {
          const choice = await this.actions.askRollRecallChoice(generationType, reusableCandidate, generationAbort.signal);
          if (!choice || cancelled()) return;
          decision = { key: rollContextKey, choice };
          if (staleProjection()) continue;
          // The host model can change independently while the prompt is open.
          if (choice === 'reuse' && reusableCandidate.wireText) {
            if (!await this.actions.fitsRollBudget(reusableCandidate.wireText, totalBudget)) reusableCandidate = undefined;
            if (cancelled()) return;
            if (staleProjection()) continue;
          }
        }
        const world = await this.actions.simulationInjectionSnapshot(turn, staleWorld);
        if (cancelled()) return;
        let reusedOnRoll = false;
        if (reusableCandidate && (mode === 'reuse' || decision?.choice === 'reuse')) {
          const reusedSnapshot = { ...structuredClone(reusableCandidate), truncationPlan: plan, rollContextKey,
            reusedOnRoll: true, reusedFromRecallId: reusableCandidate.reusedFromRecallId ?? reusableCandidate.id };
          this.session.rememberSnapshot(reusedSnapshot, turn);
          this.session.logger.log('info', 'recall', 'Roll 沿用上次召回记忆', { generationType, recallId: reusedSnapshot.reusedFromRecallId, totalUsed: reusedSnapshot.tokenUsage.totalUsed });
          snapshot = reusedSnapshot;
          reusedOnRoll = true;
        } else {
          snapshot = await this.actions.computeRecall('generation', turn, plan, revision, generationAbort, initialChat, rollback => { rollbackSavedRecall = rollback; });
        }
        let briefing: CognitiveStageSnapshot | null = null;
        if (snapshot && !staleProjection() && isolated) {
          try { briefing = await this.isolatedBriefing(turn, snapshot, staleProjection, generationAbort.signal); }
          catch (error) {
            if (cancelled()) return;
            return failClosed('isolated_generation');
          }
        } else if (snapshot && !staleProjection()) {
          briefing = await this.actions.stageSnapshot(turn, snapshot, staleProjection);
        }
        if (snapshot) {
          const { isCancelled, isContentStale } = await this.actions.checkPublishedRecall(generationAbort, cancelled, graphRevision, contentVersion);
          if (isCancelled || isContentStale) {
            snapshot = null;
            if (isCancelled) return;
          }
        }
        if (cancelled()) return;
        if (staleProjection() || this.session.graphRevision !== graphRevision || this.session.graphContentVersion !== contentVersion) snapshot = null;
        if (!snapshot) {
          await rollbackSavedRecall?.();
          rollbackSavedRecall = undefined;
          if (attempt < 2) await this.actions.refresh();
          continue;
        }
        const copy = this.deliveryCopy(chatCopy, turn, plan, settings);
        if (copy === null) return failClosed('ambiguous_floor_mapping', {
          stage: 'delivery', reason: 'mapping_invalid', copyCount: chatCopy.length,
          mappedCount: turn.floorIds?.length, sentCount: plan.sentFloorIds.length,
        });
        if (staleProjection() || graphRevision !== this.session.graphRevision || contentVersion !== this.session.graphContentVersion) return;
        const currentIntent = turn.reroll && this.session.sentinel.match(turn, generationType);
        if (turn.reroll && (!briefing || turn.reroll.nonce !== currentIntent?.nonce
          || JSON.stringify(turn.reroll.positiveAnchors) !== JSON.stringify(currentIntent.positiveAnchors))) {
          return failClosed('restricted_generation');
        }
        const armed = this.session.sentinel.prepareArm(turn, generationType);
        const simulation = staleWorld() ? null : world;
        const stage = briefing;
        if (copy && chatCopy === this.session.host.chat) throw new Error('宿主传入原始 chat；ChronoWeave 拒绝修改原始记录');
        if (copy) chatCopy.splice(0, chatCopy.length, ...copy);
        this.session.host.publishGenerationPrompts(simulation?.promptText ?? '', stage?.promptText ?? '', snapshot.wireText, this.session.state.settings);
        injected = true;
        this.session.sentinel.commit(armed, turn.reroll);
        snapshot.rollContextKey = rollContextKey;
        this.session.lastGenerationRecall = snapshot;
        this.session.setState({ lastRecall: snapshot, lastSimulationInjection: simulation, lastStageBriefing: stage });
        this.recordDelivery(turn, stage, simulation);
        if (!reusedOnRoll) {
          try {
            await this.session.storage.commitGenerationRecall(chatId, snapshot.id, rollContextKey, () => this.session.disposed);
          } catch (error) {
            this.session.logger.log('warn', 'recall', '提交生成召回缓存失败', error);
          }
        }
        return;
      }
      if (restricted && !cancelled()) failClosed('restricted_generation');
    } catch (error) {
      if (this.session.activeGeneration !== generation || generationAbort.signal.aborted || revision !== lane.revision
        || !this.session.isChatIdentityCurrent(identity) || this.session.disposed || !this.session.state.settings.enabled
        || this.session.hasChatMessagesChanged(initialChat)) return;
      if (restricted && !injected && !abortedFailClosed) {
        this.session.logger.log('error', 'runtime', warnings.restricted_generation, error);
        failClosed('restricted_generation');
      } else this.actions.clearMemoryPrompt();
      throw error;
    } finally {
      if (!injected && this.session.activeGeneration === generation) {
        this.session.sentinel.disarm();
        if (pending === this.session.state.pendingRerollIntent) this.session.sentinel.cancelDirectedReroll();
      }
      if (!injected && rollbackSavedRecall) {
        await rollbackSavedRecall();
        if (snapshot && this.session.lastGenerationRecall?.id === snapshot.id && this.session.activeGeneration === generation) {
          this.session.lastGenerationRecall = previousGenerationRecall;
        }
      }
      const restorePlan = generationPlan ?? this.session.state.truncationPlan;
      if (!injected && !abortedFailClosed && settings.truncation.mode === 'regex' && this.session.activeGeneration === generation && !this.session.disposed
        && chatId === this.session.host.chatId && !this.session.hasChatMessagesChanged(initialChat) && restorePlan) {
        const floorIds = mapInterceptorFloors(chatCopy, this.session.host.chat, this.session.host.toolCallingSupported);
        for (let index = 0; index < chatCopy.length; index++) {
          const floorId = floorIds[index], original = this.session.host.chat[floorId];
          if (!restorePlan.truncatedFloorIds.includes(floorId) || !original?.mes) continue;
          const message = chatCopy[index];
          const hasBody = message.mes === original.mes || message.mes.startsWith(`${original.mes}\n`) || message.mes.startsWith(`${original.mes}\r\n`);
          const extra = { ...chatCopy[index].extra };
          delete extra.display_text;
          chatCopy[index] = { ...message, mes: hasBody ? message.mes : message.mes === '' ? original.mes : `${original.mes}\n${message.mes}`, extra };
        }
      }
      if (lane.abort === generationAbort) { lane.abort = undefined; lane.chat = undefined; }
      generation.resolve(injected ? snapshot : null);
      if (this.session.activeGeneration === generation) this.session.activeGeneration = undefined;
    }
  }
}

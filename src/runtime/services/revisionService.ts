import type { GraphEdge, ManualGraphOverrides } from '../../types/graph';
import { nextCovenantCreatedAt, type ContinuityAlertResolution, type CovenantAction, type SwipeBranchDiffReport } from '../../types/covenant';
import type { ManualEditAction, ManualOverrideAction } from '../../types/runtime';
import { type SimulationOverrideAction, type SimulationSource } from '../../types/simulation';
import { applySimulationOverrideAction } from '../../core/simulationLedger';
import { buildCovenantDraftFromEvent, createCovenantRecord, projectCovenants } from '../../core/covenantEngine';
import { computeSwipeBranchDiff } from '../../core/swipeDiff';
import { alertClaimId, alertGuessAssertionId, alertKnowledgeEdgeId, getProjectionSource, isAlertKnowledgeId, projectGraph, resolveMergedEntityId } from '../../core/ledger';
import { hashJson } from '../../core/hash';
import { manualRevision } from '../../core/cognitive/manualRevision';
import { type RuntimeSession, matchesExpectedBranch, type RuntimeActions } from './runtimeSession';

function nextGrantCreatedAt(overrides: ManualGraphOverrides, now = Date.now()): number {
  for (const grant of overrides.alertKnowledgeGrants ?? []) now = Math.max(now, grant.createdAt + 1);
  for (const guess of overrides.alertGuessBeliefs ?? []) now = Math.max(now, guess.createdAt + 1);
  return now;
}

function revokeAlertKnowledge(overrides: ManualGraphOverrides, alertId: string, sourcePath: SimulationSource[], createdAt: number) {
  (overrides.alertKnowledgeGrants ??= []).push({ id: alertKnowledgeEdgeId(alertId), alertId, active: false, sourcePath, createdAt });
}

export class RevisionService {
  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'branchPath' | 'branchSnapshot' | 'cancelAllRecalls' | 'cancelSimulationJob' | 'graphForPath'
      | 'previewCognitiveStage' | 'previewTagCleaning' | 'projectWorld' | 'refresh' | 'reportError'>,
  ) {}

  invalidateOverrideQueues(): void {
    this.session.covenantResetEpoch++;
    this.session.simResetEpoch++;
    this.session.covenantWrites = Promise.resolve();
    this.session.simulationWrites = Promise.resolve();
  }
  cancelOverrideWrites(): void {
    this.invalidateOverrideQueues();
    this.session.overrideAbort.abort(new DOMException('当前聊天的人工修正已失效', 'AbortError'));
    this.session.overrideAbort = new AbortController();
  }
  applySimulationOverride(action: SimulationOverrideAction, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    const { branchPath: pinnedSwipes, liveBranchPath } = this.actions.branchSnapshot();
    if (!matchesExpectedBranch(pinnedSwipes, options?.expectedBranch)) {
      void this.actions.refresh().catch(error => this.actions.reportError(error));
      return Promise.reject(new Error('当前对话分支已切换，请刷新后重试'));
    }
    if (this.session.state.simulationJob) this.actions.cancelSimulationJob();
    this.session.clearSimulationPrompt();
    const identity = this.session.captureChatIdentity(), { chatId } = identity, { signal } = this.session.overrideAbort;
    const epoch = this.session.simResetEpoch;
    const current = () => !this.session.disposed && !signal.aborted && epoch === this.session.simResetEpoch
      && this.session.isChatIdentityCurrent(identity) && this.session.isLiveBranchCurrent(liveBranchPath);
    const operation = this.session.simulationWrites.then(async () => {
      await this.session.ready;
      if (!current()) return;
      await this.actions.refresh();
      if (!current() || !chatId) return;
      const ledger = this.session.simulationLedger;
      if (!ledger || !this.session.state.projectedSimulation || this.session.state.projectedSimulation.chatId !== chatId) throw new Error('尚未选择聊天');
      await this.session.storage.mutateSimulationOverrides(chatId, async (overrides, { loadDeltas }) => {
        const deltas = await loadDeltas();
        if (!current() || !this.session.matchesPublishedSources(deltas, pinnedSwipes) || !matchesExpectedBranch(this.actions.branchSnapshot({ deltas }).branchPath, pinnedSwipes)) return false;
        const graph = this.actions.graphForPath(chatId, pinnedSwipes, deltas);
        const targetSimulation = this.actions.projectWorld(graph, { ...ledger, overrides });
        return applySimulationOverrideAction(overrides, action, targetSimulation);
      }, signal, current);
      if (!current()) return;
      this.session.simRevision++;
      this.session.setState({ lastSimulationInjection: null });
      await this.actions.refresh();
    });
    this.session.simulationWrites = operation.catch(() => {});
    return operation;
  }
  resetCurrentChatSimulation(): Promise<void> {
    if (this.session.state.simulationJob) this.actions.cancelSimulationJob();
    this.session.clearSimulationPrompt();
    const identity = this.session.captureChatIdentity(), { chatId } = identity, { signal } = this.session.overrideAbort;
    if (!chatId) return Promise.reject(new Error('尚未选择聊天'));
    const epoch = ++this.session.simResetEpoch;
    const current = () => !this.session.disposed && !signal.aborted && epoch === this.session.simResetEpoch && this.session.isChatIdentityCurrent(identity);
    const operation = this.session.simulationWrites.then(async () => {
      await this.session.ready;
      if (!current()) return;
      await this.session.storage.resetSimulation(chatId, signal);
      this.session.simRevision++;
      if (current()) {
        this.session.setState({ lastTensionPreview: null, lastSimulationInjection: null });
        await this.actions.refresh();
        if (current()) this.session.toast('success', '已清空当前聊天的推演记录');
      }
    });
    this.session.simulationWrites = operation.catch(() => {});
    return operation;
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
    const identity = this.session.captureChatIdentity(), { chatId } = identity, { signal } = this.session.overrideAbort;
    if (!chatId) return Promise.reject(new Error('尚未选择聊天'));
    const { branchPath: sourcePath, liveBranchPath } = this.actions.branchSnapshot();
    if (action && !matchesExpectedBranch(sourcePath, expectedBranch)) {
      void this.actions.refresh().catch(error => this.actions.reportError(error));
      return Promise.reject(new Error('当前对话分支已切换，请刷新后重试'));
    }
    if (!sourcePath.length && (action?.type === 'resolve_alert' || action?.type === 'resolve_alerts')) {
      return Promise.reject(new Error('当前对话分支不存在该告警，请刷新后重试'));
    }
    if (!action) this.session.covenantResetEpoch++;
    const epoch = this.session.covenantResetEpoch;
    const current = () => !this.session.disposed && !signal.aborted && epoch === this.session.covenantResetEpoch
      && this.session.isChatIdentityCurrent(identity) && (!action || this.session.isLiveBranchCurrent(liveBranchPath));
    this.session.sentinel.cancelDirectedReroll();
    this.actions.cancelAllRecalls();
    this.session.clearStagePrompt();
    const operation = this.session.covenantWrites.then(async () => {
      await this.session.ready;
      if (this.session.deletionWrites) await this.session.deletionWrites;
      if (!current()) return false;
      let committed = false, branchMismatch = false;
      if (!action) {
        await this.session.storage.resetCovenants(chatId, signal);
        committed = true;
        if (current()) {
          this.session.historicalGraphCache.clear();
          this.session.graphRevision++;
        }
      } else {
        const source = sourcePath.at(-1)!;
        const { floorId, swipeId } = source;
        let updatedGraph: ManualGraphOverrides | undefined;
        let rejected = false;
        await this.session.storage.mutateCovenantOverrides(chatId, async (overrides, { loadDeltas, loadOverrides, updateOverrides }) => {
          updatedGraph = undefined;
          rejected = false;
          branchMismatch = false;
          const deltas = await loadDeltas();
          if (!current()) { rejected = true; return false; }
          if (!this.session.matchesPublishedSources(deltas, sourcePath) || !matchesExpectedBranch(this.actions.branchSnapshot({ deltas }).branchPath, sourcePath)) { rejected = true; branchMismatch = true; return false; }
          const stored = await loadOverrides();
          if (!current()) { rejected = true; return false; }
          const graph = this.actions.graphForPath(chatId, sourcePath, deltas, stored);
          const createdAt = nextCovenantCreatedAt(overrides);
          const scope = { sourcePath, createdAt };
          // 在同一 Manifest 下回放候选写入，避免删除事件后迟到的草稿或补丁重新落盘。
          if (action.type === 'create') overrides.creations.push(createCovenantRecord(action.draft, sourcePath, createdAt));
          const projectDraft = () => projectCovenants({ graph, deltas, manualOverrides: overrides,
            activeFloorSwipes: sourcePath, ...this.session.covenantContext() });
          const latestRecord = (id: string) => projectDraft().covenants.get(id);
          const target = action.type === 'record_outcome' ? action.update.covenantId
            : action.type === 'edit' || action.type === 'upsert_participant' ? action.id : undefined;
          if (target && !latestRecord(target)) throw new Error('当前分支不存在该默契');
          switch (action.type) {
            case 'create':
              if (latestRecord(action.draft.id)?.createdAt !== createdAt) throw new Error('默契来源已失效，请刷新后重试');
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
                  ...(evidenceEventId ? { evidenceEventId } : {}), relatedOutcomeId: entry.id,
                  patch: pendingOffer ? { pendingOffer: { ...pendingOffer, signalText } } : { signal: signalText } });
              }
              break;
            }
            case 'resolve_alert':
            case 'resolve_alerts': {
              const ids = new Set(action.type === 'resolve_alert' ? [action.alertId] : action.alertIds);
              const manual = graph.manualOverrides;
              const { alerts } = projectDraft();
              const byId = new Map(alerts.map(alert => [alert.id, alert]));
              if ([...ids].some(id => !byId.has(id))) throw new Error('当前对话分支不存在该告警，请刷新后重试');
              const active = getProjectionSource(graph)?.activeAlertGrants;
              const { resolution, note } = action;
              const silence = (resolution === 'dismissed' || resolution === 'resolved') && !note?.trim();
              const descendantDecisions = new Set<string>();
              if (silence) {
                // 兄弟分支上的既有裁决也必须保留，不能用更短的路径覆盖它。
                for (const history of [overrides.alertResolutions, manual.alertKnowledgeGrants ?? [], manual.alertGuessBeliefs ?? []]) {
                  for (const { alertId, sourcePath } of history) {
                    if (!ids.has(alertId) || descendantDecisions.has(alertId)) continue;
                    const alert = byId.get(alertId)!;
                    if (sourcePath.some(step => step.floorId > alert.floorId)) descendantDecisions.add(alertId);
                  }
                }
              }
              let timestamp = nextGrantCreatedAt(manual, createdAt);
              const graphChanges = new Set<string>();
              for (const alertId of ids) {
                const alert = byId.get(alertId)!;
                const scope = { sourcePath, createdAt: timestamp++ };
                if (alert.kind === 'epistemic_leak') {
                  const id = alertKnowledgeEdgeId(alertId);
                  const prior = active?.get(id);
                  const guessId = alertGuessAssertionId(alertId);
                  const actorId = alert.involvedEntityIds[0];
                  const claimId = alertClaimId(alert, id => graph.world?.assertionHistory.get(id)?.claim);
                  const changeGuess = resolution === 'marked_guess' || alert.resolution === 'marked_guess' || graph.world?.assertions.has(guessId);
                  if ((changeGuess || resolution === 'confirmed_retcon') && (!actorId || !claimId || !graph.world?.claims.has(claimId)
                    || !graph.entities.has(resolveMergedEntityId(actorId, graph.world.mergedEntities)))) {
                    throw new Error('当前分支缺少告警关联的角色或秘密事件，请刷新后重试');
                  }
                  if (changeGuess && claimId) {
                    (manual.alertGuessBeliefs ??= []).push({ ...scope, id: guessId, alertId, actorId, claimId,
                      floorId: alert.floorId, swipeId: alert.swipeId, active: resolution === 'marked_guess' });
                    graphChanges.add(alertId);
                  }
                  if (resolution === 'confirmed_retcon' && claimId) {
                    const edge: GraphEdge = {
                      id, kind: 'KNOWS', fromId: actorId, toId: claimId, label: '已确认知情', ...(note ? { detail: note } : {}),
                      validFromFloor: alert.floorId, sourceFloor: alert.floorId, sourceSwipeId: alert.swipeId, weight: 1,
                    };
                    if (prior && alert.resolution === resolution && alert.resolvedAt === prior.createdAt
                      && hashJson(prior.sourcePath) === hashJson(sourcePath) && hashJson(prior.edge) === hashJson(edge)) continue;
                    (manual.alertKnowledgeGrants ??= []).push({ ...scope, id, alertId, active: true, edge });
                    graphChanges.add(alertId);
                  } else if (prior) {
                    revokeAlertKnowledge(manual, alertId, sourcePath, scope.createdAt);
                    graphChanges.add(alertId);
                  }
                }
                const mutatesGraph = graphChanges.has(alertId);
                if (silence && !mutatesGraph && !descendantDecisions.has(alertId)) {
                  const alertPrefix = sourcePath.filter(step => step.floorId <= alert.floorId);
                  if (alertPrefix.length) scope.sourcePath = alertPrefix;
                }
                overrides.alertResolutions.push({ ...scope, alertId, resolution, note });
              }
              if (graphChanges.size) updatedGraph = await updateOverrides(current => Object.assign(current, manual));
              break;
            }
          }
        }, signal, current);
        committed = !rejected && current();
        if (updatedGraph && current()) {
          this.session.overrides = updatedGraph;
          this.session.historicalGraphCache.clear();
          this.session.graphRevision++;
        }
      }
      if (!current()) return false;
      if (committed) this.session.sentinel.cancelDirectedReroll();
      if (branchMismatch) {
        await this.actions.refresh();
        return false;
      }
      await this.actions.refresh();
      if (current()) await this.actions.previewCognitiveStage();
      return committed;
    });
    this.session.covenantWrites = operation.then(() => {}, () => {});
    return operation;
  }
  async createCovenantFromEvent(eventId: string): Promise<void> {
    const graph = this.session.state.projectedGraph, event = graph?.events.get(eventId);
    if (!graph || !event || graph.chatId !== this.session.host.chatId) throw new Error('当前聊天找不到该事件');
    const draft = buildCovenantDraftFromEvent(event, graph);
    const created = await this.writeCovenantOverrides({ type: 'create', draft });
    if (created && !this.session.disposed && graph.chatId === this.session.host.chatId) this.session.toast('success', `已创建默契「${draft.title}」`);
  }
  resolveContinuityAlert(alertId: string, resolution: ContinuityAlertResolution, note?: string, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    return this.applyCovenantAction({ type: 'resolve_alert', alertId, resolution, note }, options);
  }
  resolveContinuityAlerts(alertIds: string[], resolution: ContinuityAlertResolution, note?: string, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    return this.applyCovenantAction({ type: 'resolve_alerts', alertIds, resolution, note }, options);
  }
  async computeSwipeDiff(floorId: number): Promise<SwipeBranchDiffReport | null> {
    const identity = this.session.captureChatIdentity(), message = this.session.host.chat[floorId];
    const epoch = this.session.covenantResetEpoch, simEpoch = this.session.simResetEpoch;
    const stale = () => this.session.disposed || !this.session.isChatIdentityCurrent(identity) || message !== this.session.host.chat[floorId]
      || epoch !== this.session.covenantResetEpoch || simEpoch !== this.session.simResetEpoch;
    if (!message || !Number.isSafeInteger(floorId) || floorId < 0) return null;
    await this.session.ready;
    await Promise.all([this.session.simulationWrites, this.session.covenantWrites, this.session.deletionWrites]);
    const chatId = this.session.host.chatId, settings = this.session.state.settings;
    if (!chatId || stale()) return null;
    const [deltas, manualOverrides, simulation, manualCovenantOverrides] = await Promise.all([
      this.session.storage.getDeltas(chatId, { includeEmbeddings: false }), this.session.storage.getOverrides(chatId),
      this.session.storage.loadSimulation(chatId), this.session.storage.loadCovenantOverrides(chatId),
    ]);
    if (stale() || settings !== this.session.state.settings) return null;
    const rules = this.session.getEffectiveTagRules();
    const swipes = (message.swipes?.length ? message.swipes : [message.mes]).map(text => this.actions.previewTagCleaning(text, rules).cleanedProse);
    const context = this.session.covenantContext();
    return computeSwipeBranchDiff({ chatId, floorId, activeFloorSwipes: this.actions.branchPath(), swipes, deltas, manualOverrides, ...context,
      currentPairedUserProseHashes: this.session.pairedUserHashes(this.session.host.chat, context), simDeltas: simulation.deltas,
      manualSimOverrides: simulation.overrides, manualCovenantOverrides, simulationSettings: settings.simulation });
  }
  applyManualEdit(action: ManualEditAction, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    return this.applyManualOverride(action, options);
  }
  async applyManualOverride(action: ManualOverrideAction, options?: { expectedBranch?: ReadonlyArray<SimulationSource> }): Promise<void> {
    const pinned = action.type === 'unpin_dangling' || action.type === 'record_actor_amnesia'
      ? { chatId: this.session.host.chatId, liveBranchPath: this.session.liveBranchPath(), branchPath: this.actions.branchPath() } : undefined;
    const pendingGrant = 'edgeId' in action && isAlertKnowledgeId(action.edgeId)
      ? { action, chatId: this.session.host.chatId, liveBranchPath: this.session.liveBranchPath() } : undefined;
    await this.session.ready;
    const branchChanged = (): never => {
      void this.actions.refresh().catch(error => this.actions.reportError(error));
      throw new Error('当前对话分支已切换，请刷新后重试');
    };
    const graph = this.session.state.projectedGraph;
    const chatId = this.session.host.chatId;
    const capturedChat = pendingGrant ?? pinned;
    if (capturedChat && (capturedChat.chatId !== chatId || !this.session.isLiveBranchCurrent(capturedChat.liveBranchPath))) branchChanged();
    if (!graph || !chatId || this.session.loadedChatId === null || this.session.loadedChatId !== chatId || graph.chatId !== this.session.loadedChatId) throw new Error('聊天尚未加载完成或已切换，拒绝写入人工修正');
    const grantEdit = pendingGrant && { ...pendingGrant, branchPath: this.actions.branchPath() };
    const captured = pinned ?? grantEdit;
    const branchCurrent = () => !captured || (!this.session.disposed && this.session.host.chatId === captured.chatId
      && this.session.isLiveBranchCurrent(captured.liveBranchPath)
      && matchesExpectedBranch(this.actions.branchPath(), captured.branchPath));
    const checkBranch = () => {
      if (!branchCurrent() || (options?.expectedBranch && !matchesExpectedBranch(captured?.branchPath ?? this.actions.branchPath(), options.expectedBranch))) branchChanged();
    };
    checkBranch();
    switch (action.type) {
      case 'set_floor_time_mark':
      case 'clear_floor_time_override': {
        const currentMessage = this.session.host.chat[action.floorId];
        const projectedSwipe = graph.activeFloorSwipes.find(path => path.floorId === action.floorId)?.swipeId;
        if (!Number.isInteger(action.floorId) || action.floorId < 0 || !Number.isInteger(action.swipeId) || action.swipeId < 0
          || !currentMessage || this.session.trackedChatMessages[action.floorId] !== currentMessage
          || projectedSwipe !== action.swipeId || (currentMessage.swipe_id ?? 0) !== action.swipeId) {
          throw new Error('当前楼层或 Swipe 已切换，请刷新后再修改时间标桩');
        }
        break;
      }
      case 'merge_entities': {
        if (this.session.host.chat.length !== graph.activeFloorSwipes.length || graph.activeFloorSwipes.some(path => (this.session.host.chat[path.floorId]?.swipe_id ?? 0) !== path.swipeId)) {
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
    this.session.sentinel.cancelDirectedReroll();
    this.actions.cancelAllRecalls();
    this.session.graphRevision++;
    this.session.clearStagePrompt();
    this.session.host.setMemoryPrompt('', this.session.state.settings);
    const write = this.session.storage.updateOverrides(chatId, async (overrides, { loadDeltas }) => {
      checkBranch();
      if (grantEdit) {
        const { action: edit, branchPath: sourcePath } = grantEdit;
        const deltas = await loadDeltas();
        if (!branchCurrent() || !this.session.matchesPublishedSources(deltas, sourcePath) || !matchesExpectedBranch(this.actions.branchSnapshot({ deltas }).branchPath, sourcePath)) branchChanged();
        const current = this.actions.graphForPath(chatId, sourcePath, deltas, overrides);
        const grant = getProjectionSource(current)?.activeAlertGrants?.get(edit.edgeId);
        const missing = '当前对话分支不存在该知情边，请刷新后重试';
        if (!current.edges.has(edit.edgeId)) throw new Error(missing);
        const createdAt = nextGrantCreatedAt(overrides);
        if (edit.type === 'delete_edge') {
          const alertId = grant?.alertId ?? this.session.state.continuityAlerts?.find(alert => alertKnowledgeEdgeId(alert.id) === edit.edgeId)?.id;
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
      const deltas = await loadDeltas();
      checkBranch();
      if (pinned && (!this.session.matchesPublishedSources(deltas, pinned.branchPath)
        || !matchesExpectedBranch(this.actions.branchSnapshot({ deltas }).branchPath, pinned.branchPath))) branchChanged();
      const current = pinned ? this.actions.graphForPath(chatId, pinned.branchPath, deltas, overrides)
        : projectGraph(chatId, graph.activeFloorSwipes, deltas, overrides, getProjectionSource(graph)?.options);
      const revision = manualRevision(current, action, Date.now(), overrides.revisions.length);
      overrides.revisions.push(revision);
    }, undefined, captured ? branchCurrent : undefined);
    const refreshAfterRetraction = async () => {
      this.session.lastGenerationRecall = null;
      this.session.setState({ lastRecall: null });
      this.session.historicalGraphCache.clear();
      await this.actions.refresh();
    };
    const { overrides, committed } = await write.catch(async error => {
      // 发布后响应丢失或旧分片清理失败时，以真正生效的 Manifest 重建投影。
      if (action.type === 'delete_event' && this.session.host.chatId === chatId) {
        try { await refreshAfterRetraction(); }
        catch (refreshError) { throw new AggregateError([error, refreshError], '删除提交异常且图谱刷新失败'); }
      }
      throw error;
    });
    if (!committed) branchChanged();
    if (this.session.host.chatId === chatId) {
      this.session.sentinel.cancelDirectedReroll();
      this.session.overrides = overrides;
      this.session.graphRevision++;
      if (action.type === 'delete_event' || action.type === 'record_actor_amnesia') return refreshAfterRetraction();
      this.session.historicalGraphCache.clear();
    }
    await this.actions.refresh();
  }
}

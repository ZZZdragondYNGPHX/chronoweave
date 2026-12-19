import type { ChapterSummaryNode, FloorDelta, FloorTimeMark, ProjectedGraph } from '../../types/graph';
import type { MemoGraphRuntimeState } from '../../types/runtime';
import { isSimulationEnabledForChat, type SimulationExportSlice, type SimulationInjectionSnapshot, type SimulationSource } from '../../types/simulation';
import { applySimulationReceptions, buildLocalPulseTick, projectSimulation, type ReceptionRequest } from '../../core/simulationLedger';
import { evaluateWorldTension } from '../../core/tensionEngine';
import { encodeSimulationInjection } from '../../core/simulationInjector';
import { matchesBranchSourcePath } from '../../core/covenantEngine';
import { isRestrictedCovenantChat } from '../../types/settings';
import { consolidateL2ForAudience, type L2ActorConsolidation } from '../../core/l2Consolidator';
import { filterByPerspective } from '../../core/epistemic';
import { ChapterCompactor, chapterAudience, chapterSummaryId, detectNaturalChapterBoundary, refreshChapterStatuses, projectChapterGraph, type ChapterOptions } from '../../core/chapterCompactor';
import { effectiveFloorDeltaStatus, getProjectionSource, isFloorDeltaValid } from '../../core/ledger';
import { sliceProjectedGraphAsOfFloor } from '../../core/temporal';
import { canonicalJson } from '../../core/hash';
import { redactText } from '../../core/devLogger';
import { type RuntimeSession, matchesExpectedBranch, type RuntimeActions } from './runtimeSession';
import { type PreparedTurn } from './turnAssembler';

function floorDeltaContentKey(delta: FloorDelta): string {
  return canonicalJson({
    ...delta,
    upsertEntities: delta.upsertEntities.map(({ embedding: _embedding, ...entity }) => entity),
    upsertEvents: delta.upsertEvents.map(({ embedding: _embedding, ...event }) => event),
    evidenceSpans: delta.evidenceSpans.map(({ embedding: _embedding, ...span }) => span),
  });
}
type SimulationBranch = Pick<ProjectedGraph, 'chatId' | 'activeFloorSwipes' | 'floorProseHashes' | 'floorDeltaStatus'>;

function* readyChapterSegments(
  chronicle: MemoGraphRuntimeState['chronicle'],
  minStart: number,
  extractUsers: boolean,
  coveredByChapter: ReadonlySet<number>,
) {
  let segmentStart = minStart;
  let extracted: number[] = [], coveredFloors = new Set<number>();
  for (const item of chronicle) {
    if (item.floorId < minStart) continue;
    if (coveredByChapter.has(item.floorId)) {
      if (extracted.length) yield { segmentStart, extracted, coveredFloors };
      segmentStart = item.floorId + 1;
      extracted = [];
      coveredFloors = new Set();
      continue;
    }
    const visible = !item.isHidden && item.zone !== 'hidden';
    if (visible && item.status !== 'ok' && (item.role !== 'user' || extractUsers)) {
      if (extracted.length) yield { segmentStart, extracted, coveredFloors };
      if (item.status === 'pending') return;
      segmentStart = item.floorId + 1;
      extracted = [];
      coveredFloors = new Set();
      continue;
    }
    if (visible && item.status === 'ok') extracted.push(item.floorId);
    coveredFloors.add(item.floorId);
  }
  if (extracted.length) yield { segmentStart, extracted, coveredFloors };
}

export class ConsolidationService {
  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'branchPath' | 'branchSnapshot' | 'cancelAllRecalls' | 'graphForPath' | 'prepareTurn' | 'refresh'
      | 'reportError' | 'simulationView' | 'updateSettings'>,
  ) {}

  hasSimulationSourceChanged(source: ReturnType<RuntimeSession['captureChatMessages']>): boolean {
    const current = this.session.captureChatMessages();
    return current.length < source.length || source.some((entry, index) => {
      const next = current[index];
      return next.ref !== entry.ref || next.mes !== entry.mes || next.name !== entry.name || next.swipeId !== entry.swipeId || next.isSystem !== entry.isSystem;
    });
  }
  cancelSimulationJob(): void {
    this.session.simulationRevision++;
    this.session.simulationAbort?.abort(new DOMException('推演已取消', 'AbortError'));
    this.session.simulationAbort = undefined;
    this.session.simulationOrigin = undefined;
    this.session.clearSimulationPrompt();
    this.session.setState({ simulationJob: null });
  }
  simulationView(floorId: number) {
    const graph = this.session.state.projectedGraph, ledger = this.session.simulationLedger;
    if (!graph || !ledger || !this.session.state.projectedSimulation || floorId < 0) return null;
    if (floorId >= this.session.host.chat.length - 1) return { graph, simulation: this.session.state.projectedSimulation };
    const slicedGraph = sliceProjectedGraphAsOfFloor(graph, floorId, { preserveDeletions: true });
    return { graph: slicedGraph, simulation: this.projectWorld(slicedGraph, ledger) };
  }
  private simulationBranch(graph: SimulationBranch) {
    const chat = this.session.host.chat;
    const paths = graph.activeFloorSwipes.map(({ floorId, swipeId }) => {
      const message = chat[floorId];
      return message && (message.swipes || this.session.guardsSwipe(graph.chatId, floorId, swipeId))
        ? { floorId, swipeId, proseHash: graph.floorProseHashes?.get(floorId) } : { floorId, swipeId };
    });
    const active = new Map(paths.map(path => [path.floorId, path.swipeId]));
    const matches = (path?: SimulationSource[]) => matchesBranchSourcePath(path, active, graph.floorProseHashes)
      && !path?.some(source => !source.proseHash && graph.floorDeltaStatus.get(source.floorId) === 'stale_edit');
    return { paths, active, matches };
  }
  projectWorld(graph: ProjectedGraph, ledger: SimulationExportSlice) {
    const { paths, active, matches } = this.simulationBranch(graph);
    const onPath = (op: { sourcePath?: SimulationSource[]; source?: SimulationSource }) =>
      matches(op.sourcePath) && (!op.source || matches([op.source]));
    const overrides = { receptions: ledger.overrides.receptions?.filter(r => onPath(r.state)), patches: ledger.overrides.patches.filter(onPath),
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
    return projectSimulation(graph.chatId, paths, deltas, overrides, graph, this.session.state.settings.simulation);
  }
  async recordSimulationReception(group: ReceptionRequest['group'], id: string, state: ReceptionRequest['state']): Promise<boolean> {
    await this.session.ready;
    const { host, state: { settings }, overrideAbort: { signal } } = this.session;
    const chatId = host.chatId;
    if (!chatId || !isSimulationEnabledForChat(settings.simulation, chatId)) return false;
    const { branchPath, activeDeltas, liveBranchPath } = this.actions.branchSnapshot();
    const path = branchPath.slice(0, state.floorId + 1), live = liveBranchPath.slice(0, path.length);
    const delta = activeDeltas.get(state.floorId);
    if (!isFloorDeltaValid(delta) || state.sourcePath && !matchesExpectedBranch(path, state.sourcePath)) return false;
    const graph = this.actions.graphForPath(chatId, path);
    if (graph.entities.get(state.entityId)?.kind !== 'character' || graph.floorDeltaStatus.get(state.floorId) !== 'ok') return false;
    const current = () => !this.session.disposed && !signal.aborted && host.chatId === chatId && this.session.isLiveBranchCurrent(live);
    const written = await this.session.storage.saveDelta(delta, signal, current, { reception: { appendOnly: true,
      apply: (row, ledger) => applySimulationReceptions(row, this.projectWorld(graph, ledger), ledger.overrides, path, [{ group, id, state }]),
    } });
    if (written && current()) {
      this.session.simRevision++;
      this.session.graphRevision++;
      this.session.historicalGraphCache.clear();
      this.actions.cancelAllRecalls();
      await this.actions.refresh();
    }
    return written;
  }

  private skipAutomaticSimulation({ floorId, chatId }: FloorDelta, skipSimulation = false,
    graph: SimulationBranch | null = this.session.state.projectedGraph, ledger = this.session.simulationLedger,
    persistedDeltas: readonly FloorDelta[] = this.session.deltas): boolean {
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
              && delta.ticks.some(tick => tick.status === 'ok' && matches(tick.sourcePath ?? delta.sourcePath ?? [delta]));
          }
          return delta.ticks.some(tick => {
            if (tick.status !== 'ok') return false;
            const path = tick.sourcePath ?? delta.sourcePath ?? [delta];
            return matches(path.filter(source => source.floorId < localFloorCount));
          });
        })) {
          reason = '本楼或后续楼层已有有效推演';
        }
      }
    }
    if (reason) this.session.logger.log('debug', 'simulation', '跳过自动推演', { floorId, reason });
    return !!reason;
  }
  scheduleAutomaticSimulation(delta: FloorDelta, skipSimulation = false): void {
    const { settings } = this.session.state;
    if (this.skipAutomaticSimulation(delta, skipSimulation)) return;
    if (this.session.disposed || !settings.enabled || !settings.simulation.autoEnabled || !isSimulationEnabledForChat(settings.simulation, delta.chatId)
      || this.session.simulationOrigin === 'manual' || this.session.host.chatId !== delta.chatId) return;
    const view = this.actions.simulationView(delta.floorId);
    if (!view) return;
    const { graph, simulation } = view;
    const evaluation = evaluateWorldTension({ delta, graph, simulation, settings: settings.simulation });
    this.session.setState({ lastTensionPreview: { floorId: delta.floorId, mode: evaluation.mode, tension: evaluation.nextTension, reasons: evaluation.reasons, evaluatedAt: Date.now() } });
    if (evaluation.mode === 'idle') return;
    void this.startSimulationTask({ floorId: delta.floorId, mode: evaluation.mode }, delta).catch(() => {});
  }
  runSimulationStep(options: { mode?: 'ripple' | 'epoch'; timeAdvance?: FloorTimeMark; floorId?: number; expectedBranch?: ReadonlyArray<SimulationSource> } = {}): Promise<void> {
    if (options.expectedBranch && !matchesExpectedBranch(this.actions.branchPath(), options.expectedBranch)) {
      void this.actions.refresh().catch(error => this.actions.reportError(error));
      return Promise.reject(new Error('当前对话分支已切换，请刷新后重试'));
    }
    return this.startSimulationTask({ ...options, mode: options.mode ?? (options.timeAdvance ? 'epoch' : 'ripple') });
  }
  private async startSimulationTask(options: { mode: 'pulse' | 'ripple' | 'epoch'; timeAdvance?: FloorTimeMark; floorId?: number }, automaticDelta?: FloorDelta): Promise<void> {
    if (automaticDelta && this.session.simulationOrigin === 'manual') return;
    const settings = this.session.state.settings;
    const chatId = this.session.host.chatId, floorId = options.floorId ?? this.session.host.chat.length - 1;
    const message = this.session.host.chat[floorId], swipeId = message?.swipe_id ?? 0;
    if (this.session.disposed || !settings.enabled || !isSimulationEnabledForChat(settings.simulation, chatId)) throw new Error('当前聊天未启用推演');
    if (!Object.values(settings.simulation.modules).some(Boolean)) throw new Error('请先在推演策略中启用至少一个推演模块');
    if (options.timeAdvance && !settings.simulation.modules.timeProgression) throw new Error('请先在推演策略中启用「时间推进」模块');
    if (!chatId || !message || !Number.isInteger(floorId) || floorId < 0) throw new Error('没有可推演的剧情楼层');
    this.cancelSimulationJob();
    const revision = this.session.simulationRevision, abort = new AbortController(), identity = this.session.captureChatIdentity();
    const source = this.session.captureChatMessages();
    this.session.simulationAbort = abort;
    this.session.simulationOrigin = automaticDelta ? 'auto' : 'manual';
    this.session.setState({ simulationJob: { chatId, floorId, swipeId, mode: options.mode, stage: 'queued', startedAt: Date.now() } });
    const current = () => !abort.signal.aborted && !this.session.disposed && revision === this.session.simulationRevision
      && this.session.isChatIdentityCurrent(identity) && this.session.host.chatId === chatId && this.session.host.chat[floorId] === message
      && (message.swipe_id ?? 0) === swipeId && !this.hasSimulationSourceChanged(source);
    const stage = (stage: NonNullable<MemoGraphRuntimeState['simulationJob']>['stage']) => {
      if (current() && this.session.state.simulationJob) this.session.setState({ simulationJob: { ...this.session.state.simulationJob, stage } });
    };
    try {
      await this.session.ready;
      // A newly accepted override during refresh also belongs to the input barrier.
      let writes;
      do {
        writes = this.session.simulationWrites;
        await writes;
        if (!current()) return;
        await this.actions.refresh();
      } while (writes !== this.session.simulationWrites && current());
      if (!current()) return;
      if (automaticDelta && this.skipAutomaticSimulation(automaticDelta)) return;
      const automaticDeltaKey = automaticDelta ? floorDeltaContentKey(automaticDelta) : undefined;
      const startActiveFloorKeys = automaticDelta ? new Map<number, string>() : undefined;
      if (automaticDelta && automaticDeltaKey && startActiveFloorKeys) {
        const { activeDeltas } = this.actions.branchSnapshot();
        const persistedSource = activeDeltas.get(floorId);
        if (!persistedSource || persistedSource.key !== automaticDelta.key || !isFloorDeltaValid(persistedSource)
          || floorDeltaContentKey(persistedSource) !== automaticDeltaKey) return;
        for (const [id, item] of activeDeltas) {
          if (id <= floorId && isFloorDeltaValid(item)) startActiveFloorKeys.set(id, floorDeltaContentKey(item));
        }
      }
      const view = this.actions.simulationView(floorId);
      if (!view || view.graph.chatId !== chatId || view.simulation.chatId !== chatId) return;
      const { graph, simulation } = view;
      const startGraphRevision = this.session.graphRevision, startGraphContentVersion = this.session.graphContentVersion, startSimRevision = this.session.simRevision;
      const contentStale = () => startGraphRevision !== this.session.graphRevision || startGraphContentVersion !== this.session.graphContentVersion || startSimRevision !== this.session.simRevision;
      stage('evaluating');
      const delta = automaticDelta ?? this.session.deltas.find(delta => delta.floorId === floorId && delta.swipeId === swipeId && isFloorDeltaValid(delta));
      const evaluation = delta ? evaluateWorldTension({ delta, graph, simulation, settings: settings.simulation }) : null;
      const mode = automaticDelta ? (evaluation?.mode ?? 'idle') : options.mode;
      if (evaluation) this.session.setState({ lastTensionPreview: { floorId, mode, tension: evaluation.nextTension, reasons: evaluation.reasons, evaluatedAt: Date.now() } });
      if (mode === 'idle') return;
      if (current() && this.session.state.simulationJob && this.session.state.simulationJob.mode !== mode) {
        this.session.setState({ simulationJob: { ...this.session.state.simulationJob, mode } });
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
        tick = await this.session.simulationRunner.run({ chatId, floorId, swipeId, mode, graph, simulation,
          settings: settings.simulation, shockEntityIds: evaluation?.shockEntityIds ?? [], triggeredSeedIds: evaluation?.triggeredSeedIds ?? [],
          ...(evaluation ? { tensionReasons: evaluation.reasons } : {}),
          ...(delta ? { delta } : {}), ...(options.timeAdvance ? { timeAdvance: options.timeAdvance } : {}) }, preset, abort.signal);
      }
      if (tick.status === 'skipped') return;
      await this.session.simulationWrites;
      if (!current() || contentStale()) return;
      stage('saving');
      if (!current() || contentStale()) return;
      // Persist only the runner's tick: timeAdvance is already part of that tick.
      const saved = await this.session.storage.putSimulationDelta(
        { key: `${chatId}::${floorId}::${swipeId}`, chatId, floorId, swipeId, sourcePath: tick.sourcePath, ticks: [tick] },
        abort.signal,
        () => current() && !contentStale(),
        automaticDelta ? {
          checkLatest: async ({ loadDeltas, loadSimulation }) => {
            const [deltas, ledger] = await Promise.all([loadDeltas(), loadSimulation()]);
            if (!current() || contentStale()) return false;
            const { branchPath, branchProseHashes, activeDeltas } = this.actions.branchSnapshot({ deltas });
            const persistedSource = activeDeltas.get(floorId);
            if (!persistedSource || persistedSource.key !== automaticDelta.key || !isFloorDeltaValid(persistedSource)
              || floorDeltaContentKey(persistedSource) !== automaticDeltaKey) {
              this.session.logger.log('debug', 'simulation', '跳过自动推演', { floorId, reason: '来源楼层记忆已变更或回滚' });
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
              this.session.logger.log('debug', 'simulation', '跳过自动推演', { floorId, reason: '前序楼层记忆已变更或回滚' });
              return false;
            }
            const floorDeltaStatus = new Map([...activeDeltas].map(([id, item]) => [id, effectiveFloorDeltaStatus(item)]));
            return !this.skipAutomaticSimulation(automaticDelta, false, {
              chatId, activeFloorSwipes: branchPath, floorProseHashes: branchProseHashes, floorDeltaStatus,
            }, ledger, deltas);
          },
        } : undefined,
      );
      if (saved) this.session.simRevision++;
      // A rejected automatic tick can mean another window advanced this branch. Publish its clock too.
      else if (!automaticDelta || contentStale()) return;
      if (!current()) return;
      this.session.clearSimulationPrompt();
      await this.actions.refresh();
    } catch (error) {
      if (!current()) return;
      this.session.clearSimulationPrompt();
      this.session.logger.log('warn', 'simulation', '后台推演未完成', error);
      this.session.toast('warning', '本次推演未完成，稍后可重试');
      throw error;
    } finally {
      if (this.session.simulationAbort === abort) { this.session.simulationAbort = undefined; this.session.simulationOrigin = undefined; this.session.setState({ simulationJob: null }); }
    }
  }
  async toggleSimulationForCurrentChat(enabled: boolean): Promise<void> {
    const chatId = this.session.host.chatId;
    if (!chatId) throw new Error('尚未选择聊天');
    this.cancelSimulationJob();
    await this.actions.updateSettings(settings => ({ ...settings, simulation: { ...settings.simulation,
      disabledChatIds: enabled ? settings.simulation.disabledChatIds.filter(id => id !== chatId) : [...new Set([...settings.simulation.disabledChatIds, chatId])] } }));
  }
  encodeWorld(turn: PreparedTurn, injectTokenBudget: number) {
    const { settings } = this.session.state;
    const { chatId, projectedSimulation: simulation, authorityForCheck: graph, turnContext } = turn;
    if (!simulation || simulation.chatId !== chatId) return null;
    const snapshot = encodeSimulationInjection({ chatId, simulation, settings: { ...settings.simulation, injectTokenBudget }, graph,
      perspective: turnContext.perspective, asOfFloor: turnContext.asOfFloor, epistemicHiddenIds: turnContext.epistemicHiddenIds,
      secretTextGuard: turnContext.perspectiveView.containsSecretText,
      activeEntityIds: turnContext.onstageEntityIds, bodyClockLabel: graph.timeline?.currentClock });
    snapshot.floorId = turnContext.effectiveMaxFloor;
    return snapshot;
  }
  async simulationInjectionSnapshot(turn: PreparedTurn, stale: () => boolean): Promise<SimulationInjectionSnapshot | null> {
    const { settings } = this.session.state;
    if (!settings.enabled || turn.projectedSimulation?.chatId !== turn.chatId || !isSimulationEnabledForChat(settings.simulation, turn.chatId)) return null;
    return this.session.fitInjectionBudget('chronoweave_world', settings.simulation.injectTokenBudget, stale, budget => this.encodeWorld(turn, budget)!);
  }
  async runSimulationInjectionPreview(): Promise<SimulationInjectionSnapshot | null> {
    const previewRevision = ++this.session.simulationPreviewRevision;
    const revision = this.session.simulationRevision, identity = this.session.captureChatIdentity(), source = this.session.captureChatMessages();
    const stale = () => previewRevision !== this.session.simulationPreviewRevision || revision !== this.session.simulationRevision || this.session.disposed || this.session.strictDraftUnavailable()
      || !this.session.isChatIdentityCurrent(identity) || this.hasSimulationSourceChanged(source);
    await this.session.ready;
    if (this.session.deletionWrites) await this.session.latestRefresh;
    let writes;
    do {
      writes = this.session.simulationWrites;
      await writes;
      if (stale()) return null;
    } while (writes !== this.session.simulationWrites && !stale());
    if (stale()) return null;
    const settledWrites = this.session.simulationWrites;
    const simRevision = this.session.simRevision, projectionVersion = this.session.projectionVersion;
    const { projectedGraph, draftedSpeakerName } = this.session.state;
    if (!projectedGraph || projectedGraph.chatId !== this.session.host.chatId) return null;
    const cancelled = () => stale() || settledWrites !== this.session.simulationWrites || simRevision !== this.session.simRevision
      || projectionVersion !== this.session.projectionVersion || draftedSpeakerName !== this.session.state.draftedSpeakerName;
    const turn = this.actions.prepareTurn(this.actions.graphForPath(projectedGraph.chatId), this.session.truncationPlan());
    if (turn.failClosedReason) return null;
    const snapshot = await this.simulationInjectionSnapshot(turn, cancelled);
    if (!cancelled()) this.session.setState({ lastSimulationInjection: snapshot });
    return cancelled() ? null : snapshot;
  }
  cancelChapterCompaction(): void {
    this.session.chapterRevision++;
    this.session.autoChapterPending = undefined;
    this.session.chapterAbort?.abort();
    this.session.chapterAbort = undefined;
    if (this.session.state.compactingChapter) this.session.setState({ compactingChapter: false });
  }
  async generateChapterSummary(floorStart: number, floorEnd: number, options: ChapterOptions = {}): Promise<ChapterSummaryNode | null> {
    const identity = this.session.captureChatIdentity(), revision = this.session.chapterRevision;
    await this.session.ready;
    if (this.session.disposed || revision !== this.session.chapterRevision || !this.session.isChatIdentityCurrent(identity)) return null;
    await this.actions.refresh();
    if (this.session.disposed || revision !== this.session.chapterRevision || !this.session.isChatIdentityCurrent(identity)) return null;
    const chatId = this.session.host.chatId;
    if (!chatId || this.session.state.chatId !== chatId) throw new Error('尚未选择聊天');
    if (!Number.isInteger(floorStart) || !Number.isInteger(floorEnd) || floorStart < 0 || floorStart > floorEnd || floorEnd >= this.session.host.chat.length) throw new Error('章节楼层范围无效');
    const settings = this.session.state.settings;
    const paths = this.session.state.projectedGraph!.activeFloorSwipes;
    const deltas = this.session.deltas;
    const graph = projectChapterGraph(chatId, paths, deltas, floorEnd, this.session.overrides,
      getProjectionSource(this.session.state.projectedGraph!)?.options);
    const scope = options.perspectiveScope ?? 'omniscient';
    const audience = chapterAudience(graph, floorStart, floorEnd, options);
    const targetId = chapterSummaryId(floorStart, floorEnd, scope, audience);
    const mismatch = '章节重生成参数与目标章节标识不一致';
    const checkExpectedTarget = () => {
      if (options.expectedChapterId === undefined) return;
      if (options.expectedChapterId !== targetId) throw new Error(mismatch);
      const target = this.session.state.chapters.find(c => c.id === options.expectedChapterId);
      if (!target) return;
      const targetScope = target.perspectiveScope ?? 'omniscient';
      const targetAudience = [...new Set(target.audienceEntityIds ?? [])].sort();
      const requestedAudience = [...new Set(audience)].sort();
      if (target.floorStart !== floorStart || target.floorEnd !== floorEnd
        || targetScope !== scope || canonicalJson(targetAudience) !== canonicalJson(requestedAudience)) {
        throw new Error(mismatch);
      }
    };
    checkExpectedTarget();
    options = { ...options, perspectiveScope: scope, audienceEntityIds: audience };
    const existing = this.session.state.chapters.find(chapter => chapter.id === targetId && chapter.status === 'ok'
      && canonicalJson(audience) === canonicalJson(chapter.audienceEntityIds ?? []));
    if (existing && !options.force) return existing;
    const preset = settings.llmPresets.find(item => item.id === settings.activeExtractPresetId);
    if (!preset) throw new Error('请先配置抽取预设');
    if (this.session.chapterAbort) return null;
    const abort = new AbortController(); this.session.chapterAbort = abort;
    this.session.setState({ compactingChapter: true });
    const embedding = settings.embeddingPresets.find(item => item.id === settings.activeEmbeddingPresetId);
    try {
      const chapter = await new ChapterCompactor(this.session.llm, this.session.embeddings, this.session.logger).compact(chatId, floorStart, floorEnd, paths, deltas, graph, preset, embedding, abort.signal, options);
      if (abort.signal.aborted || this.session.disposed || chatId !== this.session.host.chatId || this.session.chapterAbort !== abort) return null;
      await this.actions.refresh();
      if (abort.signal.aborted || this.session.disposed || chatId !== this.session.host.chatId || this.session.chapterAbort !== abort) return null;
      const currentPaths = this.session.state.projectedGraph!.activeFloorSwipes;
      const currentGraph = this.session.state.projectedGraph!;
      const [checked] = refreshChapterStatuses([chapter], currentPaths, this.session.deltas, this.session.overrides,
        getProjectionSource(currentGraph)?.options, currentGraph);
      if (checked.status !== 'ok') return null;
      if (chapter.id !== targetId) throw new Error(mismatch);
      checkExpectedTarget();
      await this.session.storage.saveChapter(chapter, abort.signal);
      this.actions.cancelAllRecalls();
      this.session.host.setMemoryPrompt('', this.session.state.settings);
      if (abort.signal.aborted || chatId !== this.session.host.chatId || this.session.disposed) return null;
      await this.actions.refresh();
      return chapter;
    } catch (error) {
      if (abort.signal.aborted) return null;
      throw error;
    } finally {
      if (this.session.chapterAbort === abort) {
        this.session.chapterAbort = undefined;
        this.session.setState({ compactingChapter: false });
        if (!this.session.autoChapterPending && this.session.pendingAutoChapterCheck && chatId === this.session.host.chatId && !this.session.disposed && this.session.state.settings.compaction.autoChapterEnabled) {
          this.session.pendingAutoChapterCheck = false;
          this.maybeAutoGenerateChapter();
        }
      }
    }
  }
  async deleteChapterSummary(chapterId: string): Promise<void> {
    const requestedChatId = this.session.host.chatId ?? this.session.loadedChatId;
    if (requestedChatId && this.session.host.chatId === requestedChatId && !this.session.disposed) {
      this.cancelChapterCompaction();
      this.actions.cancelAllRecalls();
      this.session.host.setMemoryPrompt('', this.session.state.settings);
    }
    await this.session.ready;
    const chatId = requestedChatId ?? this.session.host.chatId;
    if (!chatId) throw new Error('尚未选择聊天');
    const isCurrentChat = () => this.session.host.chatId === chatId && !this.session.disposed;
    if (isCurrentChat()) {
      this.cancelChapterCompaction();
      this.actions.cancelAllRecalls();
      this.session.host.setMemoryPrompt('', this.session.state.settings);
    }
    await this.session.storage.deleteChapter(chatId, chapterId);
    if (isCurrentChat()) {
      this.actions.cancelAllRecalls();
      this.session.host.setMemoryPrompt('', this.session.state.settings);
      await this.actions.refresh();
    }
  }
  async pruneOldSpanVectors(keepRecentFloors = this.session.state.settings.compaction.spanVectorKeepRecentFloors): Promise<{ deletedCount: number }> {
    await this.session.ready;
    if (!Number.isInteger(keepRecentFloors) || keepRecentFloors < 0) throw new Error('切片向量保留楼层必须为非负整数');
    const chatId = this.session.host.chatId;
    if (!chatId) throw new Error('尚未选择聊天');
    if (keepRecentFloors === 0) return { deletedCount: 0 };
    const deletedCount = await this.session.storage.deleteSpanEmbeddingsBefore(chatId, Math.max(0, this.session.host.chat.length - keepRecentFloors));
    return { deletedCount };
  }
  scheduleL2Consolidation(chatId: string): void {
    const { session } = this;
    const revision = session.projectionVersion;
    const { projectedGraph: graph, projectedCovenants } = session.state;
    if (session.disposed || graph?.chatId !== chatId || session.host.chatId !== chatId
      || session.l2Summary?.snapshotRevision === revision && session.l2Summary.chatId === chatId) return;
    session.cancelL2?.();
    session.l2Summary = undefined;
    let cancelled = false;
    let unschedule: (() => void) | undefined;
    const cleanup = () => { if (session.cancelL2 === cancel) session.cancelL2 = undefined; };
    const cancel = () => {
      cancelled = true;
      try { unschedule?.(); } finally { cleanup(); }
    };
    session.cancelL2 = cancel;
    const current = () => !cancelled && !session.disposed && revision === session.projectionVersion
      && session.host.chatId === chatId && session.state.chatId === chatId;
    // 微任务只安排闲时工作，每次最多处理一名角色，生成期间让出主线程。
    queueMicrotask(() => {
      if (!current()) return cleanup();
      const actors: L2ActorConsolidation[] = [];
      let cast: ReturnType<ProjectedGraph['entities']['values']> | undefined;
      const schedule = () => {
        if (typeof requestIdleCallback === 'function') {
          const handle = requestIdleCallback(step);
          unschedule = () => cancelIdleCallback(handle);
        } else {
          const { port1, port2 } = new MessageChannel();
          const close = () => { port1.close(); port2.close(); };
          port1.onmessage = () => { close(); step(); };
          unschedule = close;
          port2.postMessage(null);
        }
      };
      function step() {
        let scheduled = false;
        try {
          if (!current()) return;
          if (session.activeGeneration) {
            const handle = setTimeout(step, 200);
            unschedule = () => clearTimeout(handle);
            scheduled = true;
            return;
          }
          cast ??= graph!.entities.values();
          for (const entity of cast) {
            if (entity.kind !== 'character') continue;
            actors.push(...consolidateL2ForAudience(graph!, projectedCovenants, [entity.id], { targetActorId: entity.id }));
            if (current()) { schedule(); scheduled = true; }
            return;
          }
          if (current()) session.l2Summary = { chatId, snapshotRevision: revision, actors, updatedAt: graph!.activeFloorSwipes.at(-1)?.floorId ?? 0 };
        } catch (error) {
          session.logger.log('warn', 'runtime', '角色记忆巩固失败', error);
        } finally {
          if (!scheduled) cleanup();
        }
      }
      try { schedule(); } catch (error) {
        cleanup();
        session.logger.log('warn', 'runtime', '角色记忆巩固失败', error);
      }
    });
  }
  scheduleCompactionMaintenance(chatId: string): void {
    this.scheduleL2Consolidation(chatId);
    if (this.session.disposed || chatId !== this.session.host.chatId || chatId !== this.session.state.chatId) return;
    const { compaction } = this.session.state.settings;
    if (compaction.spanVectorKeepRecentFloors > 0) {
      void this.session.storage.deleteSpanEmbeddingsBefore(chatId, Math.max(0, this.session.host.chat.length - compaction.spanVectorKeepRecentFloors))
        .catch(error => this.session.logger.log('warn', 'storage', '旧切片向量清理失败', error));
    }
    this.maybeAutoGenerateChapter();
  }
  private maybeAutoGenerateChapter(): void {
    const chatId = this.session.host.chatId;
    const { compaction, truncation } = this.session.state.settings;
    if (this.session.disposed || !chatId || chatId !== this.session.state.chatId || !compaction.autoChapterEnabled) return;
    if (this.session.autoChapterPending || this.session.state.compactingChapter) { this.session.pendingAutoChapterCheck = true; return; }
    this.session.pendingAutoChapterCheck = false;
    const preserveOpening = this.session.state.truncationPlan?.alwaysKeptFloor0
      ?? (truncation.alwaysKeepFloor0 && !truncation.archiveFloor0AfterInit);
    const minStart = preserveOpening || !truncation.includeFloor0InGraph ? 1 : 0;
    const scope = isRestrictedCovenantChat(this.session.state.settings.covenant, chatId) ? 'shared' : 'omniscient';
    const coveredByChapter = new Set<number>();
    for (const chapter of this.session.state.chapters) {
      if (chapter.status !== 'ok' || (chapter.perspectiveScope ?? 'omniscient') !== scope) continue;
      for (let floor = chapter.floorStart; floor <= chapter.floorEnd; floor++) coveredByChapter.add(floor);
    }
    const { chronicle, projectedGraph: graph, settings } = this.session.state;
    if (!graph) return;
    const interval = compaction.autoChapterInterval;
    let boundary: ReturnType<typeof detectNaturalChapterBoundary> = null;
    let audienceEntityIds: string[] | undefined;
    for (const { segmentStart, extracted, coveredFloors } of readyChapterSegments(chronicle, minStart, settings.trigger.extractUserFloors, coveredByChapter)) {
      if (coveredFloors.size < Math.min(5, interval)) continue;
      let start = Math.max(segmentStart, extracted[0] - interval + 1);
      while (start <= extracted.at(-1)!) {
        let narrative = graph;
        let stateHistory: NonNullable<ProjectedGraph['world']>['stateSlotHistory'] | undefined;
        if (scope === 'shared') {
          const end = Math.min(extracted.at(-1)!, start + interval - 1);
          audienceEntityIds = chapterAudience(graph, start, end, { perspectiveScope: scope }, true);
          if (!audienceEntityIds.length) break;
          const view = filterByPerspective(graph, { mode: 'character', entityIds: audienceEntityIds },
            { events: [...graph.events.values()], edges: [...graph.edges.values()], entities: [...graph.entities.values()] });
          const claims = view.actorView?.claims;
          stateHistory = new Map([...graph.world?.stateSlotHistory ?? []].map(([id, slots]) =>
            [id, slots.filter(slot => claims?.has(slot.claim))]));
          const timeline = view.timeline && { ...view.timeline,
            floorClocks: new Map([...view.timeline.floorClocks].filter(([id]) => !view.secretFloors.has(id))) };
          narrative = { ...graph, world: undefined, timeline,
            events: new Map(view.events!.map(e => [e.id, e])), entities: new Map(view.entities!.map(e => [e.id, e])),
            edges: new Map(view.edges!.filter(e => claims?.has(graph.world?.assertionHistory.get(e.id)?.claim ?? ''))
              .map(e => [e.id, e])) };
        }
        boundary = detectNaturalChapterBoundary(narrative, extracted, start, { maxFloors: interval, coveredFloors, stateHistory });
        if (!boundary) break;
        const end = boundary.floorEnd;
        if ([...narrative.events.values()].some(e => e.floorId >= start && e.floorId <= end)) break;
        start = end + 1;
        boundary = null;
      }
      if (boundary) break;
    }
    if (!boundary) return;
    const { floorStart, floorEnd, reason } = boundary;
    const pending = {}; this.session.autoChapterPending = pending;
    void this.generateChapterSummary(floorStart, floorEnd, { perspectiveScope: scope, audienceEntityIds, boundaryReason: reason }).then(chapter => {
      if (chapter && this.session.autoChapterPending === pending) this.session.pendingAutoChapterCheck = true;
    }).catch(error => {
      this.session.logger.log('warn', 'runtime', '自动章节摘要生成失败', error);
      if (chatId === this.session.host.chatId && !this.session.disposed) this.session.toast('warning', `自动章节摘要生成失败：${redactText(String(error))}`);
    }).finally(() => {
      if (this.session.autoChapterPending !== pending) return;
      this.session.autoChapterPending = undefined;
      if (this.session.pendingAutoChapterCheck && chatId === this.session.host.chatId && !this.session.disposed && this.session.state.settings.compaction.autoChapterEnabled) {
        this.session.pendingAutoChapterCheck = false;
        this.maybeAutoGenerateChapter();
      }
    });
  }
}

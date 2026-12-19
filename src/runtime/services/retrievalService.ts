import { activeEmbeddingFingerprint, compatibleEmbedding } from '../../core/llmClient';
import { retrievalPresets } from './settingsService';
import type { RecallDecisionResult, RecallSnapshot, TruncationPlan } from '../../types/recall';
import { getProjectionSource } from '../../core/ledger';
import { canUseActorChapterVector } from '../../core/epistemic';
import { sliceProjectedGraphAsOfFloor } from '../../core/temporal';
import { buildLocalRecallContext, planRecallQueries } from '../../core/queryPlanner';
import { prepareRecallCandidates, recall, selectRerankCandidates, type PreparedRecallCandidates } from '../../core/recall';
import { decideRecallSelection, selectDecisionCandidates } from '../../core/recallDecider';
import { estimateTokens, wrapWireForGuards } from '../../core/wireEncoder';
import { redactText } from '../../core/devLogger';
import { type RuntimeSession, type RecallLane, type RecallLaneState, type RuntimeActions } from './runtimeSession';
import { visibleRecallGraph, type PreparedTurn } from './turnAssembler';

export class RetrievalService {
  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'cancelRecallLane' | 'clearLoadedChat' | 'computeRecall' | 'prepareTurn' | 'recallChapters' | 'refresh'>,
  ) {}

  async checkPublishedRecall(abort: AbortController, cancelled: () => boolean, graphRevision: number, contentVersion: number, rollbackSavedRecall?: () => Promise<void>): Promise<{ isCancelled: boolean; isContentStale: boolean }> {
    while (!cancelled() && this.session.latestRefresh && this.session.refreshRevision !== this.session.publishedRefreshRevision) {
      const pendingRefresh = this.session.latestRefresh;
      let onAbort!: () => void;
      const aborted = new Promise<void>(resolve => {
        onAbort = resolve;
        abort.signal.addEventListener('abort', onAbort, { once: true });
      });
      try { await Promise.race([pendingRefresh.catch(() => {}), aborted]); }
      finally { abort.signal.removeEventListener('abort', onAbort); }
      if (this.session.latestRefresh === pendingRefresh) break;
    }
    const isCancelled = cancelled();
    const isContentStale = this.session.graphRevision !== graphRevision || this.session.graphContentVersion !== contentVersion
      || this.session.refreshRevision !== this.session.publishedRefreshRevision;
    if (isCancelled || isContentStale) await rollbackSavedRecall?.();
    return { isCancelled, isContentStale };
  }
  private draftChangedSinceEntry() {
    const { draftedSpeakerName } = this.session.state, { unresolvedGroupDraft } = this.session;
    return () => this.session.state.draftedSpeakerName !== draftedSpeakerName || this.session.unresolvedGroupDraft !== unresolvedGroupDraft;
  }

  async runRecallPreview(queryOverride?: string): Promise<RecallSnapshot | null> {
    const draftChanged = this.draftChangedSinceEntry();
    const identity = this.session.captureChatIdentity();
    await this.session.ready;
    if (draftChanged() || !this.session.isChatIdentityCurrent(identity) || this.session.strictDraftUnavailable()) return null;
    const chatId = this.session.host.chatId;
    if (chatId && this.session.loadedChatId !== null && this.session.loadedChatId !== chatId) this.actions.clearLoadedChat();
    this.actions.cancelRecallLane('preview');
    const lane = this.session.recallLanes.preview, revision = lane.revision;
    const generation = this.session.activeGeneration;
    const abort = new AbortController(), chat = this.session.captureChatMessages();
    lane.abort = abort; lane.chat = chat;
    const stale = () => draftChanged() || abort.signal.aborted || revision !== lane.revision || this.session.disposed
      || chatId !== this.session.host.chatId || this.session.hasChatMessagesChanged(chat);
    let onAbort!: () => void;
    const cancelled = new Promise<null>(resolve => {
      onAbort = () => resolve(null);
      abort.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      if (queryOverride === undefined && generation?.chatId === chatId) {
        const snapshot = await Promise.race([generation.promise, cancelled]);
        if (stale()) return null;
        return snapshot;
      }
      try { await Promise.race([generation?.chatId === chatId ? generation.refreshPromise : this.actions.refresh(), cancelled]); }
      catch (error) {
        if (stale()) return null;
        throw error;
      }
      if (stale() || !chatId || this.session.loadedChatId !== chatId) return null;
      const plan = this.session.state.truncationPlan;
      if (!plan || this.session.state.projectedGraph?.chatId !== chatId) return null;
      const graphRevision = this.session.graphRevision, contentVersion = this.session.graphContentVersion;
      let rollbackSavedRecall: (() => Promise<void>) | undefined;
      // The workbench can inspect hidden assistant history, but paired player quotes remain private.
      const hiddenFloorIds = plan.hiddenFloorIds.filter(id => this.session.host.chat[id]?.is_user);
      const turn = this.actions.prepareTurn(this.session.state.projectedGraph, { ...plan, hiddenFloorIds }, queryOverride);
      if (turn.failClosedReason) return null;
      const snapshot = await this.actions.computeRecall('preview', turn, plan, revision, abort, chat, rollback => { rollbackSavedRecall = rollback; });
      if (snapshot) {
        const { isCancelled } = await this.checkPublishedRecall(abort, stale, graphRevision, contentVersion, rollbackSavedRecall);
        if (isCancelled) return null;
      }
      return snapshot;
    } finally {
      abort.signal.removeEventListener('abort', onAbort);
      if (lane.abort === abort) { lane.abort = undefined; lane.chat = undefined; }
    }
  }
  reusableRollRecall(chatId: string, rollContextKey: string, plan: TruncationPlan): RecallSnapshot | undefined {
    const candidate = this.session.lastGenerationRecall;
    if (candidate?.chatId !== chatId || !candidate.rollContextKey || candidate.rollContextKey !== rollContextKey) return;
    const chapters = new Set(this.actions.recallChapters(plan).map(chapter => chapter.id));
    if (candidate.activatedChapterIds?.some(id => !chapters.has(id))
      || candidate.seedScores.some(score => score.nodeType === 'chapter' && !chapters.has(score.nodeId))) return;
    return candidate;
  }
  async fitsRollBudget(wireText: string, totalBudget: number): Promise<boolean> {
    try {
      const hostTokens = await this.session.host.countTokens(wireText, { throwOnError: true });
      return Math.max(estimateTokens(wireText), hostTokens ?? 0) <= totalBudget;
    } catch (error) {
      this.session.logger.log('warn', 'recall', 'Roll 复核 Token 失败，重新召回', error);
      return false;
    }
  }
  async computeRecall(lane: RecallLane, turn: PreparedTurn, plan: TruncationPlan, revision: number, abort: AbortController, initialChat: NonNullable<RecallLaneState['chat']>, onSaved?: (rollback: () => Promise<void>) => void): Promise<RecallSnapshot | null> {
    const draftChanged = this.draftChangedSinceEntry();
    const state = this.session.recallLanes[lane];
    if (revision !== state.revision) return null;
    const startGraphRevision = this.session.graphRevision;
    const startGraphContentVersion = this.session.graphContentVersion;
    const contentStale = () => this.session.graphContentVersion !== startGraphContentVersion;
    const chatChanged = () => this.session.hasChatMessagesChanged(initialChat);
    const { settings } = this.session.state;
    const { chatId, graph, authorityGraph, authorityForCheck, turnContext, initialIntent, queryText, recentTexts } = turn;
    const { asOfFloor: upperFloor, perspective } = turnContext, fromFloor = initialIntent.timeConstraint?.fromFloor;
    const nextOptions = {
      intent: initialIntent, authorityGraph, perspective, policyRevision: turnContext.policy.policyRevision,
      perspectiveScope: turnContext.policy.recallScope, ...turn.maskedSentExclusions,
      cacheKeyGraph: graph, snapshotRevision: turn.branchSignature,
      // A range already carries its upper bound. An explicit override would erase its lower bound.
      ...(fromFloor === undefined ? { asOfFloor: upperFloor } : {}),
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
    const chapters = this.actions.recallChapters(plan);
    const embeddingFingerprint = activeEmbeddingFingerprint(settings);
    const nodeEmbeddings = new Map<string, Float32Array>();
    let queryEmbeddings: number[][] | undefined, rerankScores: Map<string, number> | undefined, rerankThreshold: number | undefined;
    const stale = () => draftChanged() || abort.signal.aborted || revision !== state.revision || this.session.graphRevision !== startGraphRevision
      || (lane === 'generation' && contentStale()) || chatId !== this.session.host.chatId || chatChanged() || this.session.disposed;
    const awaitPendingRefreshIfNeeded = async (includePreview = false): Promise<boolean> => {
      if (stale()) return false;
      while ((lane === 'generation' || includePreview) && this.session.latestRefresh && this.session.refreshRevision !== this.session.publishedRefreshRevision) {
        const pendingRefresh = this.session.latestRefresh;
        let onAbort!: () => void;
        const cancelled = new Promise<void>(resolve => {
          onAbort = () => resolve();
          abort.signal.addEventListener('abort', onAbort, { once: true });
        });
        try { await Promise.race([pendingRefresh.catch(() => {}), cancelled]); }
        finally { abort.signal.removeEventListener('abort', onAbort); }
        if (stale()) return false;
        if (this.session.latestRefresh === pendingRefresh) break;
      }
      return !stale() && (!(lane === 'generation' || includePreview) || !contentStale() && this.session.refreshRevision === this.session.publishedRefreshRevision);
    };
    if (stale()) return null;
    const hasAudience = perspective.mode !== 'character' || !!perspective.entityIds?.length;
    if (hasAudience && plan.truncatedFloorIds.length > 0) {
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
          plannerGraph = visibleRecallGraph(plannerGraph, authorityForCheck, perspective, upperFloor,
            turnContext.policy.recallScope, turn.maskedSentExclusions);
          if (fromFloor !== undefined) {
            const referenced = new Set([
              ...[...plannerGraph.events.values()].flatMap(event => [...event.actorIds, ...event.targetIds]),
              ...[...plannerGraph.edges.values()].flatMap(edge => [edge.fromId, edge.toId]),
              ...[...plannerGraph.spans.values()].flatMap(span => span.entityIds),
            ]);
            plannerGraph.entities = new Map([...plannerGraph.entities].filter(([id]) => referenced.has(id)));
          }
          const result = await planRecallQueries(this.session.llm, rewritePreset, { recentTexts: [...new Set([...recentTexts.filter(text => text !== queryText), queryText].filter(Boolean))].slice(-3), shortContinue: local.shortContinue, graph: plannerGraph }, abort.signal, this.session.logger);
          if (stale()) return null;
          queries = rewrittenQueries = result.queries; plannerEntityIds = result.entityIds; plannerLoopIds = result.loopIds;
        } catch (error) {
          if (stale()) return null;
          this.session.logger.log('warn', 'recall', 'Query Planner 不可用，降级为本地查询', error);
          this.session.toast('warning', `Query 重写不可用，已使用本地查询：${redactText(String(error))}`);
        }
      }
      if (!await awaitPendingRefreshIfNeeded()) return null;
      const vectorChapters = perspective.mode === 'character' ? chapters.filter(canUseActorChapterVector) : chapters;
      if (settings.activeEmbeddingPresetId) {
        try {
          const stored = await this.session.storage.getEmbeddingsForChat(chatId!);
          if (stale()) return null;
          for (const chapter of vectorChapters) {
            if (!compatibleEmbedding(chapter.embeddingMetadata, embeddingFingerprint)) continue;
            const record = stored.get(chapter.id);
            if (record?.extractedAt === chapter.createdAt && record.vector.length && compatibleEmbedding(record, embeddingFingerprint)) nodeEmbeddings.set(chapter.id, record.vector);
          }
          for (const [id, key] of graph.embeddingKeys ?? []) {
            const node = graph.entities.get(id) ?? graph.events.get(id) ?? graph.spans.get(id);
            if (!node || graph.invalidatedEmbeddingIds?.has(id) || !compatibleEmbedding(node.embeddingMetadata, embeddingFingerprint)) continue;
            const record = stored.get(key);
            if (record?.vector.length && compatibleEmbedding(record, embeddingFingerprint) && record.extractedAt === graph.embeddingVersions?.get(id)) nodeEmbeddings.set(id, record.vector);
          }
          if (this.session.state.projectedGraph === authorityGraph) this.session.residentVectors.set(authorityGraph, { embeddingFingerprint, vectors: nodeEmbeddings });
        } catch (error) {
          if (stale()) return null;
          this.session.logger.log('warn', 'recall', '向量存储读取失败，降级为 BM25/PPR', error);
          this.session.toast('warning', `向量存储读取失败，已使用关键词召回：${redactText(String(error))}`);
        }
      }
      const hasHistoricalEmbedding = nodeEmbeddings.size > 0 || [...graph.entities.values(), ...graph.events.values(), ...graph.spans.values(),
        ...vectorChapters].some(node => !!node.embedding?.length && compatibleEmbedding(node.embeddingMetadata, embeddingFingerprint));
      if (preset && hasHistoricalEmbedding && queries.length) {
        if (!await awaitPendingRefreshIfNeeded()) return null;
        try { queryEmbeddings = await this.session.embeddings.embed(preset, queries.slice(0, 4), abort.signal); }
        catch (error) {
          if (stale()) return null;
          this.session.logger.log('warn', 'recall', 'Embedding 不可用，降级为 BM25/PPR', error);
          this.session.toast('warning', `Embedding 不可用，已使用关键词召回：${redactText(String(error))}`);
        }
        if (stale()) return null;
      }
      const request = { memoryProfile: settings.memoryProfile, nextOptions, deliveredSpanIds: turn.deliveredSpanIds, chapters, queryText, recentTexts, latestAssistantText: turn.latestAssistantText, hasAwaitingCovenant: turn.hasAwaitingCovenant,
        queries, rewrittenQueries, usedQueryRewrite: rewrittenQueries.length > 0,
        queryEmbeddings, embeddingFingerprint, nodeEmbeddings, activeEntityAnchors: local.activeEntityAnchors, plannerEntityIds, plannerLoopIds, truncationPlan: plan, budget: settings.budget };
      prepared = prepareRecallCandidates(graph, request);
      if (plan.farTruncatedFloorIds.length > 0 && rerankPreset) {
        const documents = selectRerankCandidates(graph, request, prepared);
        if (documents.length) {
          if (!await awaitPendingRefreshIfNeeded()) return null;
          try {
            const scores = await this.session.rerank.rerank(rerankPreset, prepared.queries.join('\n'), documents.map(document => document.text), abort.signal);
            if (stale()) return null;
            // top_n omits lower-ranked rows; treat these as rejected candidates.
            rerankScores = new Map(documents.map(document => [document.id, 0]));
            for (const score of scores) rerankScores.set(documents[score.index].id, score.relevanceScore);
            rerankThreshold = rerankPreset.scoreThreshold;
          } catch (error) {
            if (stale()) return null;
            this.session.logger.log('warn', 'recall', 'Rerank 不可用，保留本地召回排序', error);
            this.session.toast('warning', `Rerank 不可用，已使用本地排序：${redactText(String(error))}`);
          }
        }
      }
      if (!silent && plan.farTruncatedFloorIds.length > 0 && decisionPreset) {
        const candidates = selectDecisionCandidates(graph, { ...request, rerankScores }, prepared, settings.retrieval.decisionMaxCandidates);
        if (candidates.events.length || candidates.chapters.length) {
          if (!await awaitPendingRefreshIfNeeded()) return null;
          try {
            decisionResult = await decideRecallSelection(this.session.llm, decisionPreset, { queryText, recentTexts, activeEntityNames: [...new Set([
              ...local.activeEntityAnchors.map(anchor => anchor.entityId), ...plannerEntityIds,
            ])].flatMap(id => {
              const entity = prepared!.entities.get(id) ?? localGraph.entities.get(id);
              return entity ? [entity.name] : [];
            }), candidates }, abort.signal, this.session.logger);
            if (stale()) return null;
          } catch (error) {
            if (stale()) return null;
            this.session.logger.log('warn', 'recall', 'Recall Decision 不可用，保留原有召回排序', error);
            this.session.toast('warning', `Recall Decision 不可用，已使用原有排序：${redactText(String(error))}`);
          }
        }
      }
    }
    if (stale()) return null;
    const budget = this.session.state.settings.budget;
    const totalBudget = Math.max(0, Math.floor(budget.totalTokens));
    let encodingBudget = totalBudget;
    const encode = () => {
      const result = recall(graph, { memoryProfile: settings.memoryProfile, nextOptions, deliveredSpanIds: turn.deliveredSpanIds, decisionResult, decisionAllowSkipRecall: settings.retrieval.decisionAllowSkipRecall, chapters, queryText, recentTexts,
        latestAssistantText: turn.latestAssistantText, hasAwaitingCovenant: turn.hasAwaitingCovenant, queries, queryEmbeddings, embeddingFingerprint, nodeEmbeddings, activeEntityAnchors: local.activeEntityAnchors, plannerEntityIds, plannerLoopIds, rewrittenQueries, usedQueryRewrite: rewrittenQueries.length > 0, rerankScores, rerankThreshold, truncationPlan: plan, budget: { ...budget, totalTokens: encodingBudget } }, this.session.logger, prepared);
      if (result.wireText && this.session.state.settings.compatibility.fenceWireForGuards) {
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
      try { hostTokens = await this.session.host.countTokens(snapshot.wireText); }
      catch (error) {
        if (stale()) return null;
        throw error;
      }
      const realTokens = Math.max(estimateTokens(snapshot.wireText), hostTokens ?? 0);
      if (stale()) return null;
      if (realTokens <= totalBudget) break;
      this.session.logger.log('warn', 'recall', '收缩 Wire 预算', { hostTokens, estimatedTokens: estimateTokens(snapshot.wireText), totalBudget, encodingBudget });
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
        if (evictedRecalls !== undefined) await this.session.storage.rollbackRecall(snapshot.id, evictedRecalls);
      } catch (error) {
        this.session.logger.log('error', 'recall', '召回快照回滚失败', error);
      }
      if (this.session.state.lastRecall === snapshot) this.session.setState({ lastRecall: null });
    };
    onSaved?.(rollbackSavedRecall);
    try { evictedRecalls = await this.session.storage.saveRecall(snapshot, abort.signal, () => stale() || contentStale()); }
    catch (error) {
      if (stale()) return null;
      if (contentStale()) return lane === 'generation' ? null : snapshot;
      this.session.toast('warning', `召回快照保存失败，仍继续注入记忆：${redactText(String(error))}`);
    }
    if (!await awaitPendingRefreshIfNeeded(true) || stale() || contentStale()) {
      await rollbackSavedRecall();
      return stale() || lane === 'generation' ? null : snapshot;
    }
    this.session.rememberSnapshot(snapshot, turn);
    this.session.setState({ lastRecall: snapshot });
    if (stale() || contentStale() || (this.session.refreshRevision !== this.session.publishedRefreshRevision && !await awaitPendingRefreshIfNeeded(true))) {
      await rollbackSavedRecall();
      return stale() || lane === 'generation' ? null : snapshot;
    }
    return snapshot;
  }
}

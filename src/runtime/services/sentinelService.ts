import { auditFloorContinuityWithStatus, type ContinuityAuditInput } from '../../core/continuityAuditor';
import { hashJson } from '../../core/hash';
import { activeEmbeddingFingerprint, compatibleEmbedding } from '../../core/llmClient';
import { buildAudienceRestrictedIndex, buildPositiveRerollAnchors, isAlertEligibleForDirectedReroll, runTier1AFastCheck, runTier2SemanticJudge,
  type AudienceRestrictedIndex } from '../../core/sentinel';
import { isSentinelEnabledForChat, type MemoGraphSettings } from '../../types/settings';
import type { ContinuityAlert } from '../../types/covenant';
import type { RerollIntent, SentinelAuditStatus } from '../../types/runtime';
import type { FloorDelta, ProjectedGraph, VectorMetadata } from '../../types/graph';
import type { SimulationSource } from '../../types/simulation';
import type { RuntimeSession } from './runtimeSession';
import type { PreparedTurn } from './turnAssembler';

const unavailable = '当前告警不在活跃分支或无法定位目标角色，无法发起定向纠偏重 Roll';
const roll = (type?: string) => type === 'swipe' || type === 'regenerate';
type Armed = {
  index: AudienceRestrictedIndex;
  chatId: string;
  floorId: number;
  parent: SimulationSource[];
  oldSwipes: Set<string>;
  previousText?: string;
  parentMessages: string[];
};
type Audit = {
  delta: FloorDelta;
  preFloorGraph: ProjectedGraph;
  postFloorGraph: ProjectedGraph;
  sourcePath: SimulationSource[];
  prose: string;
};

function judgePreset(settings: MemoGraphSettings, chatId: string) {
  const { sentinel } = settings;
  if (!settings.enabled || sentinel.tier2Enabled !== true || !isSentinelEnabledForChat(sentinel, chatId)
    || settings.retrieval.mode === 'local_only') return;
  const id = sentinel.tier2PresetId ?? settings.activeExtractPresetId;
  return id ? settings.llmPresets.find(p => p.id === id) : undefined;
}

export class SentinelService {
  private armed?: Armed;
  private expectedRegenerateDeleteFloor?: number;
  private removedRevision?: string;
  private rerollAlert?: ContinuityAlert;
  private readonly judges = new Map<number, AbortController>();
  private judgeQueue = Promise.resolve();
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(private readonly session: RuntimeSession, private readonly refresh: () => Promise<void>) {}

  reset() {
    this.session.sentinelEpoch++;
    this.session.setState({ tier1aAlerts: [], lastSentinelAudit: null });
    this.disarm();
    this.cancelDirectedReroll();
    this.cancelJudges();
  }

  settingsChanged(next: MemoGraphSettings) {
    const { settings: prev } = this.session.state;
    const enabled = next.enabled && isSentinelEnabledForChat(next.sentinel, this.session.host.chatId);
    if (!enabled || !next.sentinel.tier1aEnabled) {
      this.disarm();
      this.session.setState({ tier1aAlerts: [] });
    }
    if (!enabled || !next.sentinel.rerollEnabled) this.cancelDirectedReroll();
    if (!enabled || hashJson(prev.sentinel) !== hashJson(next.sentinel) || next.retrieval.mode !== prev.retrieval.mode
      || prev.activeExtractPresetId !== next.activeExtractPresetId || hashJson(prev.llmPresets) !== hashJson(next.llmPresets)) {
      this.cancelJudges();
    }
  }

  onBranchEvent(event: string, args: unknown[]) {
    const floorId = args.find(arg => typeof arg === 'number');
    const switching = event === 'CHAT_CHANGED' || event === 'CHAT_DELETED';
    const cut = switching || event === 'MESSAGE_DELETED' || typeof floorId !== 'number' ? 0 : floorId;
    this.cancelJudges(cut);
    const intent = this.session.state.pendingRerollIntent;
    if (event === 'MESSAGE_DELETED' && this.session.generationType === 'regenerate' && intent
      && floorId === intent.floorId && floorId === this.expectedRegenerateDeleteFloor
      && this.session.host.chatId === intent.chatId && this.session.host.chat.length === floorId
      && hashJson(this.session.liveBranchPath()) === intent.parentHead) {
      this.expectedRegenerateDeleteFloor = undefined;
      this.removedRevision = intent.sourceRevision;
    } else if (event !== 'MESSAGE_SWIPED' || !roll(this.session.generationType)) {
      this.disarm();
      this.cancelDirectedReroll();
    }
    const { tier1aAlerts, lastSentinelAudit } = this.session.state;
    this.session.setState({ tier1aAlerts: tier1aAlerts.filter(a => a.floorId < cut),
      lastSentinelAudit: lastSentinelAudit && lastSentinelAudit.floorId < cut ? lastSentinelAudit : null });
  }

  startGeneration(type?: string) {
    this.disarm();
    this.expectedRegenerateDeleteFloor = undefined;
    if (!roll(type)) return this.cancelDirectedReroll();
    const intent = this.session.state.pendingRerollIntent;
    if (type !== 'regenerate' || !intent || intent.floorId !== this.session.host.chat.length - 1) return;
    const path = this.session.liveBranchPath();
    if (hashJson(path.slice(0, -1)) === intent.parentHead && hashJson(path.at(-1)) === intent.sourceRevision) {
      this.expectedRegenerateDeleteFloor = intent.floorId;
    }
  }

  disarm() { this.armed = undefined; }

  prepareArm(turn: PreparedTurn, type?: string): Armed | undefined {
    const { host, state: { settings: { sentinel } } } = this.session;
    if (!sentinel.tier1aEnabled || !isSentinelEnabledForChat(sentinel, turn.chatId) || type === 'quiet' || type === 'impersonate') return;
    const last = host.chat.at(-1);
    const replace = (roll(type) || type === 'continue') && last && !last.is_user && !last.is_system;
    const floorId = host.chat.length - (replace ? 1 : 0);
    const { policy } = turn.turnContext;
    const audience = policy.perspective.mode === 'character' ? policy.audienceEntityIds : undefined;
    const prior = host.chat.slice(0, floorId);
    return { chatId: turn.chatId, floorId, parent: this.session.liveBranchPath(prior), parentMessages: prior.map(m => m.mes),
      previousText: type === 'continue' && replace ? this.session.cachedProse(last).cleanedProse : undefined,
      oldSwipes: new Set(replace ? [last.mes, ...last.swipes ?? []] : []),
      index: buildAudienceRestrictedIndex(turn.authorityGraph, audience) };
  }

  commit(armed: Armed | undefined, intent?: RerollIntent) {
    this.armed = armed;
    if (intent && intent.nonce === this.session.state.pendingRerollIntent?.nonce) this.cancelDirectedReroll();
  }

  onMessage(event: string, args: unknown[]) {
    if (event === 'MESSAGE_SENT') { this.cancelDirectedReroll(); return; }
    if (event !== 'MESSAGE_RECEIVED') return;
    const armed = this.armed;
    const { host, state: { settings } } = this.session;
    const floorId = args.find(arg => typeof arg === 'number') ?? host.chat.length - 1;
    if (!armed || this.session.disposed || !settings.enabled || !settings.sentinel.tier1aEnabled
      || !isSentinelEnabledForChat(settings.sentinel, host.chatId) || host.chatId !== armed.chatId
      || floorId !== armed.floorId || floorId !== host.chat.length - 1
      || args.some(a => a === 'quiet' || a === 'impersonate')) return;
    // Compare the armed prefix by value only. Never clean, tokenize or project history here.
    const chat = host.chat;
    if (armed.parent.some(({ floorId: id, swipeId }) => chat[id]?.mes !== armed.parentMessages[id]
      || (chat[id].swipe_id ?? 0) !== swipeId)) return;
    const message = chat[floorId];
    if (!message?.mes?.trim() || message.is_user || message.is_system || armed.oldSwipes.has(message.mes)) return;
    const { cleanedProse, proseHash } = this.session.cachedProse(message);
    if (armed.previousText && !cleanedProse.startsWith(armed.previousText)) return;
    const prose = cleanedProse.slice(armed.previousText?.length ?? 0);
    if (!prose.trim()) return;
    this.disarm();
    const swipeId = message.swipe_id ?? 0;
    const alerts = runTier1AFastCheck(armed.index, { prose, floorId, swipeId, sourcePath: [...armed.parent, { floorId, swipeId, proseHash }] });
    this.session.setState({ tier1aAlerts: [...this.session.state.tier1aAlerts.filter(a => a.floorId < floorId), ...alerts] });
    for (const alert of alerts) this.session.toast('warning', '哨兵快检发现疑似认知越权：' + alert.title + '（可在工作台查看或一键定向纠偏重 Roll）');
  }

  async requestDirectedReroll(alertId: string): Promise<RerollIntent> {
    await this.session.ready;
    const { state, host } = this.session;
    const { settings, projectedGraph: graph } = state;
    const alert = [...state.tier1aAlerts, ...state.continuityAlerts ?? []].find(item => item.id === alertId);
    const chatId = host.chatId, floorId = host.chat.length - 1, message = host.chat[floorId];
    const check = isAlertEligibleForDirectedReroll({
      enabled: !this.session.disposed && settings.enabled,
      sentinel: settings.sentinel,
      chatId,
      graph,
      alert,
      tailFloor: message ? { floorId, swipeId: message.swipe_id ?? 0, isAssistant: !message.is_user, isHidden: !!message.is_system, hasText: !!message.mes.trim() } : null,
      matchesSourcePath: sourcePath => this.session.isLiveBranchCurrent(sourcePath),
    });
    if (!check.eligible || !chatId || !graph || !alert) throw new Error(unavailable);
    const { actorId } = check;
    const path = this.session.liveBranchPath();
    const positiveAnchors = buildPositiveRerollAnchors(graph, actorId, alert);
    this.cancelDirectedReroll();
    if (!positiveAnchors.length) throw new Error('目标角色没有可用的正向锚点，无法装载定向纠偏重 Roll');
    const intent: RerollIntent = { chatId, floorId, actorId, alertId, parentHead: hashJson(path.slice(0, floorId)),
      sourceRevision: hashJson(path[floorId]), expiresAt: Date.now() + 120_000,
      nonce: globalThis.crypto?.randomUUID?.() ?? hashJson([Date.now(), Math.random(), alertId]),
      positiveAnchors };
    this.rerollAlert = structuredClone(alert);
    this.expiry = setTimeout(() => this.cancelDirectedReroll(), intent.expiresAt - Date.now() + 1);
    this.session.setState({ pendingRerollIntent: intent });
    this.session.toast('success', '已装载一次性定向纠偏锚点，即将基于角色正向视野重新生成。');
    return structuredClone(intent);
  }

  cancelDirectedReroll() {
    this.expectedRegenerateDeleteFloor = undefined;
    this.removedRevision = undefined;
    this.rerollAlert = undefined;
    clearTimeout(this.expiry);
    this.expiry = undefined;
    if (this.session.state.pendingRerollIntent) this.session.setState({ pendingRerollIntent: null });
  }

  match(turn: PreparedTurn, type?: string) {
    const { pendingRerollIntent: intent, settings } = this.session.state;
    if (!intent) return;
    const { policy } = turn.turnContext;
    const path = this.session.liveBranchPath();
    const source = path[intent.floorId];
    const revision = source ? hashJson(source) : type === 'regenerate' ? this.removedRevision : undefined;
    const alert = this.rerollAlert;
    if (!alert || revision !== intent.sourceRevision || turn.authorityForCheck.entities.get(intent.actorId)?.kind !== 'character'
      || !roll(type) || intent.chatId !== turn.chatId || !settings.sentinel.rerollEnabled
      || !isSentinelEnabledForChat(settings.sentinel, turn.chatId) || Date.now() > intent.expiresAt
      || path.length < intent.floorId || path.length > intent.floorId + 1 || hashJson(path.slice(0, intent.floorId)) !== intent.parentHead
      || policy.perspective.mode === 'character' && !policy.audienceEntityIds.includes(intent.actorId)) {
      this.cancelDirectedReroll();
      return;
    }
    const liveGraph = this.session.state.projectedGraph?.chatId === turn.chatId ? this.session.state.projectedGraph : turn.authorityForCheck;
    const positiveAnchors = buildPositiveRerollAnchors(turn.authorityForCheck, intent.actorId, alert, [intent.actorId], liveGraph);
    if (!positiveAnchors.length) { this.cancelDirectedReroll(); return; }
    return { ...intent, positiveAnchors };
  }

  sharedAnchors(turn: PreparedTurn) {
    if (!turn.reroll || !this.rerollAlert) return [];
    const liveGraph = this.session.state.projectedGraph?.chatId === turn.chatId ? this.session.state.projectedGraph : turn.authorityForCheck;
    return buildPositiveRerollAnchors(turn.authorityForCheck, turn.reroll.actorId, this.rerollAlert, turn.turnContext.policy.audienceEntityIds, liveGraph);
  }

  async audit(input: ContinuityAuditInput) {
    const { preFloorGraph: graph, delta } = input;
    const embeddingFingerprint = activeEmbeddingFingerprint(this.session.state.settings);
    const vectors = new Map<string, VectorMetadata & { vector: ArrayLike<number> }>();
    if (embeddingFingerprint) {
      try {
        const stored = await this.session.storage.getEmbeddingsForChat(delta.chatId);
        for (const [id, event] of graph.events) {
          const key = graph.embeddingKeys?.get(id);
          const record = key && stored.get(key);
          if (record && record.extractedAt === graph.embeddingVersions?.get(id) && !graph.invalidatedEmbeddingIds?.has(id)
            && compatibleEmbedding(event.embeddingMetadata, embeddingFingerprint) && compatibleEmbedding(record, embeddingFingerprint)) vectors.set(id, record);
        }
      } catch (error) {
        this.session.logger.log('warn', 'sentinel', '本地向量读取失败，语义改写检测已降级', error);
      }
      for (const event of delta.upsertEvents) {
        if (event.embedding && compatibleEmbedding(event.embeddingMetadata, embeddingFingerprint)) {
          vectors.set(event.id, { ...event.embeddingMetadata, vector: event.embedding });
        }
      }
    }
    return auditFloorContinuityWithStatus({ ...input, localVectors: { embeddingFingerprint, vectors } });
  }

  afterSave(audit: Audit, degraded: boolean | undefined) {
    const { delta: { chatId, floorId, swipeId } } = audit;
    const { settings, tier1aAlerts } = this.session.state;
    const enabled = isSentinelEnabledForChat(settings.sentinel, chatId);
    const preset = judgePreset(settings, chatId);
    const status: SentinelAuditStatus = { chatId, floorId, swipeId, tier1bRan: degraded !== undefined,
      vectorParaphraseDegraded: degraded ?? false, checkedAt: Date.now(), tier2Status: preset ? 'pending'
        : enabled && settings.sentinel.tier2Enabled && settings.retrieval.mode === 'local_only' ? 'skipped_local_only' : 'disabled' };
    this.judges.get(floorId)?.abort();
    this.session.setState({ lastSentinelAudit: status, tier1aAlerts: tier1aAlerts.filter(a => a.floorId !== floorId) });
    if (!preset) return;
    const controller = new AbortController();
    this.judges.set(floorId, controller);
    const { signal } = controller;
    const epoch = this.session.sentinelEpoch;
    const current = () => epoch === this.session.sentinelEpoch && !signal.aborted && !this.session.disposed && chatId === this.session.host.chatId
      && !!judgePreset(this.session.state.settings, chatId) && this.session.isLiveBranchCurrent(audit.sourcePath)
      && this.session.cachedProse(this.session.host.chat[floorId]).proseHash === audit.delta.proseHash;
    const finish = (tier2Status: SentinelAuditStatus['tier2Status']) => {
      if (current() && this.session.state.lastSentinelAudit === status) this.session.setState({
        lastSentinelAudit: { ...status, tier2Status, checkedAt: Date.now() },
      });
    };
    // Defer even projection and serialization until the extraction has returned.
    this.judgeQueue = this.judgeQueue.then(async () => {
      try {
        if (signal.aborted) return;
        await new Promise(resolve => setTimeout(resolve, 0));
        if (!current()) return;
        const alerts = await runTier2SemanticJudge({ ...audit, logger: this.session.logger, llm: this.session.llm, preset, signal });
        if (!current()) return;
        if (alerts.length) {
          const written = await this.session.storage.appendContinuityAlerts(audit.delta, alerts, signal, current);
          if (!written || !current()) return;
          this.session.graphRevision++;
          this.session.historicalGraphCache.clear();
          await this.refresh();
        }
        finish('done');
      } catch (error) {
        if (!current()) return;
        this.session.logger.log('warn', 'sentinel', '语义裁判执行失败', error);
        finish('error');
      } finally {
        if (this.judges.get(floorId) === controller) this.judges.delete(floorId);
        if (this.session.state.lastSentinelAudit === status) this.session.setState({ lastSentinelAudit: null });
      }
    });
  }

  private cancelJudges(from = 0) {
    for (const [floor, controller] of this.judges) if (floor >= from) {
      controller.abort();
      this.judges.delete(floor);
    }
    if (!this.judges.size) this.judgeQueue = Promise.resolve();
    const status = this.session.state.lastSentinelAudit;
    if (status?.tier2Status === 'pending' && status.floorId >= from) {
      this.session.setState({ lastSentinelAudit: { ...status, tier2Status: 'disabled' } });
    }
  }
}

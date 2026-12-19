import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  FileCode2,
  GitBranch,
  Info,
  KeyRound,
  Loader2,
  Radar,
  Radio,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from 'lucide-preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { detectMemoryMode, getMemoryModeLabel } from '../../core/memoryMode';
import { HOT_BRIDGE_FLOORS } from '../../core/memoryProfile';
import { computeTokenSavingsSummary, truncationPlanSignature } from '../../core/tokenLedger';
import type {
  Attitude,
  ChapterSummaryNode,
  CognitiveStageSnapshot,
  MemoGraphController,
  MemoGraphSettings,
  ProjectedGraph,
  RecallChannelId,
  RecallIntentKind,
  RecallSnapshot,
  WireBudgetDiagnostics,
} from '../../types';
import { FocusDrawer } from './FocusDrawer';
import {
  COVENANT_OPPORTUNITY_MODE_LABELS,
  EDGE_KIND_LABELS,
  TOM_GAP_EDGE_KINDS,
} from './labels';

const INTENT_LABELS: Record<RecallIntentKind, string> = {
  continue: '续写推进',
  fact: '事实细节',
  state: '当前状态',
  history: '历史回溯',
  causal: '因果链路',
  epistemic: '认知视角',
  prospective: '伏笔触发',
  overview: '全局回顾',
  low_info: '轻信息/闲聊',
  unknown: '通用检索',
};

const CHANNEL_LABELS: Record<RecallChannelId, string> = {
  bm25f: 'BM25F',
  entity: '实体',
  concept: '线索',
  openLoop: '伏笔',
  vector: '向量',
  ppr: '图谱扩散',
};

const BUDGET_REASON_LABELS: Record<WireBudgetDiagnostics['reason'], string> = {
  within_budget: '预算内完整注入',
  budget_limit: '触及预算上限裁剪',
  protected_over_budget: '保护项超预算降级',
  non_positive_gain: '低增益/冗余项自动过滤',
};

const SECOND_ORDER_ATTITUDE_LABELS: Record<Attitude | 'unaware', string> = {
  accepts: '认为其已接受',
  suspects: '认为其怀疑',
  rejects: '认为其否认',
  suspends: '认为其存疑',
  unaware: '认为其不知情',
};

const EXCLUSION_REASON_LABELS: Record<string, string> = {
  'character perspective has no audience': '当前视角无在场角色（请检查认知防护模式）',
  'missing personal evidence': '缺少当前角色亲历证据',
  'span references unavailable event': '片段关联事件不可用',
};

const EXCLUSION_COGNITIVE_STATUS_LABELS: Record<string, string> = {
  UNKNOWN: '角色未知',
  UNAWARE: '角色不知情',
  MISBELIEVED: '角色误信',
  CONFLICTED: '认知冲突',
  BELIEVED: '角色仅主观相信',
  KNOWN: '角色已知',
};

function formatExclusionReason(reason: string): string {
  const trimmed = reason.trim();
  const exact = EXCLUSION_REASON_LABELS[trimmed];
  if (exact) return exact;

  const afterMatch = /^after asOfFloor (\d+)$/.exec(trimmed);
  if (afterMatch) return `晚于时间锚点 #${afterMatch[1]}`;

  const beforeMatch = /^before fromFloor (\d+)$/.exec(trimmed);
  if (beforeMatch) return `早于起始楼层 #${beforeMatch[1]}`;

  const statusParts = trimmed.split(',').map((part) => part.trim());
  if (
    statusParts.length > 0 &&
    statusParts.every((part) => Object.prototype.hasOwnProperty.call(EXCLUSION_COGNITIVE_STATUS_LABELS, part))
  ) {
    return statusParts.map((part) => EXCLUSION_COGNITIVE_STATUS_LABELS[part]).join('、');
  }

  return reason;
}

const PERSPECTIVE_FACTS_PAGE_SIZE = 25;
const BRIDGE_EVENTS_PREVIEW_LIMIT = 6;

function formatFloorRanges(floorIds: readonly number[] | undefined): string {
  if (!floorIds || floorIds.length === 0) return '';
  const sorted = Array.from(
    new Set(floorIds.filter((n) => Number.isInteger(n) && n >= 0)),
  ).sort((a, b) => a - b);
  if (sorted.length === 0) return '';

  const segments: string[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur === end + 1) {
      end = cur;
    } else {
      segments.push(start === end ? `f${start}` : `f${start}–f${end}`);
      start = cur;
      end = cur;
    }
  }
  segments.push(start === end ? `f${start}` : `f${start}–f${end}`);
  return segments.join(', ');
}

interface RecallXRayViewProps {
  chatId: string | null;
  lastRecall: RecallSnapshot | null;
  lastStageBriefing?: CognitiveStageSnapshot | null;
  graph: ProjectedGraph | null;
  chapters: ChapterSummaryNode[];
  settings?: MemoGraphSettings;
  controller: MemoGraphController;
  onInspectInAtlas: () => void;
  onOpenRetrievalSettings?: () => void;
}

type XRayDrawerMode = 'wire' | 'stage' | 'perspective' | null;

export function RecallXRayView({
  chatId,
  lastRecall,
  lastStageBriefing,
  graph,
  chapters,
  settings,
  controller,
  onInspectInAtlas,
  onOpenRetrievalSettings,
}: RecallXRayViewProps) {
  const [queryInput, setQueryInput] = useState('');
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState(false);
  const [activeDrawer, setActiveDrawer] = useState<XRayDrawerMode>(null);
  const [queryExpanded, setQueryExpanded] = useState(false);
  const [bridgeEventsExpanded, setBridgeEventsExpanded] = useState(false);
  const [stageRefreshing, setStageRefreshing] = useState(false);
  const [stageCopied, setStageCopied] = useState(false);
  const [selectedActorId, setSelectedActorId] = useState('');
  const [asOfFloorInput, setAsOfFloorInput] = useState('');
  const [factsExpanded, setFactsExpanded] = useState(false);

  const characterEntities = useMemo(() => {
    if (!graph) return [];
    return [...graph.entities.values()]
      .filter((e) => e.kind === 'character')
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN') || a.id.localeCompare(b.id));
  }, [graph]);

  useEffect(() => {
    setQueryInput('');
    setQueryExpanded(false);
    setBridgeEventsExpanded(false);
    setActiveDrawer(null);
    setSelectedActorId('');
    setAsOfFloorInput('');
    setFactsExpanded(false);
  }, [chatId]);

  const effectiveActorId = useMemo(() => {
    if (characterEntities.length === 0) return '';
    return characterEntities.some((c) => c.id === selectedActorId)
      ? selectedActorId
      : characterEntities[0].id;
  }, [characterEntities, selectedActorId]);

  useEffect(() => {
    setFactsExpanded(false);
  }, [effectiveActorId, asOfFloorInput]);

  const parsedAsOfFloor = useMemo(():
    | { valid: true; value: number | undefined }
    | { valid: false } => {
    const trimmed = asOfFloorInput.trim();
    if (trimmed === '') return { valid: true, value: undefined };
    const num = Number(trimmed);
    if (!Number.isInteger(num) || num < 0) return { valid: false };
    return { valid: true, value: num };
  }, [asOfFloorInput]);

  const perspectiveInspection = useMemo(() => {
    if (activeDrawer !== 'perspective' || !effectiveActorId || !parsedAsOfFloor.valid) {
      return null;
    }
    return controller.inspectActorPerspective(
      effectiveActorId,
      parsedAsOfFloor.value !== undefined ? { asOfFloor: parsedAsOfFloor.value } : undefined,
    );
  }, [activeDrawer, controller, effectiveActorId, parsedAsOfFloor, graph, chatId]);

  const perspectiveLookups = useMemo(() => {
    const entityNames = new Map<string, string>();
    const factTexts = new Map<string, string>();
    if (!perspectiveInspection) return { entityNames, factTexts };
    for (const ent of perspectiveInspection.knownEntities) {
      entityNames.set(ent.id, ent.knownName || ent.id);
    }
    for (const fact of perspectiveInspection.knownFacts) {
      factTexts.set(fact.claimId, fact.text);
    }
    return { entityNames, factTexts };
  }, [perspectiveInspection]);

  useEffect(() => {
    setQueryExpanded(false);
    setBridgeEventsExpanded(false);
  }, [lastRecall?.id]);

  const handleRunPreview = async () => {
    setRunning(true);
    try {
      const trimmed = queryInput.trim();
      await controller.runRecallPreview(trimmed || undefined);
    } finally {
      setRunning(false);
    }
  };

  const handleCopyWire = async () => {
    if (!lastRecall?.wireText) return;
    try {
      await navigator.clipboard.writeText(lastRecall.wireText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = lastRecall.wireText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const handleRefreshStage = async () => {
    if (!controller.previewCognitiveStage || stageRefreshing) return;
    setStageRefreshing(true);
    try {
      const trimmed = queryInput.trim();
      await controller.previewCognitiveStage(trimmed || undefined);
    } finally {
      setStageRefreshing(false);
    }
  };

  const handleCopyStage = async () => {
    if (!lastStageBriefing?.promptText) return;
    try {
      await navigator.clipboard.writeText(lastStageBriefing.promptText);
      setStageCopied(true);
      setTimeout(() => setStageCopied(false), 1600);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = lastStageBriefing.promptText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setStageCopied(true);
      setTimeout(() => setStageCopied(false), 1600);
    }
  };

  const handleGoCovenantStage = () => {
    setActiveDrawer(null);
    controller.setActiveDomain('simulation');
    controller.setSimulationTab('covenants');
  };

  const chapterById = useMemo(() => {
    const map = new Map<string, ChapterSummaryNode>();
    for (const ch of chapters) {
      map.set(ch.id, ch);
    }
    return map;
  }, [chapters]);

  const memoryModeLabel = useMemo(
    () => (settings ? getMemoryModeLabel(detectMemoryMode(settings)) : null),
    [settings],
  );

  const runtimeState = controller.getState();
  const {
    chronicle,
    lastStageBriefing: runtimeStageBriefing,
    lastSimulationInjection,
    settings: runtimeSettings,
  } = runtimeState;
  const effectiveSettings = settings ?? runtimeSettings;
  const effectiveStageBriefing = lastStageBriefing ?? runtimeStageBriefing;

  const savings = useMemo(() => {
    if (!lastRecall || lastRecall.chatId !== runtimeState.chatId || chronicle.length < lastRecall.truncationPlan.totalFloors) {
      return null;
    }
    const chat = chronicle.map((item) => ({
      mes: item.rawText,
      is_system: item.isHidden,
      is_user: item.role === 'user',
    }));
    const livePlan = runtimeState.truncationPlan;
    const planMatchesLive =
      !!livePlan &&
      truncationPlanSignature(livePlan) === truncationPlanSignature(lastRecall.truncationPlan);
    const hiddenSet = new Set(lastRecall.truncationPlan.hiddenFloorIds);
    let maxVisibleFloor = -1;
    for (const id of lastRecall.truncationPlan.sentFloorIds) if (!hiddenSet.has(id) && id > maxVisibleFloor) maxVisibleFloor = id;
    for (const id of lastRecall.truncationPlan.truncatedFloorIds) if (!hiddenSet.has(id) && id > maxVisibleFloor) maxVisibleFloor = id;
    const stageMatches =
      planMatchesLive &&
      !!effectiveStageBriefing &&
      effectiveStageBriefing.chatId === lastRecall.chatId &&
      effectiveStageBriefing.floorId === maxVisibleFloor;
    const simMatches =
      planMatchesLive &&
      !!lastSimulationInjection &&
      lastSimulationInjection.chatId === lastRecall.chatId &&
      lastSimulationInjection.floorId === maxVisibleFloor;
    return computeTokenSavingsSummary({
      chat,
      plan: lastRecall.truncationPlan,
      settings: effectiveSettings,
      memoryInjectTokens: lastRecall.tokenUsage.totalUsed,
      stageTokens: stageMatches ? effectiveStageBriefing.estimatedTokens : 0,
      simulationTokens: simMatches ? lastSimulationInjection.estimatedTokens : 0,
    });
  }, [
    lastRecall,
    runtimeState.chatId,
    runtimeState.truncationPlan,
    chronicle,
    effectiveSettings,
    effectiveStageBriefing,
    lastSimulationInjection,
  ]);

  const resolveName = (id: string): string => {
    const ch = chapterById.get(id);
    if (ch) return `[章节] f${ch.floorStart}-f${ch.floorEnd} ${ch.title}`;
    if (!graph) return id;
    const ent = graph.entities.get(id);
    if (ent) return ent.name;
    const ev = graph.events.get(id);
    if (ev) return `#${ev.floorId} ${ev.atom.slice(0, 22)}${ev.atom.length > 22 ? '…' : ''}`;
    const sp = graph.spans.get(id);
    if (sp) return `#${sp.floorId} 原文段 (${sp.speaker})`;
    return id;
  };

  const usage = lastRecall?.tokenUsage;
  const totalBudget = Math.max(1, usage?.totalBudget ?? 1);
  const headerPct = usage ? (usage.headerUsed / totalBudget) * 100 : 0;
  const bridgePct = usage ? (usage.bridgeUsed / totalBudget) * 100 : 0;
  const graphPct = usage ? (usage.graphUsed / totalBudget) * 100 : 0;
  const quotePct = usage ? (usage.quoteUsed / totalBudget) * 100 : 0;
  const remainingTokens = usage ? Math.max(0, usage.totalBudget - usage.totalUsed) : 0;

  const isNoTruncated =
    lastRecall !== null &&
    (lastRecall.skipReason === 'no_truncated_floors' ||
      lastRecall.truncationPlan.truncatedFloorIds.length === 0);
  const isBridgeOnly = !isNoTruncated && lastRecall?.skipReason === 'bridge_only';

  const sentFloorIds = lastRecall?.truncationPlan.sentFloorIds ?? [];
  const bridgeFloorIds = lastRecall?.truncationPlan.bridgeFloorIds ?? [];
  const farTruncatedFloorIds = lastRecall?.truncationPlan.farTruncatedFloorIds ?? [];
  const sentRange = useMemo(() => formatFloorRanges(sentFloorIds), [sentFloorIds]);
  const bridgeRange = useMemo(() => formatFloorRanges(bridgeFloorIds), [bridgeFloorIds]);
  const farRange = useMemo(() => formatFloorRanges(farTruncatedFloorIds), [farTruncatedFloorIds]);
  const hotBridgeMax = HOT_BRIDGE_FLOORS[effectiveSettings.memoryProfile];
  const actualHotBridgeFloors = useMemo(() => {
    if (!lastRecall || !graph || bridgeFloorIds.length === 0) return 0;
    const bridgeSet = new Set(bridgeFloorIds);
    const floors = new Set<number>();
    for (const spanId of lastRecall.activatedSpanIds) {
      const span = graph.spans.get(spanId);
      if (span && bridgeSet.has(span.floorId)) floors.add(span.floorId);
    }
    return floors.size;
  }, [lastRecall, graph, bridgeFloorIds]);
  const bridgeEventIds = lastRecall?.bridgeEventIds ?? [];
  const visibleBridgeEventIds = bridgeEventsExpanded
    ? bridgeEventIds
    : bridgeEventIds.slice(0, BRIDGE_EVENTS_PREVIEW_LIMIT);

  const rawQueryText = lastRecall?.queryText ?? '';
  const effectiveQueryText = lastRecall?.effectiveQueryText || rawQueryText;
  const hasEffectiveDiff = Boolean(
    lastRecall?.effectiveQueryText &&
      rawQueryText &&
      lastRecall.effectiveQueryText.trim() !== rawQueryText.trim(),
  );
  const isLongQuery =
    effectiveQueryText.length > 140 || effectiveQueryText.split('\n').length > 3;

  const rewrittenQueries = lastRecall?.rewrittenQueries ?? [];
  const activeAnchorIds = lastRecall?.activeAnchorEntityIds ?? [];
  const plannerEntityIds = lastRecall?.plannerEntityIds ?? [];
  const activatedChapterIds = lastRecall?.activatedChapterIds ?? [];
  const activeChannels = lastRecall?.activeChannels ?? [];
  const skippedChannels = lastRecall?.skippedChannels ?? [];
  const excludedItems = lastRecall?.excludedItems ?? [];
  const activeAnchorSet = new Set(activeAnchorIds);
  const plannerEntitySet = new Set(plannerEntityIds);
  const anchoredEntityIds = Array.from(new Set([...activeAnchorIds, ...plannerEntityIds]));

  const hasAnyEnhancement =
    activeAnchorIds.length > 0 ||
    Boolean(lastRecall?.usedQueryRewrite) ||
    Boolean(lastRecall?.usedEmbedding) ||
    Boolean(lastRecall?.usedRerank) ||
    Boolean(lastRecall?.usedDecision);

  const decisionLatencyLabel =
    typeof lastRecall?.decisionLatencyMs === 'number' &&
    Number.isFinite(lastRecall.decisionLatencyMs)
      ? ` · ${Math.round(lastRecall.decisionLatencyMs)}ms`
      : '';
  const decisionRationaleText = lastRecall?.decisionRationale?.trim() ?? '';
  const hasDecisionNotice = Boolean(
    lastRecall?.usedDecision && (decisionRationaleText || lastRecall.decisionSkippedFar),
  );

  const showAnchorCol = Boolean(
    lastRecall?.seedScores.some((row) => (row.anchorScore ?? 0) > 0),
  );
  const showFusionCol = Boolean(
    lastRecall?.seedScores.some(
      (row) =>
        row.fusionScore !== undefined ||
        (row.channelRanks !== undefined && Object.keys(row.channelRanks).length > 0),
    ),
  );
  const showRerankCol = Boolean(lastRecall?.usedRerank);
  const showDecisionCol = Boolean(
    lastRecall?.seedScores.some((row) => row.decisionRank !== undefined),
  );

  const renderWireLines = (wireText: string) => {
    return wireText.split('\n').map((line, i) => {
      if (/^@[A-Z0-9_]+/.test(line.trim())) {
        return (
          <div key={i} class="mg-wire-section-head">
            {line}
          </div>
        );
      }
      if (line.trim().startsWith('#') || line.trim().startsWith('//')) {
        return (
          <div key={i} class="mg-wire-comment">
            {line}
          </div>
        );
      }
      return <div key={i}>{line || '\u00A0'}</div>;
    });
  };

  return (
    <div class="mg-page">
      {/* Query Test Bar + Drawer Triggers */}
      <div class="mg-toolbar mg-xray-toolbar">
        <div class="mg-row mg-xray-query-row" style={{ flex: 1, minWidth: '240px' }}>
          <input
            type="text"
            class="mg-input"
            placeholder="输入测试查询（留空则使用当前对话语境）…"
            value={queryInput}
            onInput={(e) => setQueryInput((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleRunPreview();
              }
            }}
          />
          <button
            type="button"
            class="mg-btn mg-btn--accent mg-xray-run-btn"
            disabled={running}
            onClick={handleRunPreview}
          >
            {running ? <Loader2 size={14} class="mg-spin" /> : <Radar size={14} />}
            {running ? '检索中…' : '执行召回'}
          </button>
        </div>

        <div class="mg-toolbar-group mg-xray-actions">
          {memoryModeLabel && (
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-xray-mode-pill"
              disabled={!onOpenRetrievalSettings}
              title={
                onOpenRetrievalSettings ? '前往记忆规则切换模式' : undefined
              }
              onClick={onOpenRetrievalSettings}
            >
              <SlidersHorizontal size={13} />
              <span>{memoryModeLabel}</span>
            </button>
          )}
          <button
            type="button"
            class="mg-btn mg-btn--sm"
            disabled={!lastRecall}
            onClick={() => setActiveDrawer('wire')}
          >
            <FileCode2 size={13} />
            Wire 源码
          </button>
          <button
            type="button"
            class="mg-btn mg-btn--sm"
            onClick={() => setActiveDrawer('stage')}
          >
            <KeyRound size={13} />
            认知舞台
            {lastStageBriefing && (
              <span class="mg-badge mg-mono" style={{ padding: '0 5px', fontSize: '10px' }}>
                {lastStageBriefing.estimatedTokens}t
              </span>
            )}
          </button>
          <button
            type="button"
            class="mg-btn mg-btn--sm"
            onClick={() => setActiveDrawer('perspective')}
          >
            <Eye size={13} />
            角色主观视野
          </button>
          <button
            type="button"
            class="mg-btn mg-btn--sm mg-btn--xray mg-xray-atlas-btn"
            disabled={!lastRecall}
            onClick={onInspectInAtlas}
          >
            <Zap size={13} />
            星图 X 光
          </button>
        </div>
      </div>

      {!lastRecall ? (
        <div class="mg-card" style={{ padding: '48px 28px', textAlign: 'center' }}>
          <div class="mg-empty-emblem" style={{ marginBottom: '12px' }}>
            <Sparkles size={24} />
          </div>
          <h3 class="mg-empty-title" style={{ fontSize: '17px', marginBottom: '16px' }}>
            暂无召回快照
          </h3>
          <button
            type="button"
            class="mg-btn mg-btn--accent"
            disabled={running}
            onClick={handleRunPreview}
          >
            <Radar size={14} />
            立即预览一次召回
          </button>
        </div>
      ) : (
        <>
          {/* Compact Token Budget Breakdown */}
          {usage && (
            <div class="mg-budget-bar-wrap">
              <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
                <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                  <span class="mg-serif" style={{ fontWeight: 700, fontSize: '14px' }}>
                    Token 预算分布
                  </span>
                  <span class="mg-badge mg-mono">
                    {usage.totalUsed} / {usage.totalBudget}t (
                    {Math.round((usage.totalUsed / totalBudget) * 100)}%)
                  </span>
                  {lastRecall.reusedOnRoll && (
                    <span
                      class="mg-badge mg-badge--entity"
                      title="Roll 沿用上次召回"
                    >
                      Roll 沿用上次记忆
                    </span>
                  )}
                  {lastRecall.intent && (
                    <span
                      class="mg-badge mg-badge--tom"
                      title={`查询意图：${lastRecall.intent.kinds
                        .map((k) => INTENT_LABELS[k] ?? k)
                        .join(' / ')}（信号强度 ${Math.round(lastRecall.intent.confidence * 100)}%）`}
                    >
                      意图：{INTENT_LABELS[lastRecall.intent.primary] ?? lastRecall.intent.primary}{' '}
                      ({Math.round(lastRecall.intent.confidence * 100)}%)
                    </span>
                  )}
                  {lastRecall.intent?.needsVerbatim && (
                    <span class="mg-badge mg-badge--entity">原文优先</span>
                  )}
                  {lastRecall.diagnostics?.totalMs !== undefined && (
                    <span
                      class="mg-badge mg-mono"
                      title={`准备 ${lastRecall.diagnostics.prepareMs?.toFixed(1) ?? '—'}ms · 编码 ${lastRecall.diagnostics.encodeMs?.toFixed(1) ?? '—'}ms · 总计 ${lastRecall.diagnostics.totalMs.toFixed(1)}ms`}
                    >
                      {lastRecall.diagnostics.totalMs.toFixed(1)}ms
                      {lastRecall.diagnostics.indexCacheHit !== undefined
                        ? ` · ${lastRecall.diagnostics.indexCacheHit ? '缓存命中' : '冷建'}`
                        : ''}
                    </span>
                  )}
                  {lastRecall.usedQueryRewrite && (
                    <span class="mg-badge mg-badge--tom">Query 重写</span>
                  )}
                  {lastRecall.usedEmbedding && (
                    <span class="mg-badge mg-badge--entity">Embedding</span>
                  )}
                  {lastRecall.usedRerank && (
                    <span class="mg-badge mg-badge--event">Rerank</span>
                  )}
                  {lastRecall.usedDecision && (
                    <span
                      class={`mg-badge ${
                        lastRecall.decisionSkippedFar ? 'mg-badge--loop' : 'mg-badge--success'
                      }`}
                    >
                      {lastRecall.decisionSkippedFar ? 'Decision · 跳过远期' : 'Decision'}
                      {decisionLatencyLabel}
                    </span>
                  )}
                  {!hasAnyEnhancement && !isNoTruncated && !lastRecall.diagnostics && (
                    <span class="mg-badge">本地多通道 + 图谱扩散</span>
                  )}
                  {isNoTruncated && (
                    <span class="mg-badge mg-badge--loop">未触发截断 · 跳过注入</span>
                  )}
                </div>
                <span class="mg-hint mg-mono">
                  剩余 {remainingTokens}t · 截断 {lastRecall.truncationPlan.truncatedFloorIds.length}{' '}
                  楼 · {new Date(lastRecall.timestamp).toLocaleTimeString()}
                </span>
              </div>

              <div class="mg-stacked-bar">
                <div
                  class="mg-seg--header"
                  style={{ width: `${Math.min(100, headerPct)}%` }}
                  title={`协议头 Header: ${usage.headerUsed} tokens`}
                />
                <div
                  class="mg-seg--bridge"
                  style={{ width: `${Math.min(100, bridgePct)}%` }}
                  title={`热桥接 Bridge: ${usage.bridgeUsed} tokens`}
                />
                <div
                  class="mg-seg--graph"
                  style={{ width: `${Math.min(100, graphPct)}%` }}
                  title={`远期图谱 Graph: ${usage.graphUsed} tokens`}
                />
                <div
                  class="mg-seg--quote"
                  style={{ width: `${Math.min(100, quotePct)}%` }}
                  title={`原文摘录 Quotes: ${usage.quoteUsed} tokens`}
                />
              </div>

              <div class="mg-row" style={{ gap: '14px', flexWrap: 'wrap', fontSize: '12px' }}>
                <span class="mg-legend-item">
                  <span class="mg-legend-dot" style={{ background: 'var(--mg-ink-muted)' }} />
                  Header <strong class="mg-mono">{usage.headerUsed}</strong>
                </span>
                <span class="mg-legend-item">
                  <span class="mg-legend-dot" style={{ background: 'var(--mg-loop)' }} />
                  热桥接 <strong class="mg-mono">{usage.bridgeUsed}</strong>
                </span>
                <span class="mg-legend-item">
                  <span class="mg-legend-dot" style={{ background: 'var(--mg-entity)' }} />
                  远期图谱 <strong class="mg-mono">{usage.graphUsed}</strong>
                </span>
                <span class="mg-legend-item">
                  <span class="mg-legend-dot" style={{ background: 'var(--mg-event)' }} />
                  原文摘录 <strong class="mg-mono">{usage.quoteUsed}</strong>
                </span>
                <span class="mg-legend-item" style={{ color: 'var(--mg-ink-muted)' }}>
                  剩余可用 <strong class="mg-mono">{remainingTokens}</strong>
                </span>
              </div>

              {!isNoTruncated &&
                (Boolean(sentRange) || Boolean(bridgeRange) || Boolean(farRange)) && (
                  <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                    {sentRange && (
                      <span
                        class="mg-badge mg-mono"
                        style={{ whiteSpace: 'normal', maxWidth: '100%' }}
                      >
                        活跃窗 {sentRange}（{sentFloorIds.length}楼）
                      </span>
                    )}
                    {bridgeRange && (
                      <span
                        class="mg-badge mg-badge--loop mg-mono"
                        style={{ whiteSpace: 'normal', maxWidth: '100%' }}
                      >
                        {actualHotBridgeFloors > 0
                          ? `热桥接 ${bridgeRange}（${bridgeFloorIds.length}楼 · 实注${actualHotBridgeFloors}楼${
                              effectiveSettings.memoryProfile === 'economy' ? '尾韵' : '原文'
                            }）`
                          : `热桥接 ${bridgeRange}（${bridgeFloorIds.length}楼 · 上限${hotBridgeMax}楼${
                              effectiveSettings.memoryProfile === 'economy' ? '尾韵' : '原文'
                            }）`}
                      </span>
                    )}
                    {farRange && (
                      <span
                        class="mg-badge mg-badge--entity mg-mono"
                        style={{ whiteSpace: 'normal', maxWidth: '100%' }}
                      >
                        远期图谱 {farRange}（{farTruncatedFloorIds.length}楼）
                      </span>
                    )}
                  </div>
                )}

              {lastRecall &&
                savings &&
                savings.truncatedFloorCount > 0 &&
                savings.fullChatTokens > 0 && (
                  <div class="mg-hint mg-mono">
                    {`估算正文 ~${savings.fullChatTokens}t → 发送 ~${savings.sentProseTokens}t + 注入 ${savings.injectTokens}t · 预计省 ~${savings.savedVsFullTokens}t（${Math.round(savings.savedRatio * 100)}%）`}
                  </div>
                )}
            </div>
          )}

          {/* Main Single-Column Recall Hit List & Diagnostics */}
          <div class="mg-panel">
            <div class="mg-panel-header">
              <h3 class="mg-panel-title">
                <GitBranch size={15} />
                召回命中清单与关联路径
              </h3>
              <div class="mg-row" style={{ gap: '6px' }}>
                <button
                  type="button"
                  class="mg-btn mg-btn--xs"
                  onClick={() => setActiveDrawer('wire')}
                >
                  <FileCode2 size={12} />
                  查看 Wire 源码
                </button>
              </div>
            </div>

            <div class="mg-panel-body">
              {isNoTruncated && (
                <div class="mg-alert mg-alert--warning">
                  <Info
                    size={15}
                    style={{ flexShrink: 0, marginTop: '2px', color: 'var(--mg-warning)' }}
                  />
                  <div>
                    当前共{' '}
                    <strong class="mg-mono">{lastRecall.truncationPlan.totalFloors}</strong>{' '}
                    楼均在活跃窗内，未触发截断。
                  </div>
                </div>
              )}

              {isBridgeOnly && (
                <div class="mg-alert mg-alert--info">
                  <Info
                    size={15}
                    style={{ flexShrink: 0, marginTop: '2px', color: 'var(--mg-entity)' }}
                  />
                  <div>已截断楼层均在热桥接范围内，跳过远期增强。</div>
                </div>
              )}

              {(effectiveQueryText ||
                rewrittenQueries.length > 0 ||
                anchoredEntityIds.length > 0 ||
                activatedChapterIds.length > 0 ||
                activeChannels.length > 0 ||
                skippedChannels.length > 0 ||
                Boolean(lastRecall.budgetDiagnostics) ||
                excludedItems.length > 0 ||
                hasDecisionNotice) && (
                <div class="mg-alert mg-alert--info mg-xray-query-context">
                  {effectiveQueryText && (
                    <>
                      <div class="mg-xray-query-context-head">
                        <span class="mg-hint">
                          {hasEffectiveDiff ? '有效查询语境' : '查询语境'}
                        </span>
                        {isLongQuery && (
                          <div class="mg-xray-query-context-actions">
                            <span class="mg-hint mg-mono">{effectiveQueryText.length} 字</span>
                            <button
                              type="button"
                              class="mg-btn mg-btn--xs mg-btn--ghost mg-xray-query-toggle"
                              aria-expanded={queryExpanded}
                              onClick={() => setQueryExpanded((prev) => !prev)}
                            >
                              {queryExpanded ? (
                                <>
                                  <ChevronUp size={12} />
                                  收起
                                </>
                              ) : (
                                <>
                                  <ChevronDown size={12} />
                                  展开全文
                                </>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                      <div
                        class={`mg-serif mg-xray-query-text ${
                          isLongQuery && !queryExpanded ? 'mg-xray-query-text--clamped' : ''
                        }`}
                      >
                        {effectiveQueryText}
                      </div>
                    </>
                  )}

                  {hasEffectiveDiff && (
                    <div class="mg-xray-query-sub">
                      <span class="mg-hint">原始输入：{rawQueryText}</span>
                    </div>
                  )}

                  {rewrittenQueries.length > 0 && (
                    <div class="mg-xray-query-sub">
                      <div class="mg-hint" style={{ marginBottom: '4px' }}>
                        Query 重写子查询（{rewrittenQueries.length}）
                      </div>
                      <div class="mg-xray-subqueries">
                        {rewrittenQueries.map((q, idx) => (
                          <span key={`${idx}-${q}`} class="mg-xray-subquery-pill">
                            <span class="mg-mono mg-hint">{idx + 1}.</span>
                            <span>{q}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {anchoredEntityIds.length > 0 && (
                    <div class="mg-xray-query-sub">
                      <div class="mg-hint" style={{ marginBottom: '4px' }}>
                        锚定实体（{anchoredEntityIds.length}）
                      </div>
                      <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                        {anchoredEntityIds.map((id) => {
                          const fromActive = activeAnchorSet.has(id);
                          const fromPlanner = plannerEntitySet.has(id);
                          const sourceHint =
                            fromActive && fromPlanner
                              ? '活跃窗 + 图谱规划锚定'
                              : fromPlanner
                                ? '图谱规划锚定'
                                : '活跃窗锚定';
                          return (
                            <span
                              key={id}
                              class={`mg-badge ${
                                fromPlanner && !fromActive
                                  ? 'mg-badge--tom'
                                  : 'mg-badge--entity'
                              }`}
                              title={`${resolveName(id)} (${id}) · ${sourceHint}`}
                            >
                              {resolveName(id)}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {activatedChapterIds.length > 0 && (
                    <div class="mg-xray-query-sub">
                      <div class="mg-hint" style={{ marginBottom: '4px' }}>
                        命中章节弧（{activatedChapterIds.length}）
                      </div>
                      <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                        {activatedChapterIds.map((id) => {
                          const ch = chapterById.get(id);
                          return (
                            <span
                              key={id}
                              class="mg-badge mg-badge--loop"
                              title={
                                ch
                                  ? `${ch.title} (f${ch.floorStart}-f${ch.floorEnd})${
                                      ch.storyTimeSpan ? ` · ${ch.storyTimeSpan}` : ''
                                    }`
                                  : id
                              }
                            >
                              {resolveName(id)}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {hasDecisionNotice && (
                    <div class="mg-xray-query-sub">
                      <div class="mg-hint" style={{ marginBottom: '2px' }}>
                        {lastRecall.decisionSkippedFar ? 'Decision 裁决结果' : 'Decision 裁决理由'}
                      </div>
                      <div>
                        {lastRecall.decisionSkippedFar
                          ? decisionRationaleText
                            ? `模型判定本轮无需远期记忆，已仅保留热桥接（${decisionRationaleText}）`
                            : '模型判定本轮无需远期记忆，已仅保留热桥接'
                          : decisionRationaleText}
                      </div>
                    </div>
                  )}

                  {(activeChannels.length > 0 || skippedChannels.length > 0) && (
                    <div class="mg-xray-query-sub">
                      <div class="mg-hint" style={{ marginBottom: '4px' }}>
                        多通道证据（激活 {activeChannels.length} / 跳过 {skippedChannels.length}）
                      </div>
                      <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                        {activeChannels.map((ch) => (
                          <span key={`active-${ch}`} class="mg-badge mg-badge--entity">
                            {CHANNEL_LABELS[ch] ?? ch}
                          </span>
                        ))}
                        {skippedChannels.map((item) => (
                          <span
                            key={`skip-${item.channel}`}
                            class="mg-badge"
                            style={{ opacity: 0.72 }}
                            title={`跳过原因：${item.reason}`}
                          >
                            跳过:{CHANNEL_LABELS[item.channel] ?? item.channel} ({item.reason})
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {lastRecall.budgetDiagnostics && (
                    <div class="mg-xray-query-sub">
                      <div class="mg-hint" style={{ marginBottom: '4px' }}>
                        预算裁剪诊断
                      </div>
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                        <span
                          class={`mg-badge ${
                            lastRecall.budgetDiagnostics.reason === 'protected_over_budget'
                              ? 'mg-badge--loop'
                              : lastRecall.budgetDiagnostics.reason === 'within_budget'
                                ? 'mg-badge--success'
                                : ''
                          }`}
                        >
                          {BUDGET_REASON_LABELS[lastRecall.budgetDiagnostics.reason] ??
                            lastRecall.budgetDiagnostics.reason}
                        </span>
                        <span class="mg-hint mg-mono">
                          裁剪候选：{lastRecall.budgetDiagnostics.trimmedCount}
                          {lastRecall.budgetDiagnostics.protectedTrimmedIds.length > 0
                            ? ` · 保护项受限：${lastRecall.budgetDiagnostics.protectedTrimmedIds.length}`
                            : ''}
                        </span>
                      </div>
                    </div>
                  )}

                  {excludedItems.length > 0 && (
                    <div class="mg-xray-query-sub">
                      <div class="mg-hint" style={{ marginBottom: '4px' }}>
                        时序 / 视角排除项（{excludedItems.length}）
                      </div>
                      <div class="mg-row mg-xray-excluded-list">
                        {excludedItems.slice(0, 8).map((item) => {
                          const formattedReason = formatExclusionReason(item.reason);
                          return (
                            <span
                              key={`${item.nodeType}:${item.id}`}
                              class="mg-badge mg-badge--loop mg-badge--wrap"
                              title={`${resolveName(item.id)} (${item.nodeType}:${item.id}) · ${formattedReason} [${item.reason}]`}
                            >
                              {resolveName(item.id)} · {formattedReason}
                            </span>
                          );
                        })}
                        {excludedItems.length > 8 && (
                          <span class="mg-hint mg-mono">+{excludedItems.length - 8} 项</span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Injected Bridge Events */}
              {bridgeEventIds.length > 0 && (
                <div>
                  <div
                    class="mg-label"
                    style={{ marginBottom: '6px', flexWrap: 'wrap', gap: '6px' }}
                  >
                    <span>热桥接已注入事件（{bridgeEventIds.length}）</span>
                    <div class="mg-row" style={{ gap: '6px' }}>
                      <span class="mg-hint mg-mono">
                        @BRIDGE{bridgeRange ? ` · ${bridgeRange}` : ''}
                      </span>
                      {bridgeEventIds.length > BRIDGE_EVENTS_PREVIEW_LIMIT && (
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--ghost mg-xray-query-toggle"
                          aria-expanded={bridgeEventsExpanded}
                          onClick={() => setBridgeEventsExpanded((prev) => !prev)}
                        >
                          {bridgeEventsExpanded ? (
                            <>
                              <ChevronUp size={12} />
                              收起
                            </>
                          ) : (
                            <>
                              <ChevronDown size={12} />
                              展开全部
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                  <div class="mg-xray-subqueries">
                    {visibleBridgeEventIds.map((id, idx) => {
                      const ev = graph?.events.get(id);
                      const fullTitle = ev
                        ? `#${ev.floorId} ${ev.atom} (${id})`
                        : `${resolveName(id)} (${id})`;
                      return (
                        <span
                          key={`${id}-${idx}`}
                          class="mg-xray-subquery-pill"
                          title={fullTitle}
                        >
                          {resolveName(id)}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Seed Scores Table */}
              {!isNoTruncated && (
                <div>
                  <div
                    class="mg-label"
                    style={{ marginBottom: '6px', flexWrap: 'wrap', gap: '6px' }}
                  >
                    <span>
                      候选节点评分（Top {Math.min(14, lastRecall.seedScores.length)}）
                      {farTruncatedFloorIds.length > 0 && farRange ? (
                        <span class="mg-hint mg-mono" style={{ marginLeft: '6px', fontWeight: 400 }}>
                          远期检索范围 {farRange}
                        </span>
                      ) : null}
                    </span>
                    <span class="mg-hint mg-mono">
                      BM25 / 向量{showAnchorCol ? ' / 锚点' : ''} / 融合 / PPR
                      {showFusionCol ? ' / RRF排位' : ''}
                      {showRerankCol ? ' / 重排' : ''}
                      {showDecisionCol ? ' / 决策顺位' : ''}
                    </span>
                  </div>
                  {lastRecall.seedScores.length === 0 ? (
                    <div class="mg-hint">
                      {isBridgeOnly
                        ? '已截断楼层均由热桥接覆盖，未触发远期检索'
                        : '暂无高于阈值的候选节点'}
                    </div>
                  ) : (
                    <div class="mg-xray-table-wrap">
                      <table class="mg-table">
                        <thead>
                          <tr>
                            <th>节点</th>
                            <th>类型</th>
                            <th>BM25</th>
                            <th>向量</th>
                            {showAnchorCol && <th>锚点</th>}
                            <th>融合</th>
                            <th>PPR</th>
                            {showFusionCol && <th>RRF / 通道排位</th>}
                            {showRerankCol && <th>重排</th>}
                            {showDecisionCol && <th>决策顺位</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {lastRecall.seedScores.slice(0, 14).map((row) => (
                            <tr key={row.nodeId}>
                              <td style={{ maxWidth: '210px' }}>
                                <div style={{ fontWeight: 500 }}>{resolveName(row.nodeId)}</div>
                                <div class="mg-mono mg-hint" style={{ fontSize: '10.5px' }}>
                                  {row.nodeId}
                                </div>
                              </td>
                              <td>
                                <span
                                  class={`mg-badge ${
                                    row.nodeType === 'entity'
                                      ? 'mg-badge--entity'
                                      : row.nodeType === 'event'
                                        ? 'mg-badge--event'
                                        : row.nodeType === 'chapter'
                                          ? 'mg-badge--loop'
                                          : ''
                                  }`}
                                >
                                  {row.nodeType}
                                </span>
                              </td>
                              <td class="mg-mono">{row.lexicalScore.toFixed(2)}</td>
                              <td class="mg-mono">
                                {lastRecall.usedEmbedding ? row.vectorScore.toFixed(2) : '—'}
                              </td>
                              {showAnchorCol && (
                                <td class="mg-mono" style={{ color: 'var(--mg-entity)' }}>
                                  {row.anchorScore !== undefined && row.anchorScore > 0
                                    ? row.anchorScore.toFixed(2)
                                    : '—'}
                                </td>
                              )}
                              <td class="mg-mono" style={{ fontWeight: 600 }}>
                                {row.fusedSeedScore.toFixed(2)}
                              </td>
                              <td
                                class="mg-mono"
                                style={{ color: 'var(--mg-event)', fontWeight: 600 }}
                              >
                                {row.pprScore.toFixed(3)}
                              </td>
                              {showFusionCol && (
                                <td class="mg-mono">
                                  <div>
                                    {row.fusionScore !== undefined
                                      ? row.fusionScore.toFixed(3)
                                      : '—'}
                                  </div>
                                  {row.channelRanks &&
                                    Object.keys(row.channelRanks).length > 0 && (
                                      <div class="mg-hint" style={{ fontSize: '10px' }}>
                                        {(
                                          Object.entries(row.channelRanks) as Array<
                                            [RecallChannelId, number]
                                          >
                                        )
                                          .sort((a, b) => a[1] - b[1])
                                          .slice(0, 3)
                                          .map(([ch, rank]) => `${CHANNEL_LABELS[ch] ?? ch}#${rank}`)
                                          .join(' · ')}
                                      </div>
                                    )}
                                </td>
                              )}
                              {showRerankCol && (
                                <td
                                  class="mg-mono"
                                  style={{ color: 'var(--mg-tom)', fontWeight: 600 }}
                                >
                                  {row.rerankScore !== undefined
                                    ? row.rerankScore.toFixed(3)
                                    : '—'}
                                </td>
                              )}
                              {showDecisionCol && (
                                <td
                                  class="mg-mono"
                                  style={{ color: 'var(--mg-success)', fontWeight: 600 }}
                                >
                                  {row.decisionRank !== undefined ? `#${row.decisionRank}` : '—'}
                                </td>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Highlighted Diffusion Paths */}
              {!isNoTruncated && (
                <div>
                  <div class="mg-label" style={{ marginBottom: '6px' }}>
                    <span>图谱关联与认知关联路径 ({lastRecall.highlightedPaths.length})</span>
                  </div>
                  {lastRecall.highlightedPaths.length === 0 ? (
                    <div class="mg-hint">本次召回未展开关联边</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '6px' }}>
                      {lastRecall.highlightedPaths.slice(0, 16).map((p) => (
                        <div
                          key={p.edgeId}
                          class="mg-card"
                          style={{
                            padding: '7px 10px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            flexWrap: 'wrap',
                            fontSize: '12px',
                          }}
                        >
                          <strong>{resolveName(p.fromId)}</strong>
                          <ArrowRight size={12} style={{ color: 'var(--mg-ink-muted)' }} />
                          <span
                            class={`mg-badge ${
                              TOM_GAP_EDGE_KINDS.has(p.kind) ? 'mg-badge--tom' : ''
                            }`}
                          >
                            {EDGE_KIND_LABELS[p.kind]}: {p.label}
                          </span>
                          <ArrowRight size={12} style={{ color: 'var(--mg-ink-muted)' }} />
                          <strong>{resolveName(p.toId)}</strong>
                          <span class="mg-mono mg-hint" style={{ marginLeft: 'auto' }}>
                            {p.score.toFixed(3)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Human Readable Interpretation */}
              {(!isNoTruncated || lastRecall.humanReadableSummary) && (
                <div>
                  <div class="mg-label" style={{ marginBottom: '6px' }}>
                    <span>可读摘要</span>
                  </div>
                  <div
                    class="mg-quote-block"
                    style={{
                      borderLeftColor: 'var(--mg-entity)',
                      whiteSpace: 'pre-wrap',
                      fontSize: '12.5px',
                    }}
                  >
                    {lastRecall.humanReadableSummary || '（暂无可读摘要）'}
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* Drawer 1: Wire Format v1 Raw Output */}
      <FocusDrawer
        open={activeDrawer === 'wire'}
        title="Wire Format v1 原始编码"
        headerBadge={
          usage ? (
            <span class="mg-badge mg-badge--entity mg-mono">
              {usage.totalUsed} / {usage.totalBudget} tokens
            </span>
          ) : undefined
        }
        width="lg"
        onClose={() => setActiveDrawer(null)}
        footer={
          <div class="mg-row-between" style={{ width: '100%', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-btn--xray"
              disabled={!lastRecall}
              onClick={() => {
                setActiveDrawer(null);
                onInspectInAtlas();
              }}
            >
              <Zap size={13} />
              去星图 X 光高亮
            </button>
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-btn--primary"
              disabled={!lastRecall?.wireText}
              onClick={handleCopyWire}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? '已复制 Wire' : '一键复制 Wire'}
            </button>
          </div>
        }
      >
        {!lastRecall ? (
          <div class="mg-hint">暂无召回快照</div>
        ) : isNoTruncated && !lastRecall.wireText ? (
          <div class="mg-alert mg-alert--warning">
            <Info
              size={15}
              style={{ flexShrink: 0, marginTop: '2px', color: 'var(--mg-warning)' }}
            />
            <div>
              当前共 <strong class="mg-mono">{lastRecall.truncationPlan.totalFloors}</strong>{' '}
              楼均在活跃窗内，未触发截断。
            </div>
          </div>
        ) : (
          <pre class="mg-wire-pre">
            {lastRecall.wireText
              ? renderWireLines(lastRecall.wireText)
              : '（当前截断区间内无可注入的记忆编码）'}
          </pre>
        )}
      </FocusDrawer>

      {/* Drawer 2: Cognitive Stage & Living Covenants Briefing */}
      <FocusDrawer
        open={activeDrawer === 'stage'}
        title="本轮认知舞台与默契简报"
        headerBadge={
          lastStageBriefing ? (
            <span class="mg-badge mg-badge--entity mg-mono">
              {lastStageBriefing.estimatedTokens} / {settings?.covenant.injectTokenBudget ?? 480}t
            </span>
          ) : undefined
        }
        width="lg"
        onClose={() => setActiveDrawer(null)}
        footer={
          <div class="mg-row-between" style={{ width: '100%', gap: '8px', flexWrap: 'wrap' }}>
            <div class="mg-row" style={{ gap: '6px' }}>
              <button
                type="button"
                class="mg-btn mg-btn--sm mg-btn--accent"
                disabled={stageRefreshing || !chatId || !controller.previewCognitiveStage}
                onClick={() => void handleRefreshStage()}
              >
                {stageRefreshing ? <Loader2 size={13} class="mg-spin" /> : <Radio size={13} />}
                {stageRefreshing ? '刷新中…' : '刷新舞台预览'}
              </button>
              <button
                type="button"
                class="mg-btn mg-btn--sm"
                onClick={handleGoCovenantStage}
              >
                前往默契与舞台
                <ArrowRight size={13} />
              </button>
            </div>

            {lastStageBriefing?.promptText && (
              <button
                type="button"
                class="mg-btn mg-btn--sm mg-btn--primary"
                onClick={() => void handleCopyStage()}
              >
                {stageCopied ? <Check size={13} /> : <Copy size={13} />}
                {stageCopied ? '已复制' : '复制舞台原文'}
              </button>
            )}
          </div>
        }
      >
        {!lastStageBriefing ? (
          <div class="mg-card" style={{ padding: '24px 18px', textAlign: 'center' }}>
            <div class="mg-hint" style={{ marginBottom: '12px' }}>
              暂无认知舞台快照
            </div>
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-btn--accent"
              disabled={stageRefreshing || !chatId || !controller.previewCognitiveStage}
              onClick={() => void handleRefreshStage()}
            >
              {stageRefreshing ? <Loader2 size={13} class="mg-spin" /> : <Radio size={13} />}
              {stageRefreshing ? '刷新中…' : '立即刷新舞台预览'}
            </button>
          </div>
        ) : (
          <div class="mg-col" style={{ gap: '12px' }}>
            <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
              <span class="mg-badge mg-mono">基准 #{lastStageBriefing.floorId}</span>
              <span class="mg-badge mg-badge--event">
                发言者：
                {lastStageBriefing.speakerEntityId
                  ? resolveName(lastStageBriefing.speakerEntityId)
                  : '自动推断'}
              </span>
              <span
                class={`mg-badge ${
                  lastStageBriefing.perspective.mode === 'character'
                    ? 'mg-badge--tom'
                    : 'mg-badge--entity'
                }`}
              >
                {lastStageBriefing.perspective.mode === 'character' ? '角色受限视角' : '全知视野'}
              </span>
              <span class="mg-badge">在场角色 {lastStageBriefing.onstageEntityIds.length}</span>
              <span class="mg-badge">认知边界 {lastStageBriefing.lanes.length}</span>
              <span class="mg-badge">结案校正 {lastStageBriefing.reconciledFacts.length}</span>
              <span class="mg-badge">到期伏笔 {lastStageBriefing.actionableLoops.length}</span>
              <span class="mg-badge">关系脉络 {lastStageBriefing.trajectories.length}</span>
            </div>

            {lastStageBriefing.opportunity && (
              <div class="mg-stage-opportunity-inline">
                <span class="mg-badge mg-badge--loop">
                  {COVENANT_OPPORTUNITY_MODE_LABELS[lastStageBriefing.opportunity.mode]}
                </span>
                <span style={{ fontSize: '12.5px' }}>
                  {lastStageBriefing.opportunity.directiveText}
                </span>
              </div>
            )}

            <div>
              <div class="mg-label" style={{ marginBottom: '6px' }}>
                <span>注入原文（chronoweave_stage）</span>
              </div>
              {lastStageBriefing.promptText ? (
                <pre class="mg-wire-pre">{renderWireLines(lastStageBriefing.promptText)}</pre>
              ) : (
                <div class="mg-hint">无可注入文本</div>
              )}
            </div>
          </div>
        )}
      </FocusDrawer>

      {/* Drawer 3: Actor Subjective Perspective Inspector */}
      <FocusDrawer
        open={activeDrawer === 'perspective'}
        title="角色主观视野透视"
        headerBadge={
          perspectiveInspection ? (
            <span class="mg-badge mg-badge--tom mg-mono">
              截至 f{perspectiveInspection.asOfFloor}
            </span>
          ) : undefined
        }
        width="lg"
        onClose={() => setActiveDrawer(null)}
      >
        {!graph || characterEntities.length === 0 ? (
          <div class="mg-card" style={{ padding: '28px 18px', textAlign: 'center' }}>
            <div class="mg-hint">暂无角色实体</div>
          </div>
        ) : (
          <div class="mg-col" style={{ gap: '14px' }}>
            {/* Top Control Bar */}
            <div class="mg-perspective-controls">
              <div class="mg-field" style={{ flex: '1 1 200px' }}>
                <label class="mg-label" for="mg-perspective-actor-select">
                  <span>目标角色</span>
                </label>
                <select
                  id="mg-perspective-actor-select"
                  class="mg-select"
                  value={effectiveActorId}
                  onChange={(e) => setSelectedActorId((e.target as HTMLSelectElement).value)}
                >
                  {characterEntities.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>

              <div class="mg-field" style={{ flex: '0 1 180px' }}>
                <label class="mg-label" for="mg-perspective-floor-input">
                  <span>切面楼层</span>
                </label>
                <input
                  id="mg-perspective-floor-input"
                  type="number"
                  min={0}
                  step={1}
                  inputMode="numeric"
                  class="mg-input mg-mono"
                  placeholder="留空=最新楼层"
                  value={asOfFloorInput}
                  onInput={(e) => setAsOfFloorInput((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>

            {!parsedAsOfFloor.valid ? (
              <div class="mg-alert mg-alert--danger">
                <span>切面楼层须为非负整数（留空=最新楼层）。</span>
              </div>
            ) : !perspectiveInspection ? (
              <div class="mg-card" style={{ padding: '24px 18px', textAlign: 'center' }}>
                <div class="mg-hint">暂无视野数据</div>
              </div>
            ) : (
              <div class="mg-col" style={{ gap: '14px' }}>
                {/* Overview Badges */}
                <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                  <span class="mg-badge mg-badge--entity mg-mono">
                    已知实体 {perspectiveInspection.knownEntities.length}
                  </span>
                  <span class="mg-badge mg-badge--success mg-mono">
                    已知事实 {perspectiveInspection.knownFacts.length}
                  </span>
                  <span class="mg-badge mg-badge--loop mg-mono">
                    待履行承诺 {perspectiveInspection.activeCommitments.length}
                  </span>
                  <span class="mg-badge mg-badge--tom mg-mono">
                    二阶心智 {perspectiveInspection.secondOrderMeta.length}
                  </span>
                </div>

                {/* Hidden Gap Summary (counts only — never reads omniscient secret text) */}
                <div class="mg-alert mg-alert--info mg-col" style={{ gap: '8px' }}>
                  <div>认知盲区计数（不展示秘密原文）：</div>
                  <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                    <span class="mg-badge mg-badge--muted mg-mono">
                      尚不知晓 {perspectiveInspection.hiddenGapSummary.unawareCount}
                    </span>
                    <span class="mg-badge mg-badge--warning mg-mono">
                      过时信念 {perspectiveInspection.hiddenGapSummary.staleCount}
                    </span>
                    <span class="mg-badge mg-badge--danger mg-mono">
                      错误认知 {perspectiveInspection.hiddenGapSummary.falseBeliefCount}
                    </span>
                  </div>
                </div>

                {/* Section 1: Stale / False Beliefs */}
                <div class="mg-drawer-section">
                  <div class="mg-drawer-section-title">
                    当前过时/误信念 ({perspectiveInspection.staleBeliefs.length})
                  </div>
                  {perspectiveInspection.staleBeliefs.length === 0 ? (
                    <div class="mg-hint">暂无过时或错误信念</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '6px' }}>
                      {perspectiveInspection.staleBeliefs.map((b) => (
                        <div key={`${b.kind}-${b.claimId}`} class="mg-perspective-item">
                          <span
                            class={`mg-badge ${
                              b.kind === 'stale' ? 'mg-badge--warning' : 'mg-badge--danger'
                            }`}
                          >
                            {b.kind === 'stale' ? '过时状态' : '错误认知'}
                          </span>
                          <span class="mg-perspective-text">{b.text}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Section 2: Known Facts & Memory Clarity */}
                <div class="mg-drawer-section">
                  <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <div class="mg-drawer-section-title">
                      已知事实与记忆清晰度 ({perspectiveInspection.knownFacts.length})
                    </div>
                    {perspectiveInspection.knownFacts.length > PERSPECTIVE_FACTS_PAGE_SIZE && (
                      <button
                        type="button"
                        class="mg-btn mg-btn--xs mg-btn--ghost"
                        onClick={() => setFactsExpanded((prev) => !prev)}
                      >
                        {factsExpanded
                          ? '收起部分'
                          : `展开全部 (${perspectiveInspection.knownFacts.length})`}
                      </button>
                    )}
                  </div>
                  {perspectiveInspection.knownFacts.length === 0 ? (
                    <div class="mg-hint">该视角下暂无已确认事实</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '6px' }}>
                      {(factsExpanded
                        ? perspectiveInspection.knownFacts
                        : perspectiveInspection.knownFacts.slice(0, PERSPECTIVE_FACTS_PAGE_SIZE)
                      ).map((f) => {
                        const clarityLabel =
                          f.fuzziness >= 0.45
                            ? '记忆模糊'
                            : f.fuzziness >= 0.2
                              ? '略有淡化'
                              : '记忆清晰';
                        const clarityTone =
                          f.fuzziness >= 0.45
                            ? 'mg-badge--warning'
                            : f.fuzziness >= 0.2
                              ? 'mg-badge--loop'
                              : 'mg-badge--success';
                        return (
                          <div key={f.claimId} class="mg-perspective-item">
                            <div class="mg-row" style={{ gap: '5px', flexShrink: 0 }}>
                              <span class={`mg-badge ${clarityTone}`}>{clarityLabel}</span>
                              <span class="mg-badge mg-mono">
                                清晰度 {Math.round((1 - f.fuzziness) * 100)}%
                              </span>
                            </div>
                            <span class="mg-perspective-text">{f.text}</span>
                          </div>
                        );
                      })}
                      {!factsExpanded &&
                        perspectiveInspection.knownFacts.length > PERSPECTIVE_FACTS_PAGE_SIZE && (
                          <div>
                            <button
                              type="button"
                              class="mg-btn mg-btn--xs"
                              onClick={() => setFactsExpanded(true)}
                            >
                              展开全部（剩余{' '}
                              {perspectiveInspection.knownFacts.length -
                                PERSPECTIVE_FACTS_PAGE_SIZE}{' '}
                              条）
                            </button>
                          </div>
                        )}
                    </div>
                  )}
                </div>

                {/* Section 3: Bounded Second-Order Meta (strictly resolved from inspection.knownEntities & inspection.knownFacts) */}
                <div class="mg-drawer-section">
                  <div class="mg-drawer-section-title">
                    有界二阶心智 ({perspectiveInspection.secondOrderMeta.length})
                  </div>
                  {perspectiveInspection.secondOrderMeta.length === 0 ? (
                    <div class="mg-hint">暂无有证据支撑的二阶心智判断</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '6px' }}>
                      {perspectiveInspection.secondOrderMeta.map((m, idx) => {
                        if (m.scope.kind !== 'meta') return null;
                        const subjectName =
                          perspectiveLookups.entityNames.get(m.scope.subject) ?? m.scope.subject;
                        const claimText = perspectiveLookups.factTexts.get(m.claim) ?? m.claim;
                        const attitudeLabel =
                          SECOND_ORDER_ATTITUDE_LABELS[m.scope.assumed] ?? m.scope.assumed;
                        return (
                          <div
                            key={`${m.claim}-${m.scope.subject}-${m.scope.assumed}-${idx}`}
                            class="mg-perspective-item"
                          >
                            <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                              <strong>{subjectName}</strong>
                              <span class="mg-badge mg-badge--tom">{attitudeLabel}</span>
                            </div>
                            <span class="mg-perspective-text">{claimText}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Section 4: Authentic Style Exemplars */}
                <div class="mg-drawer-section">
                  <div class="mg-drawer-section-title">
                    真实言行风格实例 ({perspectiveInspection.styleExemplars.length})
                  </div>
                  {perspectiveInspection.styleExemplars.length === 0 ? (
                    <div class="mg-hint">暂无已巩固的真实言行实例</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '6px' }}>
                      {perspectiveInspection.styleExemplars.map((e, idx) => (
                        <div
                          key={`${e.floorId}-${e.sequence}-${idx}`}
                          class="mg-perspective-item mg-perspective-item--stack"
                        >
                          <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                            <span class="mg-badge mg-mono">f{e.floorId}</span>
                            <span
                              class={`mg-badge ${
                                e.kind === 'dialogue' ? 'mg-badge--entity' : 'mg-badge--event'
                              }`}
                            >
                              {e.kind === 'dialogue' ? '对白' : '动作'}
                            </span>
                          </div>
                          <div class="mg-serif mg-perspective-quote">{e.quote}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Section 5: Relationship Trajectories */}
                <div class="mg-drawer-section">
                  <div class="mg-drawer-section-title">
                    关系轨迹 ({perspectiveInspection.relationships.length})
                  </div>
                  {perspectiveInspection.relationships.length === 0 ? (
                    <div class="mg-hint">暂无可展示的关系轨迹</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '8px' }}>
                      {perspectiveInspection.relationships.map((r) => (
                        <div
                          key={r.otherEntityId}
                          class="mg-perspective-item mg-perspective-item--stack"
                        >
                          <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                            <strong class="mg-serif" style={{ fontSize: '13.5px' }}>
                              {r.otherName}
                            </strong>
                            {r.recentInteractionFloors.length > 0 && (
                              <span class="mg-hint mg-mono">
                                最近互动：
                                {r.recentInteractionFloors.map((fl) => `f${fl}`).join('、')}
                              </span>
                            )}
                          </div>
                          {r.trustSignals.length > 0 && (
                            <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                              {r.trustSignals.map((sig, idx) => (
                                <span
                                  key={`${r.otherEntityId}-sig-${idx}`}
                                  class="mg-badge mg-badge--entity"
                                >
                                  {sig}
                                </span>
                              ))}
                            </div>
                          )}
                          {r.activeCovenantTitles.length > 0 && (
                            <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                              <span class="mg-hint">活跃默契：</span>
                              {r.activeCovenantTitles.map((title, idx) => (
                                <span
                                  key={`${r.otherEntityId}-cov-${idx}`}
                                  class="mg-badge mg-badge--loop"
                                >
                                  {title}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Section 6: Active Commitments */}
                <div class="mg-drawer-section">
                  <div class="mg-drawer-section-title">
                    活跃承诺 ({perspectiveInspection.activeCommitments.length})
                  </div>
                  {perspectiveInspection.activeCommitments.length === 0 ? (
                    <div class="mg-hint">暂无待履行承诺</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '6px' }}>
                      {perspectiveInspection.activeCommitments.map((c) => (
                        <div key={c.id} class="mg-perspective-item mg-perspective-item--stack">
                          <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                            <span class="mg-perspective-text" style={{ fontWeight: 500 }}>
                              {c.description}
                            </span>
                            <span class="mg-badge mg-mono">f{c.sourceFloor}</span>
                          </div>
                          <div class="mg-hint">
                            触发条件：{c.triggerCondition || '未注明'}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </FocusDrawer>
    </div>
  );
}

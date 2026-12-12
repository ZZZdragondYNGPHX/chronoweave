import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Ban,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  FileCode2,
  GitBranch,
  GitCompareArrows,
  History,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  Radio,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Unlock,
  UserPlus,
  Users,
  X,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { getHostContext } from '../../../st/hostBridge';
import {
  isCovenantStageEnabledForChat,
  type ContinuityAlert,
  type ContinuityAlertResolution,
  type ContinuityAlertSeverity,
  type CovenantDraftInput,
  type CovenantKind,
  type CovenantKnowledgeStatus,
  type CovenantLifecycle,
  type CovenantParticipantKnowledge,
  type CovenantRecord,
  type MemoGraphController,
  type MemoGraphRuntimeState,
  type ProjectedGraph,
  type ReconciledFactUpdate,
  type SimulationItemGroup,
  type SwipeBranchDiffReport,
  type SwipeChange,
  type SwipeCovenant,
  type SwipeEdge,
  type SwipeFact,
  type SwipeSimulationItem,
} from '../../../types';
import {
  ALERT_KIND_LABELS,
  ALERT_RESOLUTION_LABELS,
  ALERT_SEVERITY_LABELS,
  COVENANT_KIND_LABELS,
  COVENANT_KNOWLEDGE_LABELS,
  COVENANT_LIFECYCLE_LABELS,
  COVENANT_OPPORTUNITY_MODE_LABELS,
  COVENANT_OUTCOME_LABELS,
  DELTA_STATUS_LABELS,
  EDGE_KIND_LABELS,
  EPISTEMIC_GUARD_MODE_OPTIONS,
  SIM_VISIBILITY_LABELS,
  SWIPE_DIFF_DIMENSION_LABELS,
} from '../../components/labels';
import { resolveEntityName } from './SimulationEmptyState';

type CovenantStagePanel = 'covenants' | 'stage' | 'sentinel' | 'diff';
type CovenantFilter = 'all' | 'awaiting' | 'active' | 'inactive' | 'vetoed';
type SwipeDiffDimension = SwipeBranchDiffReport['divergences'][number];

interface CovenantStageViewProps {
  state: MemoGraphRuntimeState;
  controller: MemoGraphController;
}

type ManualCovenantLifecycle = Exclude<CovenantLifecycle, 'awaiting_response'>;

const COVENANT_KINDS = Object.keys(COVENANT_KIND_LABELS) as CovenantKind[];
const MANUAL_COVENANT_LIFECYCLES = (
  Object.keys(COVENANT_LIFECYCLE_LABELS) as CovenantLifecycle[]
).filter((lc): lc is ManualCovenantLifecycle => lc !== 'awaiting_response');
const COVENANT_KNOWLEDGE_STATUSES = Object.keys(
  COVENANT_KNOWLEDGE_LABELS,
) as CovenantKnowledgeStatus[];
const SWIPE_DIMENSIONS: readonly SwipeDiffDimension[] = [
  'facts',
  'epistemic',
  'states',
  'covenants',
  'simulation',
];

const SIM_GROUP_SHORT_LABELS: Record<SimulationItemGroup, string> = {
  npcAgendas: '人物动向',
  factionStates: '势力格局',
  eventClocks: '事件钟',
  causalBeats: '因果涟漪',
};

const RECONCILED_KIND_LABELS: Record<ReconciledFactUpdate['kind'], string> = {
  resolved_loop: '伏笔已结案',
  broken_loop: '伏笔已破局',
  invalidated_state: '状态已失效',
  contradiction: '事实校正',
};

function createManualCovenantId(): string {
  return `covenant::manual::${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function parseCuesInput(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,，、;\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function getLifecycleBadgeClass(lifecycle: CovenantLifecycle): string {
  if (lifecycle === 'awaiting_response') return 'mg-badge--event';
  if (lifecycle === 'armed' || lifecycle === 'answered') return 'mg-badge--success';
  if (lifecycle === 'intercepted') return 'mg-badge--tom';
  if (lifecycle === 'missed') return 'mg-badge--warning';
  if (lifecycle === 'broken') return 'mg-badge--danger';
  return 'mg-badge--muted';
}

function getSeverityBadgeClass(severity: ContinuityAlertSeverity): string {
  if (severity === 'high') return 'mg-badge--danger';
  if (severity === 'medium') return 'mg-badge--warning';
  return 'mg-badge--entity';
}

function getResolutionBadgeClass(resolution: ContinuityAlertResolution): string {
  if (resolution === 'open') return 'mg-badge--event';
  if (resolution === 'confirmed_retcon') return 'mg-badge--tom';
  if (resolution === 'marked_guess') return 'mg-badge--loop';
  if (resolution === 'resolved') return 'mg-badge--success';
  return 'mg-badge--muted';
}

function copyTextFallback(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    });
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  return Promise.resolve();
}

function renderStageLines(text: string) {
  return text.split('\n').map((line, idx) => {
    if (/^@[A-Z0-9_]+/.test(line.trim())) {
      return (
        <div key={idx} class="mg-wire-section-head">
          {line}
        </div>
      );
    }
    if (line.trim().startsWith('ChronoWeave Stage')) {
      return (
        <div key={idx} class="mg-wire-comment">
          {line}
        </div>
      );
    }
    return <div key={idx}>{line || '\u00A0'}</div>;
  });
}

function summarizeEventAtom(graph: ProjectedGraph | null, eventId: string): string {
  const ev = graph?.events.get(eventId);
  if (!ev) return eventId;
  return `#${ev.floorId} ${ev.atom}`;
}

function renderChangeTag(change: SwipeChange<unknown>): { label: string; cls: string } {
  if (!change.before && change.after) return { label: '新增', cls: 'mg-swipe-tag--added' };
  if (change.before && !change.after) return { label: '移除', cls: 'mg-swipe-tag--removed' };
  return { label: '变更', cls: 'mg-swipe-tag--modified' };
}

function describeSimItem(graph: ProjectedGraph | null, item: SwipeSimulationItem): string {
  const parts: string[] = [];
  if (item.title) parts.push(item.title);
  if (item.entityId) parts.push(resolveEntityName(graph, item.entityId));
  if (item.goal) parts.push(`目标：${item.goal}`);
  if (item.stance) parts.push(`立场：${item.stance}`);
  if (item.summary) parts.push(item.summary);
  if (item.visibility) parts.push(`[${SIM_VISIBILITY_LABELS[item.visibility]}]`);
  return parts.join(' · ') || SIM_GROUP_SHORT_LABELS[item.group];
}

export function CovenantStageView({ state, controller }: CovenantStageViewProps) {
  const graph = state.projectedGraph;
  const projectedCovenants = state.projectedCovenants ?? null;
  const alerts = state.continuityAlerts ?? [];
  const briefing = state.lastStageBriefing ?? null;
  const covSettings = state.settings.covenant;
  const covEnabledForChat = isCovenantStageEnabledForChat(covSettings, state.chatId);

  const [activePanel, setActivePanel] = useState<CovenantStagePanel>('covenants');
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Panel 1: Living Covenants state
  const [covenantFilter, setCovenantFilter] = useState<CovenantFilter>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Record<string, boolean>>({});
  const [editingTarget, setEditingTarget] = useState<{
    id: string;
    branchSignature: string;
  } | null>(null);
  const [participantEditorTarget, setParticipantEditorTarget] = useState<{
    id: string;
    branchSignature: string;
  } | null>(null);

  // Create Covenant draft form
  const [draftTitle, setDraftTitle] = useState('');
  const [draftKind, setDraftKind] = useState<CovenantKind>('secret_signal');
  const [draftSignal, setDraftSignal] = useState('');
  const [draftMeaning, setDraftMeaning] = useState('');
  const [draftExpectedResponse, setDraftExpectedResponse] = useState('');
  const [draftTriggerContext, setDraftTriggerContext] = useState('');
  const [draftSceneCues, setDraftSceneCues] = useState('');
  const [draftOriginQuote, setDraftOriginQuote] = useState('');
  const [draftCooldown, setDraftCooldown] = useState('3');
  const [draftProactive, setDraftProactive] = useState(true);
  const [draftInitiatorIds, setDraftInitiatorIds] = useState<string[]>([]);
  const [draftParticipantIds, setDraftParticipantIds] = useState<string[]>([]);

  // Inline edit Covenant form
  const [editTitle, setEditTitle] = useState('');
  const [editKind, setEditKind] = useState<CovenantKind>('secret_signal');
  const [editSignal, setEditSignal] = useState('');
  const [editMeaning, setEditMeaning] = useState('');
  const [editExpectedResponse, setEditExpectedResponse] = useState('');
  const [editTriggerContext, setEditTriggerContext] = useState('');
  const [editSceneCues, setEditSceneCues] = useState('');
  const [editOriginQuote, setEditOriginQuote] = useState('');
  const [editLifecycle, setEditLifecycle] = useState<ManualCovenantLifecycle | null>(null);
  const [editCooldown, setEditCooldown] = useState('3');
  const [editInitiatorIds, setEditInitiatorIds] = useState<string[]>([]);

  // Participant knowledge inline editor
  const [partEntityId, setPartEntityId] = useState('');
  const [partStatus, setPartStatus] = useState<CovenantKnowledgeStatus>('learned');
  const [partFloor, setPartFloor] = useState('0');
  const [partDetail, setPartDetail] = useState('');

  // Panel 2: Cognitive Stage Live state
  const [stageQuery, setStageQuery] = useState('');
  const [previewingStage, setPreviewingStage] = useState(false);
  const [copiedStage, setCopiedStage] = useState(false);

  // Panel 3: Continuity Sentinel state
  const [sentinelFilter, setSentinelFilter] = useState<'open' | 'all'>('open');

  // Panel 4: Swipe Causal Diff state
  const [selectedDiffFloor, setSelectedDiffFloor] = useState<number | null>(null);
  const [computingDiff, setComputingDiff] = useState(false);
  const [diffReportState, setDiffReportState] = useState<{
    report: SwipeBranchDiffReport;
    branchSignature: string;
  } | null>(null);
  const [expandedSwipeTexts, setExpandedSwipeTexts] = useState<Record<number, boolean>>({});

  const activeBranchSignature = useMemo(() => {
    if (!state.chatId) return '';
    const activeSwipes =
      projectedCovenants && projectedCovenants.chatId === state.chatId
        ? projectedCovenants.activeFloorSwipes
        : null;
    if (activeSwipes && (activeSwipes.length > 0 || state.chronicle.length === 0)) {
      return `${state.chatId}::${activeSwipes
        .map((s) => `${s.floorId}:${s.swipeId}:${s.proseHash ?? ''}`)
        .join('|')}`;
    }
    return `${state.chatId}::chronicle::${state.chronicle
      .map((item) => `${item.floorId}:${item.swipeId}`)
      .join('|')}`;
  }, [state.chatId, projectedCovenants, state.chronicle]);

  const chatIdRef = useRef(state.chatId);
  chatIdRef.current = state.chatId;
  const branchSignatureRef = useRef(activeBranchSignature);
  branchSignatureRef.current = activeBranchSignature;
  const graphRef = useRef(graph);
  graphRef.current = graph;
  const editingTargetRef = useRef(editingTarget);
  editingTargetRef.current = editingTarget;
  const participantEditorTargetRef = useRef(participantEditorTarget);
  participantEditorTargetRef.current = participantEditorTarget;
  const diffRequestIdRef = useRef(0);
  const stagePreviewRequestIdRef = useRef(0);

  const resetCreateForm = () => {
    setDraftTitle('');
    setDraftKind('secret_signal');
    setDraftSignal('');
    setDraftMeaning('');
    setDraftExpectedResponse('');
    setDraftTriggerContext('');
    setDraftSceneCues('');
    setDraftOriginQuote('');
    setDraftCooldown('3');
    setDraftProactive(true);
    setDraftInitiatorIds([]);
    setDraftParticipantIds([]);
  };

  const resetEditForm = () => {
    setEditingTarget(null);
    setEditTitle('');
    setEditKind('secret_signal');
    setEditSignal('');
    setEditMeaning('');
    setEditExpectedResponse('');
    setEditTriggerContext('');
    setEditSceneCues('');
    setEditOriginQuote('');
    setEditLifecycle(null);
    setEditCooldown('3');
    setEditInitiatorIds([]);
  };

  const resetParticipantForm = () => {
    setParticipantEditorTarget(null);
    setPartEntityId('');
    setPartStatus('learned');
    setPartFloor('0');
    setPartDetail('');
  };

  const latestFloorId = useMemo(() => {
    const chronicleFloor = state.chronicle.at(-1)?.floorId;
    const covFloor = projectedCovenants?.activeFloorSwipes.at(-1)?.floorId;
    return chronicleFloor ?? covFloor ?? 0;
  }, [state.chronicle, projectedCovenants?.activeFloorSwipes]);

  // Full reset on chat switch (including create/edit/participant drafts, confirmations & diff)
  useEffect(() => {
    diffRequestIdRef.current += 1;
    stagePreviewRequestIdRef.current += 1;
    setActionError(null);
    setBusyKey(null);
    setCreateOpen(false);
    resetCreateForm();
    setConfirmResetOpen(false);
    setConfirmDeleteId(null);
    resetEditForm();
    resetParticipantForm();
    setExpandedHistoryIds({});
    setStageQuery('');
    setPreviewingStage(false);
    setCopiedStage(false);
    setComputingDiff(false);
    setDiffReportState(null);
    setSelectedDiffFloor(null);
    setExpandedSwipeTexts({});
  }, [state.chatId]);

  // Reset inline editors, confirmations & stale diff on same-chat Swipe / branch switch
  useEffect(() => {
    diffRequestIdRef.current += 1;
    setConfirmResetOpen(false);
    setConfirmDeleteId(null);
    resetEditForm();
    resetParticipantForm();
    setComputingDiff(false);
    setDiffReportState(null);
    setExpandedSwipeTexts({});

    const currentGraph = graphRef.current;
    if (currentGraph && currentGraph.chatId === chatIdRef.current) {
      setDraftInitiatorIds((prev) => {
        const next = prev.filter((id) => currentGraph.entities.has(id));
        return next.length === prev.length ? prev : next;
      });
      setDraftParticipantIds((prev) => {
        const next = prev.filter((id) => currentGraph.entities.has(id));
        return next.length === prev.length ? prev : next;
      });
    }
  }, [activeBranchSignature]);

  const characterEntities = useMemo(() => {
    if (!graph) return [];
    return [...graph.entities.values()]
      .filter((e) => e.kind === 'character')
      .sort((a, b) => b.lastFloor - a.lastFloor || a.name.localeCompare(b.name));
  }, [graph]);

  const allCovenants = useMemo(() => {
    const list = [...(projectedCovenants?.covenants.values() ?? [])];
    const order: Record<CovenantLifecycle, number> = {
      awaiting_response: 0,
      armed: 1,
      dormant: 2,
      answered: 3,
      intercepted: 4,
      missed: 5,
      broken: 6,
      retired: 7,
    };
    list.sort((a, b) => {
      const av = a.vetoed ? 1 : 0;
      const bv = b.vetoed ? 1 : 0;
      if (av !== bv) return av - bv;
      if (order[a.lifecycle] !== order[b.lifecycle]) return order[a.lifecycle] - order[b.lifecycle];
      return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
    });
    return list;
  }, [projectedCovenants]);

  const awaitingCount = useMemo(
    () => allCovenants.filter((c) => !c.vetoed && c.lifecycle === 'awaiting_response').length,
    [allCovenants],
  );

  const filteredCovenants = useMemo(() => {
    if (covenantFilter === 'all') return allCovenants;
    if (covenantFilter === 'awaiting') {
      return allCovenants.filter((c) => !c.vetoed && c.lifecycle === 'awaiting_response');
    }
    if (covenantFilter === 'active') {
      return allCovenants.filter(
        (c) => !c.vetoed && c.lifecycle !== 'retired' && c.lifecycle !== 'broken',
      );
    }
    if (covenantFilter === 'inactive') {
      return allCovenants.filter(
        (c) => !c.vetoed && (c.lifecycle === 'retired' || c.lifecycle === 'broken'),
      );
    }
    return allCovenants.filter((c) => Boolean(c.vetoed));
  }, [allCovenants, covenantFilter]);

  const openAlerts = useMemo(() => alerts.filter((a) => a.resolution === 'open'), [alerts]);

  const sortedAlerts = useMemo(() => {
    const sevOrder: Record<ContinuityAlertSeverity, number> = { high: 0, medium: 1, low: 2 };
    const source = sentinelFilter === 'open' ? openAlerts : alerts;
    return [...source].sort((a, b) => {
      const ao = a.resolution === 'open' ? 0 : 1;
      const bo = b.resolution === 'open' ? 0 : 1;
      if (ao !== bo) return ao - bo;
      if (sevOrder[a.severity] !== sevOrder[b.severity]) {
        return sevOrder[a.severity] - sevOrder[b.severity];
      }
      return b.floorId - a.floorId || b.createdAt - a.createdAt;
    });
  }, [alerts, openAlerts, sentinelFilter]);

  const alertSeverityCounts = useMemo(() => {
    let high = 0;
    let medium = 0;
    let low = 0;
    for (const alert of openAlerts) {
      if (alert.severity === 'high') high += 1;
      else if (alert.severity === 'medium') medium += 1;
      else low += 1;
    }
    return { high, medium, low };
  }, [openAlerts]);

  // Discover floors with multiple Swipes (and other extracted floors) for Swipe Causal Diff
  const swipeFloorCandidates = useMemo(() => {
    const hostChat = getHostContext()?.chat;
    const multiSwipe: Array<{
      floorId: number;
      speaker: string;
      swipeCount: number;
      activeSwipeId: number;
      extracted: boolean;
      preview: string;
    }> = [];
    const otherExtracted: typeof multiSwipe = [];
    const fallbackFloors: typeof multiSwipe = [];

    for (let i = state.chronicle.length - 1; i >= 0; i -= 1) {
      const item = state.chronicle[i];
      const hostMsg = hostChat?.[item.floorId];
      const swipeCount = Math.max(
        hostMsg?.swipes?.length ?? 1,
        item.swipeId + 1,
      );
      const extracted =
        item.status === 'ok' || item.status === 'stale_mvu' || item.status === 'stale_edit';
      const entry = {
        floorId: item.floorId,
        speaker: item.speaker || (item.role === 'user' ? '用户' : '角色'),
        swipeCount,
        activeSwipeId: item.swipeId,
        extracted,
        preview: item.previewText.replace(/\s+/g, ' ').trim().slice(0, 28),
      };
      if (swipeCount > 1) {
        multiSwipe.push(entry);
      } else if (extracted) {
        otherExtracted.push(entry);
      } else {
        fallbackFloors.push(entry);
      }
    }

    return { multiSwipe, otherExtracted, fallbackFloors };
  }, [state.chronicle]);

  // Close dangling inline editors if their target covenant disappears from current projection
  useEffect(() => {
    if (editingTarget && !allCovenants.some((c) => c.id === editingTarget.id)) {
      resetEditForm();
    }
    if (
      participantEditorTarget &&
      !allCovenants.some((c) => c.id === participantEditorTarget.id)
    ) {
      resetParticipantForm();
    }
    if (confirmDeleteId && !allCovenants.some((c) => c.id === confirmDeleteId)) {
      setConfirmDeleteId(null);
    }
  }, [allCovenants, editingTarget, participantEditorTarget, confirmDeleteId]);

  const diffReport =
    diffReportState &&
    diffReportState.branchSignature === activeBranchSignature &&
    diffReportState.report.chatId === state.chatId &&
    (selectedDiffFloor === null || diffReportState.report.floorId === selectedDiffFloor)
      ? diffReportState.report
      : null;

  // Auto-select latest multi-swipe floor (or latest extracted floor)
  useEffect(() => {
    const allIds = new Set(state.chronicle.map((c) => c.floorId));
    if (selectedDiffFloor !== null && allIds.has(selectedDiffFloor)) return;
    const defaultFloor =
      swipeFloorCandidates.multiSwipe[0]?.floorId ??
      swipeFloorCandidates.otherExtracted[0]?.floorId ??
      swipeFloorCandidates.fallbackFloors[0]?.floorId ??
      null;
    setSelectedDiffFloor(defaultFloor);
    setDiffReportState((prev) =>
      prev && prev.report.floorId === defaultFloor ? prev : null,
    );
  }, [state.chronicle, swipeFloorCandidates, selectedDiffFloor]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    const startedChatId = state.chatId;
    const startedBranchSig = activeBranchSignature;
    setBusyKey(key);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      if (
        chatIdRef.current === startedChatId &&
        branchSignatureRef.current === startedBranchSig
      ) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  };

  const toggleDraftInitiator = (entityId: string) => {
    setDraftInitiatorIds((prev) => {
      const exists = prev.includes(entityId);
      const next = exists ? prev.filter((id) => id !== entityId) : [...prev, entityId];
      if (!exists) {
        setDraftParticipantIds((parts) => (parts.includes(entityId) ? parts : [...parts, entityId]));
      }
      return next;
    });
  };

  const toggleDraftParticipant = (entityId: string) => {
    setDraftParticipantIds((prev) => {
      const exists = prev.includes(entityId);
      if (exists) {
        setDraftInitiatorIds((inits) => inits.filter((id) => id !== entityId));
        return prev.filter((id) => id !== entityId);
      }
      return [...prev, entityId];
    });
  };

  const handleCreateCovenant = async (e?: Event) => {
    e?.preventDefault();
    if (!controller.applyCovenantAction) return;
    const title = draftTitle.trim();
    const signal = draftSignal.trim();
    const meaning = draftMeaning.trim();
    if (!title || !signal || !meaning) {
      setActionError('请至少填写「默契标题」、「可观察暗号」与「真实含义」。');
      return;
    }
    const cooldown = Math.max(0, Math.min(50, Math.floor(Number(draftCooldown) || 0)));
    const currentGraph = graphRef.current;
    const validInitIds =
      currentGraph && currentGraph.chatId === state.chatId
        ? draftInitiatorIds.filter((id) => currentGraph.entities.has(id))
        : draftInitiatorIds;
    const validPartIds =
      currentGraph && currentGraph.chatId === state.chatId
        ? draftParticipantIds.filter((id) => currentGraph.entities.has(id))
        : draftParticipantIds;
    const participantIds = [...new Set([...validPartIds, ...validInitIds])];
    const draft: CovenantDraftInput = {
      id: createManualCovenantId(),
      title,
      kind: draftKind,
      signal,
      meaning,
      expectedResponse: draftExpectedResponse.trim() || '按约定自然回应',
      triggerContext: draftTriggerContext.trim() || signal,
      sceneCues: parseCuesInput(draftSceneCues),
      initiatorIds: validInitIds,
      participantIds,
      originQuote: draftOriginQuote.trim() || undefined,
      cooldownFloors: cooldown,
      allowProactiveInitiation: draftProactive,
    };

    const startedChatId = state.chatId;
    await runAction('create-covenant', async () => {
      await controller.applyCovenantAction!({ type: 'create', draft });
      if (chatIdRef.current === startedChatId) {
        resetCreateForm();
        setCreateOpen(false);
      }
    });
  };

  const beginEditCovenant = (record: CovenantRecord) => {
    setEditingTarget({ id: record.id, branchSignature: activeBranchSignature });
    setEditTitle(record.title);
    setEditKind(record.kind);
    setEditSignal(record.signal);
    setEditMeaning(record.meaning);
    setEditExpectedResponse(record.expectedResponse);
    setEditTriggerContext(record.triggerContext);
    setEditSceneCues(record.sceneCues.join('、'));
    setEditOriginQuote(record.originQuote ?? '');
    setEditLifecycle(null);
    setEditCooldown(String(record.cooldownFloors));
    setEditInitiatorIds([...record.initiatorIds]);
  };

  const handleSaveEditCovenant = async (record: CovenantRecord) => {
    if (!controller.applyCovenantAction) return;
    if (
      !editingTarget ||
      editingTarget.id !== record.id ||
      editingTarget.branchSignature !== activeBranchSignature
    ) {
      return;
    }
    const cooldown = Math.max(0, Math.min(50, Math.floor(Number(editCooldown) || 0)));
    const patch: Partial<CovenantRecord> = {
      title: editTitle.trim() || record.title,
      kind: editKind,
      signal: editSignal.trim() || record.signal,
      meaning: editMeaning.trim() || record.meaning,
      expectedResponse: editExpectedResponse.trim() || record.expectedResponse,
      triggerContext: editTriggerContext.trim() || record.triggerContext,
      sceneCues: parseCuesInput(editSceneCues),
      originQuote: editOriginQuote.trim() || undefined,
      cooldownFloors: cooldown,
      initiatorIds: editInitiatorIds,
    };
    if (
      record.lifecycle !== 'awaiting_response' &&
      editLifecycle !== null &&
      editLifecycle !== record.lifecycle
    ) {
      patch.lifecycle = editLifecycle;
    }

    const startedChatId = state.chatId;
    const startedBranchSig = activeBranchSignature;
    await runAction(`edit:${record.id}`, async () => {
      await controller.applyCovenantAction!({ type: 'edit', id: record.id, patch });
      if (
        chatIdRef.current === startedChatId &&
        branchSignatureRef.current === startedBranchSig &&
        editingTargetRef.current?.id === record.id
      ) {
        resetEditForm();
      }
    });
  };

  const handleSafeLifecycleTransition = async (
    record: CovenantRecord,
    lifecycle: 'armed' | 'missed' | 'retired',
  ) => {
    if (!controller.applyCovenantAction) return;
    const startedChatId = state.chatId;
    const startedBranchSig = activeBranchSignature;
    await runAction(`lifecycle:${record.id}`, async () => {
      await controller.applyCovenantAction!({
        type: 'set_lifecycle',
        id: record.id,
        lifecycle,
      });
      if (
        chatIdRef.current === startedChatId &&
        branchSignatureRef.current === startedBranchSig &&
        editingTargetRef.current?.id === record.id
      ) {
        setEditLifecycle(null);
      }
    });
  };

  const openParticipantEditor = (
    record: CovenantRecord,
    existing?: CovenantParticipantKnowledge,
  ) => {
    setParticipantEditorTarget({ id: record.id, branchSignature: activeBranchSignature });
    if (existing) {
      setPartEntityId(existing.entityId);
      setPartStatus(existing.status);
      setPartFloor(String(existing.acquiredAtFloor));
      setPartDetail(existing.detail ?? '');
    } else {
      const existingIds = new Set(record.participants.map((p) => p.entityId));
      const candidate =
        characterEntities.find((e) => !existingIds.has(e.id)) ?? characterEntities[0];
      setPartEntityId(candidate?.id ?? '');
      setPartStatus('learned');
      setPartFloor(String(latestFloorId));
      setPartDetail('');
    }
  };

  const handleSaveParticipant = async (record: CovenantRecord) => {
    if (!controller.applyCovenantAction) return;
    if (
      !participantEditorTarget ||
      participantEditorTarget.id !== record.id ||
      participantEditorTarget.branchSignature !== activeBranchSignature
    ) {
      return;
    }
    if (!partEntityId.trim()) {
      setActionError('请选择要更新认知状态的角色实体。');
      return;
    }
    const floorNum = Math.max(0, Math.floor(Number(partFloor) || 0));
    const participant: CovenantParticipantKnowledge = {
      entityId: partEntityId.trim(),
      status: partStatus,
      acquiredAtFloor: floorNum,
      detail: partDetail.trim() || undefined,
    };
    const startedChatId = state.chatId;
    const startedBranchSig = activeBranchSignature;
    await runAction(`part:${record.id}`, async () => {
      await controller.applyCovenantAction!({
        type: 'upsert_participant',
        id: record.id,
        participant,
      });
      if (
        chatIdRef.current === startedChatId &&
        branchSignatureRef.current === startedBranchSig &&
        participantEditorTargetRef.current?.id === record.id
      ) {
        resetParticipantForm();
      }
    });
  };

  const handlePreviewStage = async () => {
    if (!controller.previewCognitiveStage || previewingStage) return;
    const startedChatId = state.chatId;
    const requestId = ++stagePreviewRequestIdRef.current;
    setPreviewingStage(true);
    setActionError(null);
    try {
      await controller.previewCognitiveStage(stageQuery.trim() || undefined);
    } catch (err) {
      if (
        stagePreviewRequestIdRef.current === requestId &&
        chatIdRef.current === startedChatId
      ) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (stagePreviewRequestIdRef.current === requestId) {
        setPreviewingStage(false);
      }
    }
  };

  const handleCopyStagePrompt = async () => {
    if (!briefing?.promptText) return;
    await copyTextFallback(briefing.promptText);
    setCopiedStage(true);
    window.setTimeout(() => setCopiedStage(false), 1600);
  };

  const handleResolveAlert = (alert: ContinuityAlert, resolution: ContinuityAlertResolution) => {
    if (!controller.resolveContinuityAlert) return;
    void runAction(`alert:${alert.id}`, () =>
      controller.resolveContinuityAlert!(alert.id, resolution),
    );
  };

  const handleComputeSwipeDiff = async () => {
    if (!controller.computeSwipeDiff || selectedDiffFloor === null || computingDiff) return;
    const startedChatId = state.chatId;
    const startedBranchSig = activeBranchSignature;
    const targetFloor = selectedDiffFloor;
    const requestId = ++diffRequestIdRef.current;
    setComputingDiff(true);
    setActionError(null);
    try {
      const report = await controller.computeSwipeDiff(targetFloor);
      if (
        diffRequestIdRef.current === requestId &&
        chatIdRef.current === startedChatId &&
        branchSignatureRef.current === startedBranchSig
      ) {
        setDiffReportState(report ? { report, branchSignature: startedBranchSig } : null);
        setExpandedSwipeTexts({});
      }
    } catch (err) {
      if (
        diffRequestIdRef.current === requestId &&
        chatIdRef.current === startedChatId &&
        branchSignatureRef.current === startedBranchSig
      ) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (diffRequestIdRef.current === requestId) {
        setComputingDiff(false);
      }
    }
  };

  const handleResetCovenants = async () => {
    if (!controller.resetCovenants) return;
    const startedChatId = state.chatId;
    await runAction('reset-covenants', async () => {
      await controller.resetCovenants!();
      if (chatIdRef.current === startedChatId) {
        setConfirmResetOpen(false);
      }
    });
  };

  if (!state.chatId) {
    return (
      <div class="mg-page mg-page--narrow">
        <div class="mg-sim-onboarding">
          <div class="mg-empty-emblem">
            <KeyRound size={24} />
          </div>
          <h2 class="mg-empty-title">请先打开一段对话</h2>
          <p class="mg-empty-desc">
            在 SillyTavern 进入任意角色或群聊对话后，即可管理角色间的私人默契、预览本轮认知舞台、裁决防吃书告警并对比多
            Swipe 世界线分叉。
          </p>
        </div>
      </div>
    );
  }

  const stageBudget = Math.max(1, covSettings.injectTokenBudget || 480);
  const stageTokenPct = briefing ? Math.min(100, Math.round((briefing.estimatedTokens / stageBudget) * 100)) : 0;

  return (
    <div class="mg-page mg-page--narrow">
      {/* Independent status hint when disabled for current chat */}
      {(!state.settings.enabled || !covEnabledForChat) && (
        <div class="mg-alert mg-alert--warning">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '8px' }}>
            <span>
              {!state.settings.enabled
                ? 'ChronoWeave 插件总开关已停用，默契捕获与舞台注入已暂停。'
                : '当前对话已暂停「默契与认知舞台」注入，仍可自由管理已有默契与查看历史世界线差分。'}
            </span>
            <button
              type="button"
              class="mg-btn mg-btn--sm"
              onClick={() => controller.setSimulationTab('policy')}
            >
              <SlidersHorizontal size={13} />
              前往策略配置
            </button>
          </div>
        </div>
      )}

      {/* Top Focused 4-Panel Switcher */}
      <div class="mg-cov-topbar">
        <div class="mg-segment-bar" role="tablist" aria-label="默契与舞台面板切换">
          <button
            type="button"
            role="tab"
            aria-selected={activePanel === 'covenants'}
            class={`mg-segment-pill ${activePanel === 'covenants' ? 'mg-segment-pill--active' : ''}`}
            onClick={() => setActivePanel('covenants')}
          >
            <KeyRound size={14} />
            <span>私人默契</span>
            <span class="mg-mono mg-hint">{allCovenants.length}</span>
            {awaitingCount > 0 && (
              <span class="mg-subnav-count mg-mono mg-subnav-count--loop" title={`${awaitingCount} 条等待回应`}>
                {awaitingCount}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activePanel === 'stage'}
            class={`mg-segment-pill ${activePanel === 'stage' ? 'mg-segment-pill--active' : ''}`}
            onClick={() => setActivePanel('stage')}
          >
            <Radio size={14} />
            <span>认知舞台</span>
            {briefing && (
              <span class="mg-mono mg-hint">{briefing.estimatedTokens}t</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activePanel === 'sentinel'}
            class={`mg-segment-pill ${activePanel === 'sentinel' ? 'mg-segment-pill--active' : ''}`}
            onClick={() => setActivePanel('sentinel')}
          >
            <ShieldAlert size={14} />
            <span>连续性哨兵</span>
            {openAlerts.length > 0 ? (
              <span
                class={`mg-subnav-count mg-mono ${
                  alertSeverityCounts.high > 0
                    ? 'mg-subnav-count--error'
                    : 'mg-subnav-count--warn'
                }`}
              >
                {openAlerts.length}
              </span>
            ) : (
              <span class="mg-mono mg-hint">{alerts.length}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activePanel === 'diff'}
            class={`mg-segment-pill ${activePanel === 'diff' ? 'mg-segment-pill--active' : ''}`}
            onClick={() => setActivePanel('diff')}
          >
            <GitCompareArrows size={14} />
            <span>世界线差分</span>
          </button>
        </div>

        <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
          <span
            class="mg-badge mg-badge--entity"
            title={EPISTEMIC_GUARD_MODE_OPTIONS[covSettings.epistemicGuardMode].desc}
          >
            认知防护：{EPISTEMIC_GUARD_MODE_OPTIONS[covSettings.epistemicGuardMode].label}
          </span>
          <button
            type="button"
            class="mg-btn mg-btn--xs mg-btn--ghost"
            onClick={() => controller.setSimulationTab('policy')}
          >
            <SlidersHorizontal size={12} />
            策略
          </button>
        </div>
      </div>

      {actionError && (
        <div class="mg-alert mg-alert--danger" role="alert">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <div class="mg-row-between" style={{ flex: 1, gap: '8px' }}>
            <span>{actionError}</span>
            <button
              type="button"
              class="mg-icon-btn"
              aria-label="关闭错误提示"
              onClick={() => setActionError(null)}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* ====================================================================
          PANEL 1: LIVING COVENANTS (私人默契)
         ==================================================================== */}
      {activePanel === 'covenants' && (
        <div class="mg-col" style={{ gap: '12px' }}>
          <div class="mg-sim-action-bar">
            <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
              {(
                [
                  { id: 'all', label: `全部 (${allCovenants.length})` },
                  { id: 'awaiting', label: `等待回应 (${awaitingCount})` },
                  { id: 'active', label: '活跃可用' },
                  { id: 'inactive', label: '封存/破裂' },
                  { id: 'vetoed', label: '已否决' },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  class={`mg-chip ${covenantFilter === chip.id ? 'mg-chip--active' : ''}`}
                  onClick={() => setCovenantFilter(chip.id)}
                >
                  {chip.label}
                </button>
              ))}
            </div>

            <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                class={`mg-btn mg-btn--sm ${createOpen ? 'mg-btn--primary' : 'mg-btn--accent'}`}
                onClick={() => setCreateOpen((v) => !v)}
              >
                {createOpen ? <X size={13} /> : <Plus size={13} />}
                {createOpen ? '收起表单' : '+ 缔结新默契'}
              </button>

              <button
                type="button"
                class="mg-btn mg-btn--sm mg-btn--ghost"
                disabled={busyKey === 'reset-covenants'}
                onClick={() => setConfirmResetOpen((v) => !v)}
              >
                <Trash2 size={13} />
                清空本对话默契覆盖
              </button>
            </div>
          </div>

          {confirmResetOpen && (
            <div
              class="mg-card mg-row-between"
              style={{ padding: '12px 14px', flexWrap: 'wrap', gap: '10px' }}
            >
              <span>
                清空当前对话的全部手动默契创建、修改、锁定、知情状态调整与哨兵裁决覆盖？（不影响楼层已抽取的原始图谱记忆）
              </span>
              <div class="mg-row" style={{ gap: '8px' }}>
                <button
                  type="button"
                  class="mg-btn mg-btn--sm mg-btn--danger"
                  disabled={busyKey === 'reset-covenants'}
                  onClick={() => void handleResetCovenants()}
                >
                  {busyKey === 'reset-covenants' ? (
                    <Loader2 size={12} class="mg-spin" />
                  ) : (
                    <Trash2 size={12} />
                  )}
                  确认清空覆盖
                </button>
                <button
                  type="button"
                  class="mg-btn mg-btn--sm mg-btn--ghost"
                  onClick={() => setConfirmResetOpen(false)}
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {/* Create New Covenant Form */}
          {createOpen && (
            <form class="mg-card mg-cov-create-panel" onSubmit={handleCreateCovenant}>
              <div class="mg-row-between" style={{ marginBottom: '12px', gap: '8px' }}>
                <div>
                  <div class="mg-serif" style={{ fontSize: '15px', fontWeight: 700 }}>
                    缔结新私人默契
                  </div>
                  <div class="mg-hint">
                    写下角色之间的专属暗号、仪式或禁忌；之后在契合场景下角色可自主发起，并按角色认知边界判断是否知情。
                  </div>
                </div>
                <button
                  type="button"
                  class="mg-icon-btn"
                  aria-label="收起新建表单"
                  onClick={() => setCreateOpen(false)}
                >
                  <X size={14} />
                </button>
              </div>

              <div class="mg-form-grid">
                <div class="mg-field">
                  <label class="mg-label">默契标题 *</label>
                  <input
                    type="text"
                    class="mg-input"
                    placeholder="如：三声敲杯暗语"
                    value={draftTitle}
                    onInput={(e) => setDraftTitle((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="mg-field">
                  <label class="mg-label">默契类型</label>
                  <select
                    class="mg-select"
                    value={draftKind}
                    onChange={(e) =>
                      setDraftKind((e.target as HTMLSelectElement).value as CovenantKind)
                    }
                  >
                    {COVENANT_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {COVENANT_KIND_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </div>

                <div class="mg-field">
                  <label class="mg-label">可观察暗号 / 触发行为 *</label>
                  <input
                    type="text"
                    class="mg-input"
                    placeholder="如：用指节轻叩茶杯边缘三下"
                    value={draftSignal}
                    onInput={(e) => setDraftSignal((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="mg-field">
                  <label class="mg-label">预期回应</label>
                  <input
                    type="text"
                    class="mg-input"
                    placeholder="如：反手将茶杯转半圈并借故离席"
                    value={draftExpectedResponse}
                    onInput={(e) =>
                      setDraftExpectedResponse((e.target as HTMLInputElement).value)
                    }
                  />
                </div>

                <div class="mg-field mg-form-span-2">
                  <label class="mg-label">真实含义 *</label>
                  <input
                    type="text"
                    class="mg-input"
                    placeholder="如：示意席间有眼线，需要立刻脱身"
                    value={draftMeaning}
                    onInput={(e) => setDraftMeaning((e.target as HTMLInputElement).value)}
                  />
                </div>

                <div class="mg-field mg-form-span-2">
                  <label class="mg-label">适用情境 / 触发语境</label>
                  <input
                    type="text"
                    class="mg-input"
                    placeholder="如：宴会、客栈大堂或被外人监听时"
                    value={draftTriggerContext}
                    onInput={(e) =>
                      setDraftTriggerContext((e.target as HTMLInputElement).value)
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">场景线索词（逗号或顿号分隔）</label>
                  <input
                    type="text"
                    class="mg-input"
                    placeholder="如：茶杯、酒宴、试探、危机"
                    value={draftSceneCues}
                    onInput={(e) => setDraftSceneCues((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="mg-field">
                  <label class="mg-label">冷却楼层数</label>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    class="mg-input mg-mono"
                    value={draftCooldown}
                    onInput={(e) => setDraftCooldown((e.target as HTMLInputElement).value)}
                  />
                </div>

                <div class="mg-field mg-form-span-2">
                  <label class="mg-label">缔结原话（可选）</label>
                  <input
                    type="text"
                    class="mg-input"
                    placeholder="如：“下次听见我敲三下杯沿，就别再往下说了。”"
                    value={draftOriginQuote}
                    onInput={(e) => setDraftOriginQuote((e.target as HTMLInputElement).value)}
                  />
                </div>
              </div>

              {/* Character Picker for Initiators & Originators */}
              <div class="mg-col" style={{ gap: '10px', marginTop: '12px' }}>
                <div class="mg-field">
                  <label class="mg-label">
                    <span>可主动发起的角色（自动加入知情名单）</span>
                    <span class="mg-hint mg-mono">已选 {draftInitiatorIds.length}</span>
                  </label>
                  {characterEntities.length === 0 ? (
                    <span class="mg-hint">
                      当前图谱尚无人物实体，创建后可随时在卡片中补录角色认知。
                    </span>
                  ) : (
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      {characterEntities.map((ent) => {
                        const selected = draftInitiatorIds.includes(ent.id);
                        return (
                          <button
                            key={`init-${ent.id}`}
                            type="button"
                            class={`mg-chip ${selected ? 'mg-chip--event-active' : ''}`}
                            onClick={() => toggleDraftInitiator(ent.id)}
                          >
                            {ent.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {characterEntities.length > 0 && (
                  <div class="mg-field">
                    <label class="mg-label">
                      <span>初始知情参与人（原缔结者）</span>
                      <span class="mg-hint mg-mono">已选 {draftParticipantIds.length}</span>
                    </label>
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      {characterEntities.map((ent) => {
                        const selected = draftParticipantIds.includes(ent.id);
                        return (
                          <button
                            key={`part-${ent.id}`}
                            type="button"
                            class={`mg-chip ${selected ? 'mg-chip--active' : ''}`}
                            onClick={() => toggleDraftParticipant(ent.id)}
                          >
                            {ent.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div class="mg-row-between" style={{ paddingTop: '4px' }}>
                  <div>
                    <div class="mg-label">允许角色主动发起此默契</div>
                    <div class="mg-hint">关闭后仅在玩家或剧情主动触发时响应，不会主动发起。</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draftProactive}
                    class={`mg-switch ${draftProactive ? 'mg-switch--on' : ''}`}
                    onClick={() => setDraftProactive((v) => !v)}
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>
              </div>

              <div
                class="mg-row"
                style={{ justifyContent: 'flex-end', gap: '8px', marginTop: '14px' }}
              >
                <button
                  type="button"
                  class="mg-btn mg-btn--sm"
                  onClick={() => {
                    resetCreateForm();
                    setCreateOpen(false);
                  }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  class="mg-btn mg-btn--sm mg-btn--primary"
                  disabled={busyKey === 'create-covenant'}
                >
                  {busyKey === 'create-covenant' ? (
                    <Loader2 size={13} class="mg-spin" />
                  ) : (
                    <Sparkles size={13} />
                  )}
                  缔结默契
                </button>
              </div>
            </form>
          )}

          {/* Covenants Cards or Empty State */}
          {filteredCovenants.length === 0 ? (
            <div class="mg-card mg-cov-empty">
              <div class="mg-empty-emblem">
                <KeyRound size={24} />
              </div>
              <h3 class="mg-empty-title" style={{ fontSize: '16px' }}>
                {allCovenants.length === 0 ? '尚无私人默契记录' : '当前筛选下没有匹配的默契'}
              </h3>
              <p class="mg-empty-desc" style={{ maxWidth: '480px' }}>
                {allCovenants.length === 0
                  ? '可在「记忆星图」选中任意事件节点点击「缔结为私人默契」，点击上方「+ 缔结新默契」手动录入，或在对话中自然约定暗号，由副模型在抽取记忆时自动捕获。'
                  : '切换上方筛选胶囊查看其他状态的默契记录。'}
              </p>
              {allCovenants.length === 0 && (
                <div class="mg-empty-actions">
                  <button
                    type="button"
                    class="mg-btn mg-btn--accent"
                    onClick={() => setCreateOpen(true)}
                  >
                    <Plus size={14} />
                    + 缔结新默契
                  </button>
                  <button
                    type="button"
                    class="mg-btn"
                    onClick={() => {
                      controller.setActiveDomain('memory');
                      controller.setMemoryTab('atlas');
                    }}
                  >
                    <Compass size={14} />
                    前往记忆星图
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div class="mg-cov-grid">
              {filteredCovenants.map((record) => {
                const isEditing =
                  editingTarget?.id === record.id &&
                  editingTarget.branchSignature === activeBranchSignature;
                const isPartEditing =
                  participantEditorTarget?.id === record.id &&
                  participantEditorTarget.branchSignature === activeBranchSignature;
                const isHistoryOpen = Boolean(expandedHistoryIds[record.id]);
                const isBusy = busyKey !== null && busyKey.endsWith(record.id);
                const isAwaiting = !record.vetoed && record.lifecycle === 'awaiting_response';
                const isRetired = record.lifecycle === 'retired';
                const pending = record.pendingOffer;
                const deadlineFloor = pending
                  ? pending.offeredAtFloor + pending.expiresAfterFloors
                  : 0;
                const remainingFloors = pending ? Math.max(0, deadlineFloor - latestFloorId) : 0;

                return (
                  <article
                    key={record.id}
                    class={`mg-card mg-cov-card ${isAwaiting ? 'mg-cov-card--awaiting' : ''} ${
                      record.vetoed ? 'mg-cov-card--vetoed' : ''
                    }`}
                  >
                    {/* Card Header */}
                    <div class="mg-cov-card-head">
                      <div class="mg-col" style={{ gap: '6px', minWidth: 0, flex: 1 }}>
                        <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                          <strong class="mg-serif mg-sim-card-title">{record.title}</strong>
                          <span class="mg-badge mg-badge--entity">
                            {COVENANT_KIND_LABELS[record.kind]}
                          </span>
                          <span class={`mg-badge ${getLifecycleBadgeClass(record.lifecycle)}`}>
                            {COVENANT_LIFECYCLE_LABELS[record.lifecycle]}
                          </span>
                          {record.locked && (
                            <span class="mg-badge mg-badge--loop">
                              <Lock size={10} />
                              已锁定
                            </span>
                          )}
                          {record.vetoed && (
                            <span class="mg-badge mg-badge--danger">已否决</span>
                          )}
                        </div>
                        <div class="mg-row mg-hint mg-mono" style={{ gap: '10px', flexWrap: 'wrap' }}>
                          <span>冷却 {record.cooldownFloors} 楼</span>
                          {record.lastTriggeredFloor !== undefined && (
                            <span>最近触发 #{record.lastTriggeredFloor}</span>
                          )}
                          {record.source && <span>来源 #{record.source.floorId}</span>}
                        </div>
                      </div>
                    </div>

                    {/* Pending Offer Live Countdown Highlight */}
                    {pending && !record.vetoed && (
                      <div class="mg-cov-pending-banner">
                        <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                          <span class="mg-row" style={{ gap: '6px', fontWeight: 600 }}>
                            <span class="mg-pulse-dot" />
                            <span>
                              {resolveEntityName(graph, pending.offeredByEntityId)} 于 #
                              {pending.offeredAtFloor} 发出暗号「{pending.signalText}」
                            </span>
                          </span>
                          <span class="mg-badge mg-badge--event mg-mono">
                            <Clock size={10} />
                            {remainingFloors > 0
                              ? `剩余 ${remainingFloors} 楼（#${deadlineFloor} 过期）`
                              : `即将过期（#${deadlineFloor}）`}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Body or Inline Edit Form */}
                    {isEditing ? (
                      <fieldset
                        disabled={isBusy}
                        class="mg-sim-inline-editor"
                        style={{ border: 0, margin: 0, minWidth: 0 }}
                      >
                        <div class="mg-form-grid">
                          <div class="mg-field">
                            <label class="mg-label">标题</label>
                            <input
                              type="text"
                              class="mg-input"
                              value={editTitle}
                              onInput={(e) => setEditTitle((e.target as HTMLInputElement).value)}
                            />
                          </div>
                          <div class="mg-field">
                            <label class="mg-label">类型</label>
                            <select
                              class="mg-select"
                              value={editKind}
                              onChange={(e) =>
                                setEditKind((e.target as HTMLSelectElement).value as CovenantKind)
                              }
                            >
                              {COVENANT_KINDS.map((k) => (
                                <option key={k} value={k}>
                                  {COVENANT_KIND_LABELS[k]}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div class="mg-field">
                            <label class="mg-label">生命周期</label>
                            {record.lifecycle === 'awaiting_response' ? (
                              <div class="mg-col" style={{ gap: '6px' }}>
                                <div
                                  class="mg-row"
                                  style={{ gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}
                                >
                                  <span
                                    class={`mg-badge ${getLifecycleBadgeClass('awaiting_response')}`}
                                  >
                                    {COVENANT_LIFECYCLE_LABELS.awaiting_response}
                                  </span>
                                  <span class="mg-hint">由暗号发起自动进入，不支持手动切入</span>
                                </div>
                                <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                                  <button
                                    type="button"
                                    class="mg-btn mg-btn--xs"
                                    disabled={isBusy}
                                    onClick={() =>
                                      void handleSafeLifecycleTransition(record, 'missed')
                                    }
                                  >
                                    标记为已错过
                                  </button>
                                  <button
                                    type="button"
                                    class="mg-btn mg-btn--xs"
                                    disabled={isBusy}
                                    onClick={() =>
                                      void handleSafeLifecycleTransition(record, 'retired')
                                    }
                                  >
                                    <Archive size={11} />
                                    封存
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <select
                                class="mg-select"
                                value={editLifecycle ?? record.lifecycle}
                                onChange={(e) =>
                                  setEditLifecycle(
                                    (e.target as HTMLSelectElement)
                                      .value as ManualCovenantLifecycle,
                                  )
                                }
                              >
                                {MANUAL_COVENANT_LIFECYCLES.map((lc) => (
                                  <option key={lc} value={lc}>
                                    {COVENANT_LIFECYCLE_LABELS[lc]}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                          <div class="mg-field">
                            <label class="mg-label">冷却楼层</label>
                            <input
                              type="number"
                              min={0}
                              max={50}
                              class="mg-input mg-mono"
                              value={editCooldown}
                              onInput={(e) =>
                                setEditCooldown((e.target as HTMLInputElement).value)
                              }
                            />
                          </div>
                        </div>

                        <div class="mg-field">
                          <label class="mg-label">可观察暗号</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={editSignal}
                            onInput={(e) => setEditSignal((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">真实含义</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={editMeaning}
                            onInput={(e) => setEditMeaning((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">预期回应</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={editExpectedResponse}
                            onInput={(e) =>
                              setEditExpectedResponse((e.target as HTMLInputElement).value)
                            }
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">适用情境</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={editTriggerContext}
                            onInput={(e) =>
                              setEditTriggerContext((e.target as HTMLInputElement).value)
                            }
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">场景线索词（逗号/顿号分隔）</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={editSceneCues}
                            onInput={(e) =>
                              setEditSceneCues((e.target as HTMLInputElement).value)
                            }
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">缔结原话</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={editOriginQuote}
                            onInput={(e) =>
                              setEditOriginQuote((e.target as HTMLInputElement).value)
                            }
                          />
                        </div>
                        {characterEntities.length > 0 && (
                          <div class="mg-field">
                            <label class="mg-label">可主动发起人</label>
                            <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                              {characterEntities.map((ent) => {
                                const selected = editInitiatorIds.includes(ent.id);
                                return (
                                  <button
                                    key={`edit-init-${ent.id}`}
                                    type="button"
                                    class={`mg-chip ${selected ? 'mg-chip--event-active' : ''}`}
                                    onClick={() =>
                                      setEditInitiatorIds((prev) =>
                                        prev.includes(ent.id)
                                          ? prev.filter((id) => id !== ent.id)
                                          : [...prev, ent.id],
                                      )
                                    }
                                  >
                                    {ent.name}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                        <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '6px' }}>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            onClick={resetEditForm}
                          >
                            <X size={12} />
                            取消
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--primary"
                            disabled={isBusy}
                            onClick={() => void handleSaveEditCovenant(record)}
                          >
                            <Save size={12} />
                            保存
                          </button>
                        </div>
                      </fieldset>
                    ) : (
                      <div class="mg-cov-card-body">
                        <div class="mg-cov-signal-box">
                          <span class="mg-cov-signal-tag">暗号</span>
                          <span class="mg-serif">{record.signal}</span>
                        </div>

                        <div class="mg-cov-kv-list">
                          <div class="mg-sim-kv">
                            <span class="mg-sim-kv-label">真实含义</span>
                            <span class="mg-sim-kv-val">{record.meaning}</span>
                          </div>
                          <div class="mg-sim-kv">
                            <span class="mg-sim-kv-label">预期回应</span>
                            <span class="mg-sim-kv-val">{record.expectedResponse}</span>
                          </div>
                          <div class="mg-sim-kv">
                            <span class="mg-sim-kv-label">适用情境</span>
                            <span class="mg-sim-kv-val">{record.triggerContext}</span>
                          </div>
                        </div>

                        {record.sceneCues.length > 0 && (
                          <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                            {record.sceneCues.map((cue, idx) => (
                              <span key={`${cue}-${idx}`} class="mg-tag-pill">
                                {cue}
                              </span>
                            ))}
                          </div>
                        )}

                        {record.originQuote && (
                          <div class="mg-quote-block" style={{ padding: '6px 10px', fontSize: '12px' }}>
                            “{record.originQuote}”
                          </div>
                        )}
                      </div>
                    )}

                    {/* Per-Character Cognitive Knowledge Strip */}
                    <div class="mg-cov-section">
                      <div class="mg-row-between" style={{ gap: '6px', marginBottom: '6px' }}>
                        <span class="mg-sim-kv-label mg-row" style={{ gap: '4px' }}>
                          <Users size={11} />
                          角色认知来源（{record.participants.length}）
                        </span>
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--ghost"
                          disabled={isBusy}
                          onClick={() =>
                            isPartEditing
                              ? resetParticipantForm()
                              : openParticipantEditor(record)
                          }
                        >
                          <UserPlus size={11} />
                          {isPartEditing ? '收起' : '增改角色认知'}
                        </button>
                      </div>

                      <div class="mg-cov-participants">
                        {record.participants.length === 0 ? (
                          <span class="mg-hint">尚未记录知情角色，点击右上角添加。</span>
                        ) : (
                          record.participants.map((p) => {
                            const isInitiator = record.initiatorIds.includes(p.entityId);
                            return (
                              <button
                                key={`${record.id}:${p.entityId}`}
                                type="button"
                                class={`mg-cov-person-pill mg-cov-person-pill--${p.status}`}
                                title={`${resolveEntityName(graph, p.entityId)} · ${COVENANT_KNOWLEDGE_LABELS[p.status]} @f${p.acquiredAtFloor}${p.detail ? ` — ${p.detail}` : ''}（点击编辑）`}
                                onClick={() => openParticipantEditor(record, p)}
                              >
                                <span class="mg-cov-person-name">
                                  {resolveEntityName(graph, p.entityId)}
                                </span>
                                <span class="mg-cov-person-status">
                                  {COVENANT_KNOWLEDGE_LABELS[p.status]}
                                </span>
                                <span class="mg-mono mg-cov-person-floor">
                                  @f{p.acquiredAtFloor}
                                </span>
                                {isInitiator && (
                                  <span class="mg-cov-person-init" title="可主动发起">
                                    发
                                  </span>
                                )}
                              </button>
                            );
                          })
                        )}
                      </div>

                      {isPartEditing && (
                        <div class="mg-sim-inline-editor" style={{ marginTop: '8px' }}>
                          <div class="mg-form-grid">
                            <div class="mg-field">
                              <label class="mg-label">角色</label>
                              {characterEntities.length > 0 || record.participants.length > 0 ? (
                                <select
                                  class="mg-select"
                                  value={partEntityId}
                                  onChange={(e) =>
                                    setPartEntityId((e.target as HTMLSelectElement).value)
                                  }
                                >
                                  <option value="">选择角色…</option>
                                  {characterEntities.map((ent) => (
                                    <option key={ent.id} value={ent.id}>
                                      {ent.name}
                                    </option>
                                  ))}
                                  {record.participants
                                    .filter(
                                      (p) => !characterEntities.some((e) => e.id === p.entityId),
                                    )
                                    .map((p) => (
                                      <option key={p.entityId} value={p.entityId}>
                                        {resolveEntityName(graph, p.entityId)}
                                      </option>
                                    ))}
                                </select>
                              ) : (
                                <input
                                  type="text"
                                  class="mg-input"
                                  placeholder="输入角色实体 ID…"
                                  value={partEntityId}
                                  onInput={(e) =>
                                    setPartEntityId((e.target as HTMLInputElement).value)
                                  }
                                />
                              )}
                            </div>

                            <div class="mg-field">
                              <label class="mg-label">知情状态</label>
                              <select
                                class="mg-select"
                                value={partStatus}
                                onChange={(e) =>
                                  setPartStatus(
                                    (e.target as HTMLSelectElement)
                                      .value as CovenantKnowledgeStatus,
                                  )
                                }
                              >
                                {COVENANT_KNOWLEDGE_STATUSES.map((st) => (
                                  <option key={st} value={st}>
                                    {COVENANT_KNOWLEDGE_LABELS[st]}
                                  </option>
                                ))}
                              </select>
                            </div>

                            <div class="mg-field">
                              <label class="mg-label">获知楼层</label>
                              <input
                                type="number"
                                min={0}
                                class="mg-input mg-mono"
                                value={partFloor}
                                onInput={(e) =>
                                  setPartFloor((e.target as HTMLInputElement).value)
                                }
                              />
                            </div>
                            <div class="mg-field">
                              <label class="mg-label">备注（可选）</label>
                              <input
                                type="text"
                                class="mg-input"
                                placeholder="如：门外偷听习得"
                                value={partDetail}
                                onInput={(e) =>
                                  setPartDetail((e.target as HTMLInputElement).value)
                                }
                              />
                            </div>
                          </div>

                          <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '6px' }}>
                            <button
                              type="button"
                              class="mg-btn mg-btn--xs"
                              onClick={resetParticipantForm}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              class="mg-btn mg-btn--xs mg-btn--primary"
                              disabled={!partEntityId.trim() || isBusy}
                              onClick={() => void handleSaveParticipant(record)}
                            >
                              <Check size={12} />
                              保存认知状态
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Expandable Interaction History Track */}
                    <div class="mg-cov-section">
                      <button
                        type="button"
                        class="mg-cov-history-toggle"
                        aria-expanded={isHistoryOpen}
                        onClick={() =>
                          setExpandedHistoryIds((prev) => ({
                            ...prev,
                            [record.id]: !prev[record.id],
                          }))
                        }
                      >
                        <span class="mg-row" style={{ gap: '5px' }}>
                          <History size={12} />
                          <span>历史互动轨（{record.history.length}）</span>
                        </span>
                        {isHistoryOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      </button>

                      {isHistoryOpen && (
                        <div class="mg-cov-history-list">
                          {record.history.length === 0 ? (
                            <span class="mg-hint">尚无触发或互动记录。</span>
                          ) : (
                            [...record.history].reverse().map((entry) => (
                              <div key={entry.id} class="mg-cov-history-item">
                                <div class="mg-row-between" style={{ gap: '6px', flexWrap: 'wrap' }}>
                                  <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                                    <span class="mg-badge mg-badge--loop">
                                      {COVENANT_OUTCOME_LABELS[entry.outcome]}
                                    </span>
                                    {entry.actorId && (
                                      <span style={{ fontSize: '12px', fontWeight: 500 }}>
                                        {resolveEntityName(graph, entry.actorId)}
                                        {entry.responderId && entry.responderId !== entry.actorId
                                          ? ` → ${resolveEntityName(graph, entry.responderId)}`
                                          : ''}
                                      </span>
                                    )}
                                  </div>
                                  <button
                                    type="button"
                                    class="mg-badge mg-mono"
                                    title="跳转至该楼层"
                                    onClick={() => controller.jumpToFloor(entry.floorId)}
                                  >
                                    #{entry.floorId} · Swipe #{entry.swipeId}
                                    <ExternalLink size={9} />
                                  </button>
                                </div>
                                {entry.note && (
                                  <div class="mg-hint" style={{ color: 'var(--mg-ink-secondary)' }}>
                                    {entry.note}
                                  </div>
                                )}
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </div>

                    {/* Quick Controls Footer */}
                    <div class="mg-sim-card-footer">
                      <label class="mg-cov-proactive-toggle">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={record.allowProactiveInitiation}
                          disabled={isBusy}
                          class={`mg-switch mg-switch--sm ${
                            record.allowProactiveInitiation ? 'mg-switch--on' : ''
                          }`}
                          onClick={() =>
                            controller.applyCovenantAction &&
                            void runAction(`proactive:${record.id}`, () =>
                              controller.applyCovenantAction!({
                                type: 'toggle_proactive',
                                id: record.id,
                                enabled: !record.allowProactiveInitiation,
                              }),
                            )
                          }
                        >
                          <span class="mg-switch-thumb" />
                        </button>
                        <span class="mg-hint">允许角色主动发起</span>
                      </label>

                      <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          class={`mg-btn mg-btn--xs ${record.locked ? 'mg-btn--xray' : ''}`}
                          disabled={isBusy}
                          title={record.locked ? '点击解除锁定' : '锁定后后续抽取不会覆写此默契'}
                          onClick={() =>
                            controller.applyCovenantAction &&
                            void runAction(`lock:${record.id}`, () =>
                              controller.applyCovenantAction!({
                                type: 'lock',
                                id: record.id,
                                locked: !record.locked,
                              }),
                            )
                          }
                        >
                          {record.locked ? <Lock size={11} /> : <Unlock size={11} />}
                          {record.locked ? '解锁' : '锁定'}
                        </button>

                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          onClick={() =>
                            controller.applyCovenantAction &&
                            void runAction(`veto:${record.id}`, () =>
                              controller.applyCovenantAction!({
                                type: 'veto',
                                id: record.id,
                                vetoed: !record.vetoed,
                              }),
                            )
                          }
                        >
                          {record.vetoed ? <RotateCcw size={11} /> : <Ban size={11} />}
                          {record.vetoed ? '恢复' : '否决'}
                        </button>

                        {isAwaiting && (
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            title="结束等待回应状态并记为已错过"
                            onClick={() => void handleSafeLifecycleTransition(record, 'missed')}
                          >
                            标记为已错过
                          </button>
                        )}

                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          title={isRetired ? '解除封存并恢复待机' : '暂停封存，不再主动触发'}
                          onClick={() =>
                            void handleSafeLifecycleTransition(
                              record,
                              isRetired ? 'armed' : 'retired',
                            )
                          }
                        >
                          {isRetired ? <ArchiveRestore size={11} /> : <Archive size={11} />}
                          {isRetired ? '解封' : '封存'}
                        </button>

                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          onClick={() =>
                            isEditing
                              ? resetEditForm()
                              : beginEditCovenant(record)
                          }
                        >
                          <Edit3 size={11} />
                          {isEditing ? '收起' : '编辑'}
                        </button>

                        {confirmDeleteId === record.id ? (
                          <>
                            <button
                              type="button"
                              class="mg-btn mg-btn--xs mg-btn--danger"
                              disabled={isBusy}
                              onClick={() => {
                                if (!controller.applyCovenantAction) return;
                                const startedChatId = state.chatId;
                                void runAction(`delete:${record.id}`, async () => {
                                  await controller.applyCovenantAction!({
                                    type: 'delete',
                                    id: record.id,
                                  });
                                  if (chatIdRef.current === startedChatId) {
                                    setConfirmDeleteId((cur) => (cur === record.id ? null : cur));
                                  }
                                });
                              }}
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              class="mg-btn mg-btn--xs mg-btn--ghost"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(record.id)}
                          >
                            <Trash2 size={11} />
                            删除
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ====================================================================
          PANEL 2: COGNITIVE STAGE LIVE (本轮认知舞台预览)
         ==================================================================== */}
      {activePanel === 'stage' && (
        <div class="mg-col" style={{ gap: '12px' }}>
          <div class="mg-card" style={{ padding: '14px 16px' }}>
            <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
              <input
                type="text"
                class="mg-input"
                style={{ flex: '1 1 260px' }}
                placeholder="输入可选测试台词或情境（留空则使用当前对话上下文）…"
                value={stageQuery}
                onInput={(e) => setStageQuery((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handlePreviewStage();
                  }
                }}
              />
              <button
                type="button"
                class="mg-btn mg-btn--accent"
                disabled={previewingStage || !controller.previewCognitiveStage}
                onClick={() => void handlePreviewStage()}
              >
                {previewingStage ? <Loader2 size={14} class="mg-spin" /> : <Radio size={14} />}
                {previewingStage ? '编译舞台中…' : '预览本轮舞台'}
              </button>
            </div>
            <div class="mg-hint" style={{ marginTop: '6px' }}>
              零额外模型调用，即时预览将通过 <code>chronoweave_stage</code> 注入给正文主模型的本轮认知边界、活跃默契契机与伏笔节奏。
            </div>
          </div>

          {!briefing ? (
            <div class="mg-card mg-cov-empty">
              <div class="mg-empty-emblem">
                <Radio size={24} />
              </div>
              <h3 class="mg-empty-title" style={{ fontSize: '16px' }}>
                尚无本轮认知舞台快照
              </h3>
              <p class="mg-empty-desc">
                点击上方「预览本轮舞台」，即可即时查看当前发言者、在场角色认知边界、命中的私人默契契机以及实际注入原文。
              </p>
              <button
                type="button"
                class="mg-btn mg-btn--accent"
                disabled={previewingStage || !controller.previewCognitiveStage}
                onClick={() => void handlePreviewStage()}
              >
                <Radio size={14} />
                立即预览本轮舞台
              </button>
            </div>
          ) : (
            <>
              {/* Stage Overview & Token Bar */}
              <div class="mg-card" style={{ padding: '16px 18px' }}>
                <div class="mg-col" style={{ gap: '12px' }}>
                  <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <div class="mg-row" style={{ gap: '7px', flexWrap: 'wrap' }}>
                      <span class="mg-serif" style={{ fontWeight: 700, fontSize: '15px' }}>
                        舞台态势总览
                      </span>
                      <span class="mg-badge mg-mono">基准 #{briefing.floorId}</span>
                      <span
                        class={`mg-badge ${
                          briefing.perspective.mode === 'character'
                            ? 'mg-badge--tom'
                            : 'mg-badge--entity'
                        }`}
                      >
                        {briefing.perspective.mode === 'character'
                          ? `角色受限视角（${(briefing.perspective.entityIds ?? [])
                              .map((id) => resolveEntityName(graph, id))
                              .join('、') || '已隔离'}）`
                          : `全知视野 · ${EPISTEMIC_GUARD_MODE_OPTIONS[covSettings.epistemicGuardMode].label}`}
                      </span>
                    </div>
                    <span class="mg-badge mg-mono">
                      Token {briefing.estimatedTokens} / {covSettings.injectTokenBudget} ({stageTokenPct}%)
                    </span>
                  </div>

                  {/* Token Occupancy Bar */}
                  <div class="mg-pulse-track" style={{ height: '8px', margin: 0 }}>
                    <div
                      class={`mg-pulse-fill ${stageTokenPct >= 88 ? 'mg-pulse-fill--hot' : ''}`}
                      style={{ width: `${stageTokenPct}%` }}
                    />
                  </div>

                  <div class="mg-stage-meta-grid">
                    <div class="mg-stage-meta-item">
                      <span class="mg-sim-kv-label">当前发言者</span>
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                        <span class="mg-badge mg-badge--event">
                          {briefing.speakerEntityId
                            ? resolveEntityName(graph, briefing.speakerEntityId)
                            : state.draftedSpeakerName || '未锁定 / 自动推断'}
                        </span>
                        {state.draftedSpeakerName && (
                          <span class="mg-hint">群聊指派：{state.draftedSpeakerName}</span>
                        )}
                      </div>
                    </div>

                    <div class="mg-stage-meta-item">
                      <span class="mg-sim-kv-label">
                        在场角色（{briefing.onstageEntityIds.length}）
                      </span>
                      <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                        {briefing.onstageEntityIds.length === 0 ? (
                          <span class="mg-hint">暂无识别到的在场角色</span>
                        ) : (
                          briefing.onstageEntityIds.map((id) => (
                            <span key={id} class="mg-badge mg-badge--entity">
                              {resolveEntityName(graph, id)}
                            </span>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Active Covenant Opportunity Highlight */}
              {briefing.opportunity ? (
                <div class="mg-card mg-stage-opportunity-card">
                  <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <div class="mg-row" style={{ gap: '7px', flexWrap: 'wrap' }}>
                      <span class="mg-badge mg-badge--event">
                        <KeyRound size={11} />
                        {COVENANT_OPPORTUNITY_MODE_LABELS[briefing.opportunity.mode]}
                      </span>
                      <strong class="mg-serif" style={{ fontSize: '15px' }}>
                        {projectedCovenants?.covenants.get(briefing.opportunity.covenantId)?.title ??
                          briefing.opportunity.covenantId}
                      </strong>
                      <span class="mg-badge mg-badge--entity">
                        执行角色：{resolveEntityName(graph, briefing.opportunity.actorId)}
                      </span>
                    </div>
                    <span class="mg-badge mg-badge--loop mg-mono">
                      匹配分 {briefing.opportunity.score.toFixed(2)}
                    </span>
                  </div>
                  <div class="mg-stage-directive">{briefing.opportunity.directiveText}</div>
                </div>
              ) : (
                <div class="mg-alert mg-alert--info">
                  <KeyRound size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <span>
                    本轮未命中待触发或待回应的活跃默契契机（可能处于冷却中、无匹配情境或尚无在场知情角色）。
                  </span>
                </div>
              )}

              {/* 4 Stage Detail Cards */}
              <div class="mg-stage-grid">
                {/* Character Epistemic Lanes */}
                <div class="mg-card" style={{ padding: '14px 16px' }}>
                  <div class="mg-row-between" style={{ marginBottom: '10px' }}>
                    <h3 class="mg-section-heading mg-row" style={{ gap: '6px', margin: 0, fontSize: '14px' }}>
                      <Eye size={14} />
                      在场角色认知边界
                    </h3>
                    <span class="mg-badge mg-mono">{briefing.lanes.length}</span>
                  </div>

                  {briefing.lanes.length === 0 ? (
                    <div class="mg-hint">本轮无须注入额外角色认知边界。</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '8px' }}>
                      {briefing.lanes.map((lane) => (
                        <div key={lane.entityId} class="mg-stage-lane-card">
                          <div class="mg-row-between" style={{ gap: '6px', flexWrap: 'wrap' }}>
                            <strong class="mg-serif">{lane.name}</strong>
                            <div class="mg-row mg-mono" style={{ gap: '5px', fontSize: '11px' }}>
                              <span class="mg-badge mg-badge--entity">已知 {lane.knownEventIds.length}</span>
                              {lane.unawareEventIds.length > 0 && (
                                <span class="mg-badge mg-badge--danger">
                                  未知 {lane.unawareEventIds.length}
                                </span>
                              )}
                              {lane.misbelievedEventIds.length > 0 && (
                                <span class="mg-badge mg-badge--tom">
                                  误信 {lane.misbelievedEventIds.length}
                                </span>
                              )}
                              {lane.concealedEventIds.length > 0 && (
                                <span class="mg-badge mg-badge--loop">
                                  隐瞒 {lane.concealedEventIds.length}
                                </span>
                              )}
                            </div>
                          </div>

                          {lane.unawareEventIds.length > 0 && (
                            <div class="mg-stage-lane-row">
                              <span class="mg-sim-kv-label" style={{ color: 'var(--mg-danger)' }}>
                                未知禁区
                              </span>
                              <div class="mg-col" style={{ gap: '2px', flex: 1 }}>
                                {lane.unawareEventIds.slice(0, 4).map((evId) => (
                                  <span key={evId} style={{ fontSize: '12px' }}>
                                    {summarizeEventAtom(graph, evId)}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {lane.misbelievedEventIds.length > 0 && (
                            <div class="mg-stage-lane-row">
                              <span class="mg-sim-kv-label" style={{ color: 'var(--mg-tom)' }}>
                                误信内容
                              </span>
                              <div class="mg-col" style={{ gap: '2px', flex: 1 }}>
                                {lane.misbelievedEventIds.slice(0, 4).map((evId) => (
                                  <span key={evId} style={{ fontSize: '12px' }}>
                                    {summarizeEventAtom(graph, evId)}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {lane.concealedEventIds.length > 0 && (
                            <div class="mg-stage-lane-row">
                              <span class="mg-sim-kv-label" style={{ color: 'var(--mg-loop)' }}>
                                正在隐瞒
                              </span>
                              <div class="mg-col" style={{ gap: '2px', flex: 1 }}>
                                {lane.concealedEventIds.slice(0, 4).map((evId) => (
                                  <span key={evId} style={{ fontSize: '12px' }}>
                                    {summarizeEventAtom(graph, evId)}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Reconciled Facts */}
                <div class="mg-card" style={{ padding: '14px 16px' }}>
                  <div class="mg-row-between" style={{ marginBottom: '10px' }}>
                    <h3 class="mg-section-heading mg-row" style={{ gap: '6px', margin: 0, fontSize: '14px' }}>
                      <CheckCircle2 size={14} />
                      近期已结案 / 失效校正
                    </h3>
                    <span class="mg-badge mg-mono">{briefing.reconciledFacts.length}</span>
                  </div>

                  {briefing.reconciledFacts.length === 0 ? (
                    <div class="mg-hint">本轮无截断记忆与新楼层之间的结案/失效校正。</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '7px' }}>
                      {briefing.reconciledFacts.map((fact, idx) => (
                        <div key={`${fact.kind}-${idx}`} class="mg-stage-mini-item">
                          <div class="mg-row-between" style={{ gap: '6px' }}>
                            <span
                              class={`mg-badge ${
                                fact.kind === 'resolved_loop'
                                  ? 'mg-badge--success'
                                  : fact.kind === 'broken_loop' || fact.kind === 'contradiction'
                                    ? 'mg-badge--danger'
                                    : 'mg-badge--warning'
                              }`}
                            >
                              {RECONCILED_KIND_LABELS[fact.kind]}
                            </span>
                            <span class="mg-mono mg-hint">#{fact.floorId}</span>
                          </div>
                          <div style={{ fontSize: '12.5px' }}>{fact.summary}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Actionable Loops */}
                <div class="mg-card" style={{ padding: '14px 16px' }}>
                  <div class="mg-row-between" style={{ marginBottom: '10px' }}>
                    <h3 class="mg-section-heading mg-row" style={{ gap: '6px', margin: 0, fontSize: '14px' }}>
                      <Bookmark size={14} />
                      到期 / 临近伏笔
                    </h3>
                    <span class="mg-badge mg-mono">{briefing.actionableLoops.length}</span>
                  </div>

                  {briefing.actionableLoops.length === 0 ? (
                    <div class="mg-hint">当前无临近或到期的未决伏笔。</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '7px' }}>
                      {briefing.actionableLoops.map((loop) => (
                        <div key={loop.loopId} class="mg-stage-mini-item">
                          <div class="mg-row-between" style={{ gap: '6px' }}>
                            <strong style={{ fontSize: '12.5px' }}>{loop.description}</strong>
                            <span class="mg-badge mg-badge--loop mg-mono">
                              {loop.score.toFixed(1)}
                            </span>
                          </div>
                          {loop.triggerCondition && (
                            <div class="mg-hint">触发条件：{loop.triggerCondition}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Relational Trajectories */}
                <div class="mg-card" style={{ padding: '14px 16px' }}>
                  <div class="mg-row-between" style={{ marginBottom: '10px' }}>
                    <h3 class="mg-section-heading mg-row" style={{ gap: '6px', margin: 0, fontSize: '14px' }}>
                      <GitBranch size={14} />
                      关系演化脉络
                    </h3>
                    <span class="mg-badge mg-mono">{briefing.trajectories.length}</span>
                  </div>

                  {briefing.trajectories.length === 0 ? (
                    <div class="mg-hint">当前在场角色间尚无足够多节点的关系轨迹。</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '7px' }}>
                      {briefing.trajectories.map((tr) => (
                        <div key={`${tr.fromId}:${tr.toId}`} class="mg-stage-mini-item">
                          <div class="mg-row" style={{ gap: '6px', marginBottom: '3px' }}>
                            <span class="mg-badge mg-badge--entity">
                              {resolveEntityName(graph, tr.fromId)} →{' '}
                              {resolveEntityName(graph, tr.toId)}
                            </span>
                          </div>
                          <div style={{ fontSize: '12.5px', lineHeight: 1.5 }}>{tr.summary}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Raw chronoweave_stage Prompt Preview */}
              <div class="mg-card" style={{ padding: '16px 18px' }}>
                <div class="mg-row-between" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                  <div class="mg-row" style={{ gap: '7px' }}>
                    <FileCode2 size={15} />
                    <span class="mg-serif" style={{ fontWeight: 700, fontSize: '14.5px' }}>
                      实际注入原文（<code>chronoweave_stage</code>）
                    </span>
                  </div>
                  <button
                    type="button"
                    class="mg-btn mg-btn--xs"
                    disabled={!briefing.promptText}
                    onClick={() => void handleCopyStagePrompt()}
                  >
                    {copiedStage ? <Check size={12} /> : <Copy size={12} />}
                    {copiedStage ? '已复制' : '一键复制'}
                  </button>
                </div>

                {briefing.promptText ? (
                  <pre class="mg-wire-pre">{renderStageLines(briefing.promptText)}</pre>
                ) : (
                  <div class="mg-alert mg-alert--info">
                    <span>
                      {!covEnabledForChat
                        ? '当前对话未开启默契与认知舞台，本次不会向主模型注入文本。'
                        : !covSettings.stageBriefingEnabled
                          ? '「本轮认知舞台简报注入」开关已关闭，可在「推演策略」中重新开启。'
                          : '本轮无需要注入的舞台约束或默契契机，本次零注入。'}
                    </span>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ====================================================================
          PANEL 3: CONTINUITY SENTINEL (防吃书与穿帮哨兵)
         ==================================================================== */}
      {activePanel === 'sentinel' && (
        <div class="mg-col" style={{ gap: '12px' }}>
          <div class="mg-sim-action-bar">
            <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                class={`mg-chip ${sentinelFilter === 'open' ? 'mg-chip--active' : ''}`}
                onClick={() => setSentinelFilter('open')}
              >
                仅待裁决 ({openAlerts.length})
              </button>
              <button
                type="button"
                class={`mg-chip ${sentinelFilter === 'all' ? 'mg-chip--active' : ''}`}
                onClick={() => setSentinelFilter('all')}
              >
                全部告警 ({alerts.length})
              </button>
            </div>

            <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
              <span class="mg-badge mg-badge--danger mg-mono">
                高危 {alertSeverityCounts.high}
              </span>
              <span class="mg-badge mg-badge--warning mg-mono">
                中危 {alertSeverityCounts.medium}
              </span>
              <span class="mg-badge mg-badge--entity mg-mono">
                低危 {alertSeverityCounts.low}
              </span>
            </div>
          </div>

          {!covSettings.continuityAuditEnabled && (
            <div class="mg-alert mg-alert--info">
              <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>
                自动防吃书与穿帮哨兵目前处于关闭状态，可在「推演策略」开启后在每次楼层抽取后自动巡检。
              </span>
            </div>
          )}

          {sortedAlerts.length === 0 ? (
            <div class="mg-card mg-cov-empty">
              <div class="mg-empty-emblem" style={{ color: 'var(--mg-success)' }}>
                <ShieldCheck size={24} />
              </div>
              <h3 class="mg-empty-title" style={{ fontSize: '16px' }}>
                {alerts.length === 0 ? '当前世界线连续性良好' : '所有哨兵告警均已裁决完毕'}
              </h3>
              <p class="mg-empty-desc">
                {alerts.length === 0
                  ? '抽取楼层记忆时，哨兵会在本地毫秒级检测认知越权穿帮、既成事实吃书、默契违约与时间线异常。'
                  : '点击「全部告警」可回溯或修改此前的裁决结果。'}
              </p>
              {alerts.length > 0 && sentinelFilter === 'open' && (
                <button
                  type="button"
                  class="mg-btn mg-btn--sm"
                  onClick={() => setSentinelFilter('all')}
                >
                  查看全部告警 ({alerts.length})
                </button>
              )}
            </div>
          ) : (
            <div class="mg-col" style={{ gap: '10px' }}>
              {sortedAlerts.map((alert) => {
                const isBusy = busyKey === `alert:${alert.id}`;
                const isOpen = alert.resolution === 'open';
                const linkedCovenant = alert.relatedCovenantId
                  ? projectedCovenants?.covenants.get(alert.relatedCovenantId)
                  : undefined;

                return (
                  <article
                    key={alert.id}
                    class={`mg-card mg-sentinel-card mg-sentinel-card--${alert.severity} ${
                      !isOpen ? 'mg-sentinel-card--resolved' : ''
                    }`}
                  >
                    <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                        <span class={`mg-badge ${getSeverityBadgeClass(alert.severity)}`}>
                          {ALERT_SEVERITY_LABELS[alert.severity]}
                        </span>
                        <span class="mg-badge">{ALERT_KIND_LABELS[alert.kind]}</span>
                        <span class={`mg-badge ${getResolutionBadgeClass(alert.resolution)}`}>
                          {ALERT_RESOLUTION_LABELS[alert.resolution]}
                        </span>
                      </div>

                      <button
                        type="button"
                        class="mg-badge mg-mono"
                        title="跳转至 SillyTavern 原对话楼层"
                        onClick={() => controller.jumpToFloor(alert.floorId)}
                      >
                        #{alert.floorId} · Swipe #{alert.swipeId}
                        <ExternalLink size={10} />
                      </button>
                    </div>

                    <div class="mg-col" style={{ gap: '5px' }}>
                      <strong class="mg-serif" style={{ fontSize: '14.5px' }}>
                        {alert.title}
                      </strong>
                      <p class="mg-sim-summary">{alert.summary}</p>
                    </div>

                    {alert.evidence && (
                      <div class="mg-sentinel-evidence">
                        <span class="mg-sim-kv-label">正文证据</span>
                        <span>{alert.evidence}</span>
                      </div>
                    )}

                    {(alert.involvedEntityIds.length > 0 || linkedCovenant) && (
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                        {alert.involvedEntityIds.map((id) => (
                          <span key={id} class="mg-badge mg-badge--entity">
                            {resolveEntityName(graph, id)}
                          </span>
                        ))}
                        {linkedCovenant && (
                          <button
                            type="button"
                            class="mg-badge mg-badge--loop"
                            onClick={() => setActivePanel('covenants')}
                          >
                            <KeyRound size={10} />
                            关联默契：{linkedCovenant.title}
                          </button>
                        )}
                      </div>
                    )}

                    <div class="mg-sim-card-footer">
                      {isOpen ? (
                        <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            onClick={() => handleResolveAlert(alert, 'marked_guess')}
                          >
                            标为角色猜测
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            onClick={() => handleResolveAlert(alert, 'confirmed_retcon')}
                          >
                            确认为新设定
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--primary"
                            disabled={isBusy}
                            onClick={() => handleResolveAlert(alert, 'resolved')}
                          >
                            已手动修正
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--ghost"
                            disabled={isBusy}
                            onClick={() => handleResolveAlert(alert, 'dismissed')}
                          >
                            忽略误报
                          </button>
                        </div>
                      ) : (
                        <div class="mg-row-between" style={{ width: '100%', gap: '8px', flexWrap: 'wrap' }}>
                          <span class="mg-hint">
                            已裁决为「{ALERT_RESOLUTION_LABELS[alert.resolution]}」
                            {alert.resolutionNote ? ` · ${alert.resolutionNote}` : ''}
                          </span>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            onClick={() => handleResolveAlert(alert, 'open')}
                          >
                            <RotateCcw size={11} />
                            恢复为待裁决
                          </button>
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ====================================================================
          PANEL 4: SWIPE CAUSAL DIFF (多 Swipe 世界线差分对比)
         ==================================================================== */}
      {activePanel === 'diff' && (
        <div class="mg-col" style={{ gap: '12px' }}>
          <div class="mg-card" style={{ padding: '14px 16px' }}>
            <div class="mg-row" style={{ gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <div class="mg-field" style={{ flex: '1 1 260px' }}>
                <label class="mg-label">
                  <span>选择要对比的楼层</span>
                  <span class="mg-hint mg-mono">
                    多 Swipe 楼层 {swipeFloorCandidates.multiSwipe.length}
                  </span>
                </label>
                <select
                  class="mg-select"
                  value={selectedDiffFloor !== null ? String(selectedDiffFloor) : ''}
                  disabled={state.chronicle.length === 0}
                  onChange={(e) => {
                    const val = (e.target as HTMLSelectElement).value;
                    const nextFloor = val === '' ? null : Number(val);
                    diffRequestIdRef.current += 1;
                    setSelectedDiffFloor(nextFloor);
                    setComputingDiff(false);
                    setDiffReportState(null);
                    setExpandedSwipeTexts({});
                  }}
                >
                  {state.chronicle.length === 0 && <option value="">暂无剧情楼层</option>}
                  {swipeFloorCandidates.multiSwipe.length > 0 && (
                    <optgroup label="多 Swipe 分叉楼层">
                      {swipeFloorCandidates.multiSwipe.map((item) => (
                        <option key={`multi-${item.floorId}`} value={String(item.floorId)}>
                          #{item.floorId} · {item.speaker}（{item.swipeCount} 个 Swipe）
                          {item.preview ? ` · ${item.preview}` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {swipeFloorCandidates.otherExtracted.length > 0 && (
                    <optgroup label="其他已抽取楼层">
                      {swipeFloorCandidates.otherExtracted.map((item) => (
                        <option key={`ext-${item.floorId}`} value={String(item.floorId)}>
                          #{item.floorId} · {item.speaker}（当前 Swipe #{item.activeSwipeId}）
                          {item.preview ? ` · ${item.preview}` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {swipeFloorCandidates.fallbackFloors.length > 0 && (
                    <optgroup label="其他楼层">
                      {swipeFloorCandidates.fallbackFloors.map((item) => (
                        <option key={`fb-${item.floorId}`} value={String(item.floorId)}>
                          #{item.floorId} · {item.speaker}
                          {item.preview ? ` · ${item.preview}` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>

              <button
                type="button"
                class="mg-btn mg-btn--accent"
                disabled={
                  computingDiff ||
                  selectedDiffFloor === null ||
                  !controller.computeSwipeDiff
                }
                onClick={() => void handleComputeSwipeDiff()}
              >
                {computingDiff ? (
                  <Loader2 size={14} class="mg-spin" />
                ) : (
                  <GitCompareArrows size={14} />
                )}
                {computingDiff ? '对比计算中…' : '生成世界线差分'}
              </button>
            </div>
          </div>

          {!diffReport ? (
            <div class="mg-card mg-cov-empty">
              <div class="mg-empty-emblem">
                <GitCompareArrows size={24} />
              </div>
              <h3 class="mg-empty-title" style={{ fontSize: '16px' }}>
                多 Swipe 世界线因果差分
              </h3>
              <p class="mg-empty-desc" style={{ maxWidth: '480px' }}>
                选择拥有多个重抽分支（Swipe）的楼层并点击「生成世界线差分」，即可在共同前缀下并排对比各分支在既成事实、角色认知差、状态变化、私人默契与世界推演上的分叉。
              </p>
            </div>
          ) : diffReport.branches.length <= 1 ? (
            <div class="mg-card mg-cov-empty">
              <div class="mg-empty-emblem">
                <GitBranch size={24} />
              </div>
              <h3 class="mg-empty-title" style={{ fontSize: '16px' }}>
                第 #{diffReport.floorId} 楼当前仅有 {diffReport.branches.length} 条分支
              </h3>
              <p class="mg-empty-desc" style={{ maxWidth: '460px' }}>
                该楼层尚未产生多个 Swipe。你可以在 SillyTavern 中对该楼层重新生成多个回复（Swipe）并完成记忆抽取后，再回来一键对比各世界线的因果分叉。
              </p>
            </div>
          ) : (
            <div class="mg-col" style={{ gap: '12px' }}>
              {/* Top Divergence Summary Bar */}
              <div class="mg-card" style={{ padding: '14px 16px' }}>
                <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
                  <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <strong class="mg-serif" style={{ fontSize: '15px' }}>
                      第 #{diffReport.floorId} 楼世界线差分
                    </strong>
                    <span class="mg-badge mg-mono">共 {diffReport.branches.length} 个 Swipe</span>
                    {diffReport.activeSwipeId !== undefined && (
                      <span class="mg-badge mg-badge--success mg-mono">
                        当前激活：Swipe #{diffReport.activeSwipeId}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    class="mg-btn mg-btn--xs"
                    onClick={() => controller.jumpToFloor(diffReport.floorId)}
                  >
                    <ExternalLink size={11} />
                    跳转该楼层
                  </button>
                </div>

                <div class="mg-swipe-diff-dims">
                  <span class="mg-sim-kv-label">分叉维度：</span>
                  {SWIPE_DIMENSIONS.map((dim) => {
                    const diverged = diffReport.divergences.includes(dim);
                    return (
                      <span
                        key={dim}
                        class={`mg-badge ${diverged ? 'mg-badge--event' : 'mg-badge--muted'}`}
                      >
                        {SWIPE_DIFF_DIMENSION_LABELS[dim]}
                        {diverged ? ' · 有分叉' : ' · 一致'}
                      </span>
                    );
                  })}
                </div>

                {diffReport.divergences.length === 0 && (
                  <div class="mg-hint" style={{ marginTop: '8px' }}>
                    当前各 Swipe 的已抽取结构化记忆尚无分叉（若部分 Swipe 显示「未抽取」，切换至该
                    Swipe 并抽取记忆后即可看到完整因果差分）。
                  </div>
                )}
              </div>

              {/* Side-by-Side Branch Cards */}
              <div class="mg-swipe-diff-grid">
                {diffReport.branches.map((branch) => {
                  const isActive = branch.swipeId === diffReport.activeSwipeId;
                  const isTextExpanded = Boolean(expandedSwipeTexts[branch.swipeId]);
                  const totalChanges =
                    branch.facts.length +
                    branch.epistemic.length +
                    branch.states.length +
                    branch.covenants.length +
                    branch.simulation.length;

                  return (
                    <section
                      key={branch.swipeId}
                      class={`mg-card mg-swipe-branch-card ${
                        isActive ? 'mg-swipe-branch-card--active' : ''
                      }`}
                    >
                      <div class="mg-row-between" style={{ gap: '6px', flexWrap: 'wrap' }}>
                        <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                          <strong class="mg-serif" style={{ fontSize: '14.5px' }}>
                            Swipe #{branch.swipeId}
                          </strong>
                          {isActive && (
                            <span class="mg-badge mg-badge--success">当前激活分支</span>
                          )}
                        </div>
                        <span
                          class={`mg-badge ${
                            branch.status === 'ok' || branch.status === 'stale_mvu'
                              ? 'mg-badge--entity'
                              : branch.status === 'error'
                                ? 'mg-badge--danger'
                                : 'mg-badge--muted'
                          }`}
                        >
                          {DELTA_STATUS_LABELS[branch.status]}
                        </span>
                      </div>

                      {branch.text && (
                        <div class="mg-swipe-prose-box">
                          <div
                            class={isTextExpanded ? undefined : 'mg-swipe-prose-clamped'}
                          >
                            {branch.text}
                          </div>
                          {branch.text.length > 100 && (
                            <button
                              type="button"
                              class="mg-btn mg-btn--xs mg-btn--ghost"
                              style={{ alignSelf: 'flex-end', marginTop: '2px' }}
                              onClick={() =>
                                setExpandedSwipeTexts((prev) => ({
                                  ...prev,
                                  [branch.swipeId]: !prev[branch.swipeId],
                                }))
                              }
                            >
                              {isTextExpanded ? '收起正文' : '展开正文'}
                            </button>
                          )}
                        </div>
                      )}

                      {totalChanges === 0 ? (
                        <div class="mg-hint" style={{ padding: '6px 0' }}>
                          {branch.status === 'unextracted'
                            ? '此 Swipe 尚未抽取记忆，暂无因果差分数据。'
                            : '相对共同前缀暂无新增或变更条目。'}
                        </div>
                      ) : (
                        <div class="mg-col" style={{ gap: '10px' }}>
                          {/* Facts */}
                          {branch.facts.length > 0 && (
                            <div class="mg-swipe-dim-block">
                              <div class="mg-sim-kv-label">
                                事实变化（{branch.facts.length}）
                              </div>
                              {branch.facts.map((ch: SwipeChange<SwipeFact>) => {
                                const tag = renderChangeTag(ch);
                                const val = ch.after ?? ch.before;
                                return (
                                  <div key={ch.id} class="mg-swipe-change-row">
                                    <span class={`mg-swipe-tag ${tag.cls}`}>{tag.label}</span>
                                    <span class="mg-swipe-change-text">
                                      {val?.atom ?? ch.id}
                                      {val?.openLoop ? ` · 伏笔：${val.openLoop.description}` : ''}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Epistemic */}
                          {branch.epistemic.length > 0 && (
                            <div class="mg-swipe-dim-block">
                              <div class="mg-sim-kv-label">
                                认知差变化（{branch.epistemic.length}）
                              </div>
                              {branch.epistemic.map((ch: SwipeChange<SwipeEdge>) => {
                                const tag = renderChangeTag(ch);
                                const val = ch.after ?? ch.before;
                                return (
                                  <div key={ch.id} class="mg-swipe-change-row">
                                    <span class={`mg-swipe-tag ${tag.cls}`}>{tag.label}</span>
                                    <span class="mg-swipe-change-text">
                                      {val
                                        ? `${resolveEntityName(graph, val.fromId)} [${EDGE_KIND_LABELS[val.kind]}] ${val.label || summarizeEventAtom(graph, val.toId)}`
                                        : ch.id}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* States */}
                          {branch.states.length > 0 && (
                            <div class="mg-swipe-dim-block">
                              <div class="mg-sim-kv-label">
                                状态变化（{branch.states.length}）
                              </div>
                              {branch.states.map((ch: SwipeChange<SwipeEdge>) => {
                                const tag = renderChangeTag(ch);
                                const val = ch.after ?? ch.before;
                                return (
                                  <div key={ch.id} class="mg-swipe-change-row">
                                    <span class={`mg-swipe-tag ${tag.cls}`}>{tag.label}</span>
                                    <span class="mg-swipe-change-text">
                                      {val
                                        ? `${resolveEntityName(graph, val.fromId)} · ${val.label} → ${resolveEntityName(graph, val.toId)}${val.invalidAtFloor !== undefined ? `（#${val.invalidAtFloor} 失效）` : ''}`
                                        : ch.id}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Covenants */}
                          {branch.covenants.length > 0 && (
                            <div class="mg-swipe-dim-block">
                              <div class="mg-sim-kv-label">
                                默契变化（{branch.covenants.length}）
                              </div>
                              {branch.covenants.map((ch: SwipeChange<SwipeCovenant>) => {
                                const tag = renderChangeTag(ch);
                                const after = ch.after;
                                const before = ch.before;
                                return (
                                  <div key={ch.id} class="mg-swipe-change-row">
                                    <span class={`mg-swipe-tag ${tag.cls}`}>{tag.label}</span>
                                    <div class="mg-swipe-change-text">
                                      <div>
                                        <strong>{(after ?? before)?.title ?? ch.id}</strong>{' '}
                                        {before && after && before.lifecycle !== after.lifecycle ? (
                                          <span class="mg-hint">
                                            （{COVENANT_LIFECYCLE_LABELS[before.lifecycle]} →{' '}
                                            {COVENANT_LIFECYCLE_LABELS[after.lifecycle]}）
                                          </span>
                                        ) : after ? (
                                          <span class="mg-hint">
                                            （{COVENANT_LIFECYCLE_LABELS[after.lifecycle]}）
                                          </span>
                                        ) : null}
                                      </div>
                                      {after && after.participants.length > 0 && (
                                        <div class="mg-hint" style={{ fontSize: '11px' }}>
                                          参与人：
                                          {after.participants
                                            .map(
                                              (p) =>
                                                `${resolveEntityName(graph, p.entityId)}(${COVENANT_KNOWLEDGE_LABELS[p.status]})`,
                                            )
                                            .join('、')}
                                        </div>
                                      )}
                                      {after?.lastOutcome && (
                                        <div class="mg-hint" style={{ fontSize: '11px' }}>
                                          最近互动：
                                          {COVENANT_OUTCOME_LABELS[after.lastOutcome.outcome]}
                                          {after.lastOutcome.actorId
                                            ? ` · ${resolveEntityName(graph, after.lastOutcome.actorId)}`
                                            : ''}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Simulation */}
                          {branch.simulation.length > 0 && (
                            <div class="mg-swipe-dim-block">
                              <div class="mg-sim-kv-label">
                                推演变化（{branch.simulation.length}）
                              </div>
                              {branch.simulation.map((ch: SwipeChange<SwipeSimulationItem>) => {
                                const tag = renderChangeTag(ch);
                                const val = ch.after ?? ch.before;
                                return (
                                  <div key={ch.id} class="mg-swipe-change-row">
                                    <span class={`mg-swipe-tag ${tag.cls}`}>{tag.label}</span>
                                    <span class="mg-swipe-change-text">
                                      {val
                                        ? `[${SIM_GROUP_SHORT_LABELS[val.group]}] ${describeSimItem(graph, val)}`
                                        : ch.id}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

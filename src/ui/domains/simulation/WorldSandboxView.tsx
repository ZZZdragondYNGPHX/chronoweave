import {
  AlertTriangle,
  Clock,
  CloudFog,
  Cpu,
  Eye,
  FastForward,
  Loader2,
  Orbit,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  FloorTimeMark,
  MemoGraphController,
  MemoGraphRuntimeState,
  SimulationItem,
  SimulationItemGroup,
  SimulationVisibility,
  TimeSlot,
} from '../../../types';
import {
  SIM_JOB_STAGE_LABELS,
  SIM_MODE_LABELS,
  SIM_SENSITIVITY_OPTIONS,
  SIM_SENSITIVITY_THRESHOLD,
  SIM_VISIBILITY_LABELS,
  TENSION_KIND_LABELS,
} from '../../components/labels';
import { getSimulationRunAvailability, reportControllerError } from '../../runtimeGuards';
import {
  PerspectiveToggle,
  VisibilityBadge,
  formatTimeAdvanceLabel,
  resolveEntityName,
  type SimPerspective,
} from './SimulationEmptyState';

interface WorldSandboxViewProps {
  state: MemoGraphRuntimeState;
  controller: MemoGraphController;
  perspective: SimPerspective;
  onPerspectiveChange: (next: SimPerspective) => void;
  onGoModels: () => void;
}

const TIME_SLOTS: readonly TimeSlot[] = ['晨', '午', '暮', '夜'];

function createSeedId(): string {
  return `seed_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function formatTickTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function WorldSandboxView({
  state,
  controller,
  perspective,
  onPerspectiveChange,
  onGoModels,
}: WorldSandboxViewProps) {
  const sim = state.projectedSimulation;
  const graph = state.projectedGraph;
  const simJob = state.simulationJob;
  const simSettings = state.settings.simulation;

  // Time Leap panel state
  const [leapOpen, setLeapOpen] = useState(false);
  const [leapDays, setLeapDays] = useState<string>('1');
  const [leapSlot, setLeapSlot] = useState<TimeSlot | ''>('');
  const [leapJump, setLeapJump] = useState('');
  const [leapAnchor, setLeapAnchor] = useState('');
  const [leapError, setLeapError] = useState<string | null>(null);
  const [confirmResetSim, setConfirmResetSim] = useState(false);
  const [resettingSim, setResettingSim] = useState(false);

  // Director Seed composer state
  const [seedText, setSeedText] = useState('');
  const [seedVisibility, setSeedVisibility] = useState<SimulationVisibility>('latent');
  const [seedEntityIds, setSeedEntityIds] = useState<string[]>([]);
  const [seedEntityPick, setSeedEntityPick] = useState('');
  const [submittingSeed, setSubmittingSeed] = useState(false);
  const [cancellingSeedId, setCancellingSeedId] = useState<string | null>(null);
  const [seedError, setSeedError] = useState<string | null>(null);

  const chatIdRef = useRef(state.chatId);
  chatIdRef.current = state.chatId;
  const seedTextRef = useRef(seedText);
  seedTextRef.current = seedText;
  const seedEntityIdsRef = useRef(seedEntityIds);
  seedEntityIdsRef.current = seedEntityIds;
  const seedSubmitSeqRef = useRef(0);

  const simAvail = getSimulationRunAvailability(state);
  const timeProgressionEnabled = simSettings.modules.timeProgression;

  useEffect(() => {
    seedSubmitSeqRef.current += 1;
    setSubmittingSeed(false);
    setCancellingSeedId(null);
    setLeapOpen(false);
    setLeapError(null);
    setConfirmResetSim(false);
    setSeedText('');
    setSeedEntityIds([]);
    setSeedEntityPick('');
    setSeedError(null);
  }, [state.chatId]);

  useEffect(() => {
    if (!timeProgressionEnabled || !simAvail.canRunSim) {
      setLeapOpen(false);
    }
  }, [timeProgressionEnabled, simAvail.canRunSim]);

  const effectivePreset = useMemo(() => {
    const id = simSettings.presetId ?? state.settings.activeExtractPresetId;
    if (!id) return null;
    return state.settings.llmPresets.find((p) => p.id === id) ?? null;
  }, [simSettings.presetId, state.settings.activeExtractPresetId, state.settings.llmPresets]);

  const entitiesList = useMemo(() => {
    if (!graph) return [];
    return [...graph.entities.values()].sort(
      (a, b) => b.lastFloor - a.lastFloor || a.name.localeCompare(b.name),
    );
  }, [graph]);

  const threshold = SIM_SENSITIVITY_THRESHOLD[simSettings.sensitivity];
  const sensitivityOption =
    SIM_SENSITIVITY_OPTIONS.find((opt) => opt.id === simSettings.sensitivity) ??
    SIM_SENSITIVITY_OPTIONS[1];

  const latestTick = sim?.ticks.at(-1);
  const latestLlmMode =
    latestTick && (latestTick.mode === 'ripple' || latestTick.mode === 'epoch')
      ? latestTick.mode
      : null;
  const lastLlmFloorId = sim?.tension.lastLlmFloorId;
  const tensionValue = Math.max(
    0,
    Math.min(100, sim?.tension.value ?? state.lastTensionPreview?.tension.value ?? 0),
  );
  const previewIsNewerIdle = Boolean(
    state.lastTensionPreview &&
      state.lastTensionPreview.mode === 'idle' &&
      (!latestTick ||
        state.lastTensionPreview.evaluatedAt >= latestTick.createdAt ||
        (lastLlmFloorId !== undefined && state.lastTensionPreview.floorId > lastLlmFloorId)),
  );
  const previewIsHardCooldownIdle = Boolean(
    previewIsNewerIdle &&
      state.lastTensionPreview?.reasons.some((reason) => reason.kind === 'cooldown'),
  );
  const releasedByLatestTick = Boolean(
    tensionValue === 0 && latestLlmMode && !previewIsNewerIdle,
  );
  const previewIsFresher = Boolean(
    !releasedByLatestTick &&
      state.lastTensionPreview &&
      (!latestTick ||
        state.lastTensionPreview.evaluatedAt >= latestTick.createdAt ||
        previewIsNewerIdle),
  );
  const tensionReasons =
    (releasedByLatestTick
      ? sim?.tension.reasons
      : previewIsFresher
        ? state.lastTensionPreview?.reasons
        : sim?.tension.reasons.length
          ? sim.tension.reasons
          : state.lastTensionPreview?.reasons) ?? [];

  const releasedFloor = releasedByLatestTick ? lastLlmFloorId : undefined;
  const releasedHint =
    releasedByLatestTick && latestLlmMode
      ? `已${releasedFloor !== undefined ? `在 #${releasedFloor} ` : ''}触发「${SIM_MODE_LABELS[latestLlmMode]}」，势能已清零${
          tensionReasons.length > 0 ? '（下方为触发前记录）' : ''
        }`
      : null;

  const sortedSeeds = useMemo(() => {
    const order = { pending: 0, triggered: 1, cancelled: 2 };
    return [...(sim?.directorSeeds ?? [])].sort(
      (a, b) => order[a.status] - order[b.status] || (b.createdAt ?? 0) - (a.createdAt ?? 0),
    );
  }, [sim?.directorSeeds]);

  const recentTicks = useMemo(() => {
    return [...(sim?.ticks ?? [])]
      .reverse()
      .filter((tick) => {
        const hasItems =
          tick.npcAgendas.length > 0 ||
          tick.factionStates.length > 0 ||
          tick.eventClocks.length > 0 ||
          tick.causalBeats.length > 0;
        return Boolean(tick.chronicle || tick.timeAdvance || hasItems || tick.mode !== 'pulse');
      });
  }, [sim?.ticks]);

  const renderedTicks = useMemo(() => {
    const result: Array<{
      tick: (typeof recentTicks)[number];
      visibleItems: Array<{
        group: SimulationItemGroup;
        kind: string;
        item: SimulationItem;
        displayVisibility: SimulationVisibility;
      }>;
      hiddenLatentCount: number;
      floorId: number | undefined;
      timeLabel: string | null;
    }> = [];

    for (const tick of recentTicks) {
      const allItems: Array<{
        group: SimulationItemGroup;
        kind: string;
        item: SimulationItem;
      }> = [
        ...tick.npcAgendas.map((i) => ({
          group: 'npcAgendas' as const,
          kind: '人物',
          item: i,
        })),
        ...tick.factionStates.map((i) => ({
          group: 'factionStates' as const,
          kind: '势力',
          item: i,
        })),
        ...tick.eventClocks.map((i) => ({
          group: 'eventClocks' as const,
          kind: '事件',
          item: i,
        })),
        ...tick.causalBeats.map((i) => ({
          group: 'causalBeats' as const,
          kind: '涟漪',
          item: i,
        })),
      ];
      let hiddenLatentCount = 0;
      const visibleItems: Array<{
        group: SimulationItemGroup;
        kind: string;
        item: SimulationItem;
        displayVisibility: SimulationVisibility;
      }> = [];
      for (const entry of allItems) {
        const projected = sim?.[entry.group].get(entry.item.id);
        if (!projected) continue;
        if (perspective === 'god') {
          visibleItems.push({
            ...entry,
            displayVisibility: projected.visibility,
          });
        } else {
          if (projected.status === 'vetoed') continue;
          if (projected.visibility === 'latent') {
            hiddenLatentCount += 1;
            continue;
          }
          visibleItems.push({
            ...entry,
            displayVisibility: projected.visibility,
          });
        }
      }
      const floorId = tick.sourcePath?.at(-1)?.floorId;
      const timeLabel = formatTimeAdvanceLabel(tick.timeAdvance);
      if (
        visibleItems.length === 0 &&
        !tick.chronicle &&
        !timeLabel &&
        hiddenLatentCount === 0
      ) {
        continue;
      }
      result.push({
        tick,
        visibleItems,
        hiddenLatentCount,
        floorId,
        timeLabel,
      });
    }
    return result;
  }, [recentTicks, sim, perspective]);

  const handleConfirmResetSim = async () => {
    if (!state.chatId || resettingSim) return;
    const startedChatId = state.chatId;
    setResettingSim(true);
    try {
      await controller.resetCurrentChatSimulation();
      if (chatIdRef.current === startedChatId) {
        setConfirmResetSim(false);
      }
    } catch (err) {
      if (
        chatIdRef.current !== startedChatId ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        return;
      }
      reportControllerError(controller, err);
    } finally {
      setResettingSim(false);
    }
  };

  const handleRunRipple = () => {
    if (!simAvail.canRunSim) return;
    void controller.runSimulationStep({ mode: 'ripple' }).catch((err) => {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      reportControllerError(controller, err);
    });
  };

  const handleConfirmLeap = (e?: Event) => {
    e?.preventDefault();
    if (!timeProgressionEnabled) {
      setLeapError('请先在「推演策略」启用时间推进模块后再进行时光跃迁。');
      return;
    }
    if (!simAvail.canRunTimeLeap) {
      setLeapError(simAvail.disabledReason ?? '当前无法运行推演。');
      return;
    }
    const jump = leapJump.trim();
    const anchor = leapAnchor.trim();
    const daysRaw = leapDays.trim();
    const timeAdvance: FloorTimeMark = {};

    if (jump) {
      timeAdvance.jump = jump;
    } else if (daysRaw !== '') {
      if (!/^[1-9]\d*$/.test(daysRaw)) {
        setLeapError('跨越天数请填写正整数，或改填时段 / 自定义跨度。');
        return;
      }
      timeAdvance.days = Number.parseInt(daysRaw, 10);
    }
    if (leapSlot) {
      timeAdvance.slot = leapSlot;
    }
    if (anchor) {
      timeAdvance.anchor = anchor;
    }
    if (!timeAdvance.days && !timeAdvance.slot && !timeAdvance.jump) {
      setLeapError('请至少选择一个跨越天数、目标时段或自定义跨度。');
      return;
    }

    setLeapError(null);
    setLeapOpen(false);
    void controller.runSimulationStep({ mode: 'epoch', timeAdvance }).catch((err) => {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      reportControllerError(controller, err);
    });
  };

  const handleAddSeed = async (e?: Event) => {
    e?.preventDefault();
    const submittedRawText = seedText;
    const instruction = submittedRawText.trim();
    if (!instruction || submittingSeed) return;
    const submittedChatId = state.chatId;
    const submittedEntityIds = [...seedEntityIds];
    const seq = ++seedSubmitSeqRef.current;
    setSubmittingSeed(true);
    setSeedError(null);
    try {
      await controller.applySimulationOverride({
        type: 'addSeed',
        seed: {
          id: createSeedId(),
          instruction,
          status: 'pending',
          involvedEntityIds: submittedEntityIds,
          visibility: seedVisibility,
        },
      });
      if (chatIdRef.current !== submittedChatId || seedSubmitSeqRef.current !== seq) return;
      if (seedTextRef.current === submittedRawText) {
        setSeedText((current) => (current === submittedRawText ? '' : current));
        const currentEntities = seedEntityIdsRef.current;
        if (
          currentEntities.length === submittedEntityIds.length &&
          currentEntities.every((id, idx) => id === submittedEntityIds[idx])
        ) {
          setSeedEntityIds([]);
          setSeedEntityPick('');
        }
      }
    } catch (err) {
      if (chatIdRef.current === submittedChatId && seedSubmitSeqRef.current === seq) {
        setSeedError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seedSubmitSeqRef.current === seq) {
        setSubmittingSeed(false);
      }
    }
  };

  const handleCancelSeed = async (id: string) => {
    const startedChatId = state.chatId;
    setCancellingSeedId(id);
    setSeedError(null);
    try {
      await controller.applySimulationOverride({ type: 'cancelSeed', id });
    } catch (err) {
      if (chatIdRef.current === startedChatId) {
        setSeedError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setCancellingSeedId((current) => (current === id ? null : current));
    }
  };

  const activeCounts = useMemo(() => {
    if (!sim) return { npcs: 0, factions: 0, events: 0, beats: 0 };
    const countActive = (m: Map<string, { status: string }>) =>
      [...m.values()].filter((x) => x.status === 'active').length;
    return {
      npcs: countActive(sim.npcAgendas),
      factions: countActive(sim.factionStates),
      events: countActive(sim.eventClocks),
      beats: countActive(sim.causalBeats),
    };
  }, [sim]);

  return (
    <div class="mg-page mg-page--narrow">
      {!state.settings.enabled && (
        <div class="mg-alert mg-alert--warning">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>ChronoWeave 插件总开关已停用，推演与时光跃迁已禁用。</span>
        </div>
      )}

      {state.settings.enabled && !simAvail.hasAnySimModule && (
        <div class="mg-alert mg-alert--warning">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '8px' }}>
            <span>所有推演子模块均已关闭，无法运行推演。请先开启至少一个模块。</span>
            <button
              type="button"
              class="mg-btn mg-btn--sm"
              onClick={() => controller.setSimulationTab('policy')}
            >
              前往推演策略
            </button>
          </div>
        </div>
      )}

      {!effectivePreset && (
        <div class="mg-alert mg-alert--warning">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '8px' }}>
            <span>尚未配置可用的副模型渠道，无法运行推演。请先添加一个渠道预设。</span>
            <button type="button" class="mg-btn mg-btn--sm mg-btn--accent" onClick={onGoModels}>
              <Cpu size={13} />
              去配置模型
            </button>
          </div>
        </div>
      )}

      {/* Hero Instrument: World Clock + World Pulse Gauge */}
      <div class="mg-card mg-sim-hero">
        <div class="mg-sim-clock-box">
          <div class="mg-sim-eyebrow">
            <Clock size={12} />
            <span>世界时钟</span>
          </div>
          <div class="mg-sim-clock-main mg-serif">
            {sim?.effectiveClock?.label ?? '第 1 日'}
          </div>
          <div class="mg-sim-clock-sub">
            {sim?.effectiveClock?.anchor ||
              sim?.effectiveClock?.spanLabel ||
              '随剧情时间标桩与时光跃迁自动演进'}
          </div>
          <div class="mg-sim-mini-stats mg-mono">
            <span>人物 {activeCounts.npcs}</span>
            <span>·</span>
            <span>势力 {activeCounts.factions}</span>
            <span>·</span>
            <span>事件 {activeCounts.events}</span>
            <span>·</span>
            <span>涟漪 {activeCounts.beats}</span>
          </div>
        </div>

        <div class="mg-sim-pulse-box">
          <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
            <div class="mg-sim-eyebrow">
              <Orbit size={12} />
              <span>世界脉搏势能</span>
              <span class="mg-hint" style={{ fontWeight: 400 }}>
                · {sensitivityOption.label}
              </span>
            </div>
            <div class="mg-row" style={{ gap: '8px' }}>
              {releasedByLatestTick && latestLlmMode ? (
                <span class="mg-badge mg-badge--success">
                  已释放 · {SIM_MODE_LABELS[latestLlmMode]}
                </span>
              ) : tensionValue >= threshold && !previewIsHardCooldownIdle ? (
                <span class="mg-badge mg-badge--loop">蓄满待发</span>
              ) : (
                state.lastTensionPreview && (
                  <span class="mg-badge">
                    {SIM_MODE_LABELS[state.lastTensionPreview.mode] ??
                      state.lastTensionPreview.mode}
                  </span>
                )
              )}
              <span class="mg-mono" style={{ fontSize: '13px', fontWeight: 700 }}>
                {tensionValue} <span class="mg-hint" style={{ fontWeight: 400 }}>/ 100</span>
              </span>
            </div>
          </div>

          {/* Pulse Gauge Bar */}
          <div
            class="mg-pulse-track"
            role="meter"
            aria-label="世界脉搏势能"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={tensionValue}
            title={`${sensitivityOption.label}（${sensitivityOption.tag}），蓄满 100 自动触发`}
          >
            <div
              class={`mg-pulse-fill ${tensionValue >= threshold ? 'mg-pulse-fill--hot' : ''}`}
              style={{ width: `${tensionValue}%` }}
            />
          </div>

          {releasedHint && <div class="mg-hint">{releasedHint}</div>}

          {/* Attribution Pills */}
          {(tensionReasons.length > 0 || !releasedByLatestTick) && (
            <div class="mg-tension-reasons">
              {tensionReasons.length === 0 ? (
                <span class="mg-hint">抽取新楼层后，这里会展示驱动世界变化的势能归因。</span>
              ) : (
                tensionReasons.map((reason, idx) => (
                  <span
                    key={`${reason.kind}-${idx}`}
                    class={`mg-reason-pill ${
                      reason.delta > 0
                        ? 'mg-reason-pill--up'
                        : reason.delta < 0
                          ? 'mg-reason-pill--down'
                          : 'mg-reason-pill--flat'
                    }`}
                    title={TENSION_KIND_LABELS[reason.kind]}
                  >
                    <strong class="mg-mono">
                      {reason.delta > 0 ? `+${reason.delta}` : reason.delta}
                    </strong>
                    <span>{reason.description}</span>
                  </span>
                ))
              )}
            </div>
          )}
        </div>
      </div>

      {/* Quick Action Bar + Perspective Switch */}
      <div class="mg-sim-action-bar">
        <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
          {simJob ? (
            <>
              <span class="mg-badge mg-badge--event" style={{ padding: '5px 10px' }}>
                <Loader2 size={13} class="mg-spin" />
                <span>
                  #{simJob.floorId} {SIM_JOB_STAGE_LABELS[simJob.stage] ?? '推演中'}
                </span>
              </span>
              <button
                type="button"
                class="mg-btn mg-btn--sm mg-btn--danger"
                onClick={() => controller.cancelSimulationJob()}
              >
                <Square size={12} />
                取消推演
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                class="mg-btn mg-btn--accent"
                disabled={!simAvail.canRunSim}
                title={simAvail.disabledReason ?? '基于当前局势推演一拍'}
                onClick={handleRunRipple}
              >
                <Orbit size={14} />
                推演一拍（局部连锁）
              </button>

              <button
                type="button"
                class={`mg-btn ${leapOpen ? 'mg-btn--primary' : ''}`}
                disabled={!simAvail.canRunTimeLeap}
                title={
                  !timeProgressionEnabled
                    ? '请先在「推演策略」启用时间推进模块'
                    : (simAvail.disabledReason ?? '跳过一段时间进行大跨度推演')
                }
                aria-expanded={leapOpen}
                onClick={() => {
                  if (!simAvail.canRunTimeLeap) return;
                  setLeapOpen((v) => !v);
                }}
              >
                <FastForward size={14} />
                时光跃迁
              </button>

              {simAvail.canRunSim && !timeProgressionEnabled && (
                <span class="mg-hint">时光跃迁需先在「推演策略」启用时间推进模块</span>
              )}
            </>
          )}

          <button
            type="button"
            class="mg-btn mg-btn--ghost"
            disabled={!state.chatId || resettingSim}
            title="清空当前聊天的所有推演记录（保留记忆图谱）"
            onClick={() => setConfirmResetSim((prev) => !prev)}
          >
            <Trash2 size={14} />
            清空推演
          </button>
        </div>

        <PerspectiveToggle value={perspective} onChange={onPerspectiveChange} />
      </div>

      {confirmResetSim && (
        <div
          class="mg-card mg-row-between"
          style={{ padding: '12px 14px', flexWrap: 'wrap', gap: '10px' }}
        >
          <span>清空当前聊天的推演条目、势能与冷却（不影响记忆图谱）？</span>
          <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-btn--danger"
              disabled={resettingSim || !state.chatId}
              onClick={() => void handleConfirmResetSim()}
            >
              {resettingSim ? <Loader2 size={12} class="mg-spin" /> : <Trash2 size={12} />}
              {resettingSim ? '清空中…' : '确认清空'}
            </button>
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-btn--ghost"
              disabled={resettingSim}
              onClick={() => setConfirmResetSim(false)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Collapsible Time Leap Drawer */}
      {leapOpen && simAvail.canRunTimeLeap && (
        <form class="mg-card mg-sim-leap-panel" onSubmit={handleConfirmLeap}>
          <div class="mg-row-between" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
            <div>
              <div class="mg-serif" style={{ fontSize: '14.5px', fontWeight: 700 }}>
                时光跃迁推演
              </div>
              <div class="mg-hint">
                跳过一段时间，让离场人物、势力格局与事件钟按跨越时长同步演进。
              </div>
            </div>
            <button
              type="button"
              class="mg-icon-btn"
              aria-label="收起时光跃迁"
              onClick={() => setLeapOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          <div class="mg-col" style={{ gap: '10px' }}>
            <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
              <span class="mg-hint" style={{ marginRight: '4px' }}>
                快捷跨度
              </span>
              {[1, 3, 7].map((d) => (
                <button
                  key={d}
                  type="button"
                  class={`mg-chip ${!leapJump.trim() && leapDays === String(d) ? 'mg-chip--active' : ''}`}
                  onClick={() => {
                    setLeapJump('');
                    setLeapDays(String(d));
                    setLeapError(null);
                  }}
                >
                  +{d} 天
                </button>
              ))}
              <button
                type="button"
                class={`mg-chip ${!leapJump.trim() && leapDays === '' ? 'mg-chip--active' : ''}`}
                onClick={() => {
                  setLeapJump('');
                  setLeapDays('');
                  setLeapError(null);
                }}
              >
                同日换时段
              </button>
            </div>

            <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
              <span class="mg-hint" style={{ marginRight: '4px' }}>
                目标时段
              </span>
              <button
                type="button"
                class={`mg-chip ${leapSlot === '' ? 'mg-chip--active' : ''}`}
                onClick={() => setLeapSlot('')}
              >
                不限
              </button>
              {TIME_SLOTS.map((slot) => (
                <button
                  key={slot}
                  type="button"
                  class={`mg-chip ${leapSlot === slot ? 'mg-chip--active' : ''}`}
                  onClick={() => {
                    setLeapSlot(slot);
                    setLeapError(null);
                  }}
                >
                  {slot}
                </button>
              ))}
            </div>

            <div class="mg-form-grid">
              <div class="mg-field">
                <label class="mg-label">自定义天数</label>
                <input
                  type="number"
                  min={1}
                  step={1}
                  class="mg-input mg-mono"
                  placeholder={leapJump.trim() ? '已由大跨度接管' : '留空表示不跨日'}
                  disabled={leapJump.trim().length > 0}
                  value={leapDays}
                  onInput={(e) => {
                    setLeapDays((e.target as HTMLInputElement).value);
                    setLeapError(null);
                  }}
                />
              </div>
              <div class="mg-field">
                <label class="mg-label">自定义大跨度（如“半月后”）</label>
                <input
                  type="text"
                  class="mg-input"
                  placeholder="填此项会替代天数，如：数月后"
                  value={leapJump}
                  onInput={(e) => {
                    setLeapJump((e.target as HTMLInputElement).value);
                    setLeapError(null);
                  }}
                />
              </div>
              <div class="mg-field mg-form-span-2">
                <label class="mg-label">历法注脚（可选）</label>
                <input
                  type="text"
                  class="mg-input"
                  placeholder="如：秋分夜、元历三年冬"
                  value={leapAnchor}
                  onInput={(e) => setLeapAnchor((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>

            {leapError && (
              <div class="mg-hint" style={{ color: 'var(--mg-danger)' }}>
                {leapError}
              </div>
            )}

            <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '8px' }}>
              <button type="button" class="mg-btn mg-btn--sm" onClick={() => setLeapOpen(false)}>
                取消
              </button>
              <button
                type="submit"
                class="mg-btn mg-btn--sm mg-btn--accent"
                disabled={!simAvail.canRunTimeLeap}
              >
                <FastForward size={13} />
                开始跃迁推演
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Director Seed Bar */}
      <div class="mg-card" style={{ padding: '16px 18px' }}>
        <div class="mg-row-between" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '6px' }}>
          <div>
            <h3 class="mg-section-heading" style={{ marginBottom: '2px', fontSize: '15px' }}>
              天命指令
            </h3>
            <p class="mg-hint" style={{ margin: 0 }}>
              埋下一条幕后方向指引，下次推演时世界会自然将其纳入局势演进。
            </p>
          </div>
          {sortedSeeds.filter((s) => s.status === 'pending').length > 0 && (
            <span class="mg-badge mg-badge--loop mg-mono">
              待触发 {sortedSeeds.filter((s) => s.status === 'pending').length}
            </span>
          )}
        </div>

        <form class="mg-col" style={{ gap: '10px' }} onSubmit={handleAddSeed}>
          <textarea
            class="mg-textarea"
            rows={2}
            placeholder="例如：北境商路因大雪中断，城中粮价暗中上涨，各方开始囤货…"
            value={seedText}
            onInput={(e) => setSeedText((e.target as HTMLTextAreaElement).value)}
          />

          <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
            <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap', flex: 1, minWidth: '220px' }}>
              <select
                class="mg-select"
                style={{ width: 'auto', minWidth: '120px' }}
                aria-label="指令初始可见度"
                value={seedVisibility}
                onChange={(e) =>
                  setSeedVisibility((e.target as HTMLSelectElement).value as SimulationVisibility)
                }
              >
                <option value="latent">暗流（幕后埋线）</option>
                <option value="rumor">风声（侧面传闻）</option>
                <option value="surfaced">浮现（明面动向）</option>
              </select>

              {entitiesList.length > 0 && (
                <select
                  class="mg-select"
                  style={{ width: 'auto', minWidth: '160px', maxWidth: '220px' }}
                  aria-label="关联实体"
                  value={seedEntityPick}
                  onChange={(e) => {
                    const id = (e.target as HTMLSelectElement).value;
                    if (id && !seedEntityIds.includes(id)) {
                      setSeedEntityIds((prev) => [...prev, id]);
                    }
                    setSeedEntityPick('');
                  }}
                >
                  <option value="">+ 关联人物/势力（可选）</option>
                  {entitiesList
                    .filter((ent) => !seedEntityIds.includes(ent.id))
                    .map((ent) => (
                      <option key={ent.id} value={ent.id}>
                        {ent.name}
                      </option>
                    ))}
                </select>
              )}
            </div>

            <button
              type="submit"
              class="mg-btn mg-btn--sm mg-btn--primary"
              disabled={!seedText.trim() || submittingSeed}
            >
              {submittingSeed ? <Loader2 size={13} class="mg-spin" /> : <Send size={13} />}
              投放指令
            </button>
          </div>

          {seedEntityIds.length > 0 && (
            <div class="mg-tag-list">
              {seedEntityIds.map((id) => (
                <span key={id} class="mg-tag-pill">
                  <span>{resolveEntityName(graph, id)}</span>
                  <button
                    type="button"
                    aria-label="移除关联实体"
                    onClick={() => setSeedEntityIds((prev) => prev.filter((item) => item !== id))}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {seedError && (
            <div class="mg-hint" style={{ color: 'var(--mg-danger)' }} role="alert">
              {seedError}
            </div>
          )}
        </form>

        {sortedSeeds.length > 0 && (
          <div class="mg-seed-list">
            {sortedSeeds.map((seed) => {
              const isPending = seed.status === 'pending';
              const isCancelling = cancellingSeedId === seed.id;
              const isVeiledLatent = perspective === 'player' && seed.visibility === 'latent';
              return (
                <div
                  key={seed.id}
                  class={`mg-seed-item ${seed.status === 'cancelled' ? 'mg-seed-item--muted' : ''}`}
                >
                  {isVeiledLatent ? (
                    <>
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
                        <span
                          class={`mg-badge ${
                            isPending
                              ? 'mg-badge--loop'
                              : seed.status === 'triggered'
                                ? 'mg-badge--success'
                                : 'mg-badge--muted'
                          }`}
                        >
                          {isPending ? '待触发' : seed.status === 'triggered' ? '已融入推演' : '已取消'}
                        </span>
                        <span class="mg-badge mg-badge--tom">
                          <CloudFog size={11} />
                          存在隐秘导演指令
                        </span>
                        <span class="mg-hint">切至上帝视角可见全文</span>
                      </div>
                      <button
                        type="button"
                        class="mg-btn mg-btn--xs mg-btn--ghost"
                        onClick={() => onPerspectiveChange('god')}
                      >
                        <Eye size={11} />
                        切上帝视角
                      </button>
                    </>
                  ) : (
                    <>
                      <div class="mg-col" style={{ gap: '5px', flex: 1, minWidth: 0 }}>
                        <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                          <span
                            class={`mg-badge ${
                              isPending
                                ? 'mg-badge--loop'
                                : seed.status === 'triggered'
                                  ? 'mg-badge--success'
                                  : 'mg-badge--muted'
                            }`}
                          >
                            {isPending ? '待触发' : seed.status === 'triggered' ? '已融入推演' : '已取消'}
                          </span>
                          <VisibilityBadge visibility={seed.visibility} />
                          {seed.involvedEntityIds.map((eid) => (
                            <span key={eid} class="mg-badge">
                              {resolveEntityName(graph, eid)}
                            </span>
                          ))}
                        </div>
                        <div class="mg-seed-text">{seed.instruction}</div>
                      </div>

                      {isPending && (
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--ghost"
                          disabled={isCancelling}
                          onClick={() => void handleCancelSeed(seed.id)}
                        >
                          {isCancelling ? <Loader2 size={11} class="mg-spin" /> : <X size={11} />}
                          取消
                        </button>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Behind-the-Scenes Chronicle Feed */}
      <div class="mg-card" style={{ padding: '16px 18px' }}>
        <div class="mg-row-between" style={{ marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h3 class="mg-section-heading" style={{ marginBottom: '2px', fontSize: '15px' }}>
              幕后编年流
            </h3>
            <p class="mg-hint" style={{ margin: 0 }}>
              {perspective === 'player'
                ? '当前为玩家迷雾视角，仅呈现已透出的风声、表象与时间推移。'
                : '当前为上帝视角，完整呈现每拍推演的编年简报与幕后变动。'}
            </p>
          </div>
          <span class="mg-badge mg-mono">{renderedTicks.length} 拍记录</span>
        </div>

        {renderedTicks.length === 0 ? (
          <div class="mg-sim-empty-inline">
            <Sparkles size={18} style={{ color: 'var(--mg-ink-faint)' }} />
            <div>还没有推演记录。点击上方「推演一拍」或继续对话让世界自然转动。</div>
          </div>
        ) : (
          <div class="mg-chronicle-feed">
            {renderedTicks
              .slice(0, 20)
              .map(({ tick, visibleItems, hiddenLatentCount, floorId, timeLabel }) => (
                <div key={tick.id} class="mg-tick-card">
                  <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      <span
                        class={`mg-badge ${
                          tick.mode === 'epoch'
                            ? 'mg-badge--event'
                            : tick.mode === 'ripple'
                              ? 'mg-badge--loop'
                              : ''
                        }`}
                      >
                        {SIM_MODE_LABELS[tick.mode]}
                      </span>
                      {floorId !== undefined && <span class="mg-badge mg-mono">#{floorId}</span>}
                      {timeLabel && (
                        <span class="mg-badge mg-badge--entity">
                          <Clock size={11} />
                          {timeLabel}
                        </span>
                      )}
                    </div>
                    <span class="mg-hint mg-mono">{formatTickTime(tick.createdAt)}</span>
                  </div>

                  {perspective === 'god' && tick.chronicle && (
                    <p class="mg-tick-chronicle mg-serif">{tick.chronicle}</p>
                  )}

                  {visibleItems.length > 0 && (
                    <div class="mg-tick-items">
                      {visibleItems.map(({ group, kind, item, displayVisibility }) => (
                        <div key={`${group}-${item.id}`} class="mg-tick-item-row">
                          <span class="mg-badge">{kind}</span>
                          <span class="mg-hint">[{SIM_VISIBILITY_LABELS[displayVisibility]}]</span>
                          <span class="mg-tick-item-text">
                            {perspective === 'god'
                              ? item.summary
                              : item.observableSummary?.trim() || '察觉到一丝微妙异动，尚不明朗。'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {perspective === 'player' && (hiddenLatentCount > 0 || (tick.chronicle && visibleItems.length === 0)) && (
                    <div class="mg-tick-mist-note">
                      <CloudFog size={13} />
                      <span>
                        {hiddenLatentCount > 0
                          ? `另有 ${hiddenLatentCount} 条幕后暗流隐于迷雾中`
                          : '本拍编年详情仅在上帝视角可见'}
                      </span>
                    </div>
                  )}
                </div>
              ))}
          </div>
        )}
      </div>
    </div>
  );
}

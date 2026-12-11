import {
  Ban,
  Bookmark,
  Clock,
  Edit3,
  Eye,
  Lock,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Unlock,
  X,
  Zap,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  CausalBeat,
  MemoGraphController,
  MemoGraphRuntimeState,
  SimulationItemPatch,
  SimulationItemStatus,
  SimulationVisibility,
  WorldEventClock,
} from '../../../types';
import { SIM_STATUS_LABELS, SIM_VISIBILITY_LABELS } from '../../components/labels';
import {
  MistVeilBanner,
  PerspectiveToggle,
  StatusBadge,
  VisibilityBadge,
  VisibilityPicker,
  resolveEntityName,
  type SimPerspective,
} from './SimulationEmptyState';

interface WorldEventsViewProps {
  state: MemoGraphRuntimeState;
  controller: MemoGraphController;
  perspective: SimPerspective;
  onPerspectiveChange: (next: SimPerspective) => void;
}

const STATUS_FILTERS: ReadonlyArray<SimulationItemStatus | 'all'> = [
  'all',
  'active',
  'resolved',
  'diverged',
  'vetoed',
];

const VIS_FILTERS: ReadonlyArray<SimulationVisibility | 'all'> = [
  'all',
  'surfaced',
  'rumor',
  'latent',
];

export function WorldEventsView({
  state,
  controller,
  perspective,
  onPerspectiveChange,
}: WorldEventsViewProps) {
  const sim = state.projectedSimulation;
  const graph = state.projectedGraph;

  const [statusFilter, setStatusFilter] = useState<SimulationItemStatus | 'all'>('all');
  const [visFilter, setVisFilter] = useState<SimulationVisibility | 'all'>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Event Clock inline editor
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [evTitle, setEvTitle] = useState('');
  const [evProgress, setEvProgress] = useState(0);
  const [evTrigger, setEvTrigger] = useState('');
  const [evSummary, setEvSummary] = useState('');
  const [evObservable, setEvObservable] = useState('');
  const eventEditBaselineRef = useRef<{
    id: string;
    title: string;
    progress: number;
    triggerCondition: string;
    summary: string;
    observableSummary: string;
  } | null>(null);

  // Causal Beat inline editor
  const [editingBeatId, setEditingBeatId] = useState<string | null>(null);
  const [beatSummary, setBeatSummary] = useState('');
  const [beatObservable, setBeatObservable] = useState('');
  const beatEditBaselineRef = useRef<{
    id: string;
    summary: string;
    observableSummary: string;
  } | null>(null);

  const chatIdRef = useRef(state.chatId);
  chatIdRef.current = state.chatId;

  const branchKey = (sim?.activeFloorSwipes ?? [])
    .map((entry) => `${entry.floorId}:${entry.swipeId}`)
    .join(',');

  useEffect(() => {
    setEditingEventId(null);
    setEditingBeatId(null);
    eventEditBaselineRef.current = null;
    beatEditBaselineRef.current = null;
    setConfirmDeleteKey(null);
    setActionError(null);
  }, [state.chatId]);

  useEffect(() => {
    setConfirmDeleteKey(null);
  }, [branchKey]);

  useEffect(() => {
    if (perspective === 'player') {
      setEditingEventId(null);
      setEditingBeatId(null);
      eventEditBaselineRef.current = null;
      beatEditBaselineRef.current = null;
    }
  }, [perspective]);

  const allEvents = useMemo(() => [...(sim?.eventClocks.values() ?? [])], [sim?.eventClocks]);
  const allBeats = useMemo(() => [...(sim?.causalBeats.values() ?? [])], [sim?.causalBeats]);

  const statusOrder: Record<SimulationItemStatus, number> = {
    active: 0,
    diverged: 1,
    resolved: 2,
    vetoed: 3,
  };

  const filteredEvents = useMemo(() => {
    const matched = allEvents.filter(
      (item) =>
        (statusFilter === 'all' || item.status === statusFilter) &&
        (visFilter === 'all' || item.visibility === visFilter),
    );
    const visible =
      perspective === 'god' ? matched : matched.filter((item) => item.visibility !== 'latent');
    const hiddenLatent = matched.length - visible.length;
    visible.sort(
      (a, b) =>
        statusOrder[a.status] - statusOrder[b.status] ||
        b.progress - a.progress ||
        a.id.localeCompare(b.id),
    );
    return { visible, hiddenLatent };
  }, [allEvents, statusFilter, visFilter, perspective]);

  const filteredBeats = useMemo(() => {
    const matched = allBeats.filter(
      (item) =>
        (statusFilter === 'all' || item.status === statusFilter) &&
        (visFilter === 'all' || item.visibility === visFilter),
    );
    const visible =
      perspective === 'god' ? matched : matched.filter((item) => item.visibility !== 'latent');
    const hiddenLatent = matched.length - visible.length;
    visible.sort((a, b) => statusOrder[a.status] - statusOrder[b.status] || a.id.localeCompare(b.id));
    return { visible, hiddenLatent };
  }, [allBeats, statusFilter, visFilter, perspective]);

  const runAction = async (id: string, fn: () => Promise<void>) => {
    const startedChatId = state.chatId;
    setBusyId(id);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      if (chatIdRef.current === startedChatId) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusyId((current) => (current === id ? null : current));
    }
  };

  const resolveLoopLabel = (loopId?: string): string | null => {
    if (!loopId || !graph) return null;
    for (const ev of graph.events.values()) {
      if (ev.openLoop?.id === loopId || ev.id === loopId) {
        return ev.openLoop?.description || ev.atom;
      }
    }
    return loopId;
  };

  const resolveSourceEvents = (ids?: string[]): Array<{ id: string; label: string }> => {
    if (!ids?.length) return [];
    return ids.map((id) => {
      const ev = graph?.events.get(id);
      return {
        id,
        label: ev ? `#${ev.floorId} ${ev.atom.slice(0, 32)}${ev.atom.length > 32 ? '…' : ''}` : id,
      };
    });
  };

  const beginEditEvent = (item: WorldEventClock) => {
    if (perspective !== 'god') return;
    const initialProgress = Math.max(0, Math.min(100, Math.round(item.progress)));
    eventEditBaselineRef.current = {
      id: item.id,
      title: item.title,
      progress: initialProgress,
      triggerCondition: item.triggerCondition ?? '',
      summary: item.summary,
      observableSummary: item.observableSummary ?? '',
    };
    setEditingEventId(item.id);
    setEvTitle(item.title);
    setEvProgress(initialProgress);
    setEvTrigger(item.triggerCondition ?? '');
    setEvSummary(item.summary);
    setEvObservable(item.observableSummary ?? '');
  };

  const saveEvent = async (item: WorldEventClock) => {
    const base =
      eventEditBaselineRef.current?.id === item.id
        ? eventEditBaselineRef.current
        : {
            id: item.id,
            title: item.title,
            progress: Math.max(0, Math.min(100, Math.round(item.progress))),
            triggerCondition: item.triggerCondition ?? '',
            summary: item.summary,
            observableSummary: item.observableSummary ?? '',
          };
    const nextTitle = evTitle.trim() || base.title;
    const nextProgress = Math.max(0, Math.min(100, Math.round(evProgress)));
    const nextTrigger = evTrigger.trim();
    const nextSummary = evSummary.trim() || base.summary;
    const nextObservable = evObservable.trim();
    const patch: SimulationItemPatch = {};
    if (nextTitle !== base.title.trim()) patch.title = nextTitle;
    if (nextProgress !== base.progress) patch.progress = nextProgress;
    if (nextTrigger !== base.triggerCondition.trim()) patch.triggerCondition = nextTrigger;
    if (nextSummary !== base.summary.trim()) patch.summary = nextSummary;
    if (nextObservable !== base.observableSummary.trim()) patch.observableSummary = nextObservable;

    if (Object.keys(patch).length === 0) {
      setEditingEventId((current) => (current === item.id ? null : current));
      return;
    }

    const startedChatId = state.chatId;
    await runAction(item.id, async () => {
      await controller.applySimulationOverride({
        type: 'edit',
        group: 'eventClocks',
        id: item.id,
        patch,
      });
      if (chatIdRef.current === startedChatId) {
        setEditingEventId((current) => (current === item.id ? null : current));
      }
    });
  };

  const beginEditBeat = (item: CausalBeat) => {
    if (perspective !== 'god') return;
    beatEditBaselineRef.current = {
      id: item.id,
      summary: item.summary,
      observableSummary: item.observableSummary ?? '',
    };
    setEditingBeatId(item.id);
    setBeatSummary(item.summary);
    setBeatObservable(item.observableSummary ?? '');
  };

  const saveBeat = async (item: CausalBeat) => {
    const base =
      beatEditBaselineRef.current?.id === item.id
        ? beatEditBaselineRef.current
        : {
            id: item.id,
            summary: item.summary,
            observableSummary: item.observableSummary ?? '',
          };
    const nextSummary = beatSummary.trim() || base.summary;
    const nextObservable = beatObservable.trim();
    const patch: SimulationItemPatch = {};
    if (nextSummary !== base.summary.trim()) patch.summary = nextSummary;
    if (nextObservable !== base.observableSummary.trim()) patch.observableSummary = nextObservable;

    if (Object.keys(patch).length === 0) {
      setEditingBeatId((current) => (current === item.id ? null : current));
      return;
    }

    const startedChatId = state.chatId;
    await runAction(item.id, async () => {
      await controller.applySimulationOverride({
        type: 'edit',
        group: 'causalBeats',
        id: item.id,
        patch,
      });
      if (chatIdRef.current === startedChatId) {
        setEditingBeatId((current) => (current === item.id ? null : current));
      }
    });
  };

  const handleDelete = (group: 'eventClocks' | 'causalBeats', id: string) => {
    const startedChatId = state.chatId;
    const deleteKey = `${group}:${id}`;
    void runAction(id, async () => {
      await controller.applySimulationOverride({ type: 'delete', group, id });
      if (chatIdRef.current !== startedChatId) return;
      setConfirmDeleteKey((current) => (current === deleteKey ? null : current));
      if (group === 'eventClocks') {
        setEditingEventId((current) => (current === id ? null : current));
        if (eventEditBaselineRef.current?.id === id) {
          eventEditBaselineRef.current = null;
        }
      }
      if (group === 'causalBeats') {
        setEditingBeatId((current) => (current === id ? null : current));
        if (beatEditBaselineRef.current?.id === id) {
          beatEditBaselineRef.current = null;
        }
      }
    });
  };

  const totalHiddenLatent = filteredEvents.hiddenLatent + filteredBeats.hiddenLatent;

  return (
    <div class="mg-page mg-page--narrow">
      {/* Filters + Perspective Toggle */}
      <div class="mg-sim-filter-bar mg-sim-filter-bar--stacked">
        <div class="mg-sim-filter-groups">
          <div class="mg-sim-filter-row">
            {STATUS_FILTERS.map((st) => (
              <button
                key={st}
                type="button"
                class={`mg-chip ${statusFilter === st ? 'mg-chip--active' : ''}`}
                onClick={() => setStatusFilter(st)}
              >
                {st === 'all' ? '全部状态' : SIM_STATUS_LABELS[st]}
              </button>
            ))}
          </div>
          <div class="mg-sim-filter-row">
            {VIS_FILTERS.map((vis) => (
              <button
                key={vis}
                type="button"
                class={`mg-chip ${
                  visFilter === vis
                    ? vis === 'latent'
                      ? 'mg-chip--tom-active'
                      : 'mg-chip--active'
                    : ''
                }`}
                onClick={() => setVisFilter(vis)}
              >
                {vis === 'all' ? '全部可见度' : SIM_VISIBILITY_LABELS[vis]}
              </button>
            ))}
          </div>
        </div>

        <PerspectiveToggle value={perspective} onChange={onPerspectiveChange} />
      </div>

      {actionError && (
        <div class="mg-alert mg-alert--danger" role="alert">
          <span>{actionError}</span>
        </div>
      )}

      {/* Section A: Dynamic Event Clocks */}
      <section class="mg-col" style={{ gap: '10px' }}>
        <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '6px 12px' }}>
          <div class="mg-row" style={{ gap: '7px' }}>
            <Clock size={15} style={{ color: 'var(--mg-event)' }} />
            <h2 class="mg-section-heading" style={{ margin: 0, fontSize: '15.5px' }}>
              动态事件钟
            </h2>
            <span class="mg-badge mg-mono">{filteredEvents.visible.length}</span>
          </div>
          <span class="mg-hint">进度接近 100% 时酝酿爆发</span>
        </div>

        {filteredEvents.visible.length === 0 ? (
          <div class="mg-card mg-sim-empty-inline" style={{ padding: '24px 18px' }}>
            <Clock size={18} style={{ color: 'var(--mg-ink-faint)' }} />
            <div>
              {allEvents.length === 0
                ? '目前没有正在推进的动态事件钟。'
                : filteredEvents.hiddenLatent > 0
                  ? '该筛选下的事件钟目前都藏在幕后暗流中。'
                  : '当前筛选下没有匹配的事件钟。'}
            </div>
          </div>
        ) : (
          <div class="mg-sim-card-grid">
            {filteredEvents.visible.map((item) => {
              const isEditing = perspective === 'god' && editingEventId === item.id;
              const isBusy = busyId === item.id;
              const isVetoed = item.status === 'vetoed';
              const deleteKey = `${state.chatId ?? ''}:${branchKey}:eventClocks:${item.id}`;
              const isConfirmingDelete = confirmDeleteKey === deleteKey;
              const clampedProgress = Math.max(0, Math.min(100, Math.round(item.progress)));
              const loopText = resolveLoopLabel(item.linkedOpenLoopId);

              return (
                <div
                  key={item.id}
                  class={`mg-card mg-sim-card ${isVetoed ? 'mg-sim-card--vetoed' : ''}`}
                >
                  <div class="mg-sim-card-head">
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap', minWidth: 0 }}>
                      <strong class="mg-serif mg-sim-card-title">{item.title}</strong>
                      <VisibilityBadge visibility={item.visibility} />
                      <StatusBadge status={item.status} />
                      {item.locked && (
                        <span class="mg-badge mg-badge--loop">
                          <Lock size={10} />
                          已锁定
                        </span>
                      )}
                    </div>
                    <span class="mg-mono mg-event-pct">{clampedProgress}%</span>
                  </div>

                  {/* Visual Clock Progress Bar */}
                  <div class="mg-clock-bar" aria-label={`事件进度 ${clampedProgress}%`}>
                    <div
                      class={`mg-clock-bar-fill ${
                        clampedProgress >= 80 ? 'mg-clock-bar-fill--imminent' : ''
                      }`}
                      style={{ width: `${clampedProgress}%` }}
                    />
                    <span class="mg-clock-tick" style={{ left: '25%' }} />
                    <span class="mg-clock-tick" style={{ left: '50%' }} />
                    <span class="mg-clock-tick" style={{ left: '75%' }} />
                  </div>

                  {isEditing ? (
                    <fieldset
                      disabled={isBusy}
                      class="mg-sim-inline-editor"
                      style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
                    >
                      <div class="mg-field">
                        <label class="mg-label">事件标题</label>
                        <input
                          type="text"
                          class="mg-input"
                          value={evTitle}
                          onInput={(e) => setEvTitle((e.target as HTMLInputElement).value)}
                        />
                      </div>
                      <div class="mg-field">
                        <label class="mg-label">
                          <span>推进进度</span>
                          <span class="mg-mono" style={{ fontWeight: 700 }}>
                            {evProgress}%
                          </span>
                        </label>
                        <div class="mg-row">
                          <input
                            type="range"
                            class="mg-range"
                            min={0}
                            max={100}
                            step={5}
                            value={evProgress}
                            onInput={(e) => setEvProgress(Number((e.target as HTMLInputElement).value))}
                          />
                          <input
                            type="number"
                            class="mg-input mg-mono"
                            style={{ width: '74px' }}
                            min={0}
                            max={100}
                            value={evProgress}
                            onInput={(e) =>
                              setEvProgress(
                                Math.max(
                                  0,
                                  Math.min(100, Number((e.target as HTMLInputElement).value) || 0),
                                ),
                              )
                            }
                          />
                        </div>
                      </div>
                      <div class="mg-field">
                        <label class="mg-label">触发条件（上帝视角）</label>
                        <input
                          type="text"
                          class="mg-input"
                          placeholder="可选：满足什么局势后彻底引爆…"
                          value={evTrigger}
                          onInput={(e) => setEvTrigger((e.target as HTMLInputElement).value)}
                        />
                      </div>
                      <div class="mg-field">
                        <label class="mg-label">内部综述（上帝视角）</label>
                        <textarea
                          class="mg-textarea"
                          rows={2}
                          value={evSummary}
                          onInput={(e) => setEvSummary((e.target as HTMLTextAreaElement).value)}
                        />
                      </div>
                      <div class="mg-field">
                        <label class="mg-label">外部风声与迹象（可注入正文）</label>
                        <textarea
                          class="mg-textarea"
                          rows={2}
                          value={evObservable}
                          onInput={(e) => setEvObservable((e.target as HTMLTextAreaElement).value)}
                        />
                      </div>
                      <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '6px' }}>
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          onClick={() => setEditingEventId(null)}
                        >
                          <X size={12} />
                          取消
                        </button>
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--primary"
                          disabled={isBusy}
                          onClick={() => void saveEvent(item)}
                        >
                          <Save size={12} />
                          保存
                        </button>
                      </div>
                    </fieldset>
                  ) : (
                    <div class="mg-sim-card-body">
                      {perspective === 'god' && (
                        <>
                          <p class="mg-sim-summary">{item.summary}</p>
                          {item.triggerCondition && (
                            <div class="mg-sim-kv">
                              <span class="mg-sim-kv-label">触发条件</span>
                              <span class="mg-sim-kv-val">{item.triggerCondition}</span>
                            </div>
                          )}
                        </>
                      )}

                      {loopText && (
                        <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                          <span class="mg-badge mg-badge--loop">
                            <Bookmark size={10} />
                            关联伏笔：{loopText.slice(0, 30)}
                            {loopText.length > 30 ? '…' : ''}
                          </span>
                        </div>
                      )}

                      {item.involvedEntityIds.length > 0 && (
                        <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                          {item.involvedEntityIds.map((eid) => (
                            <span key={eid} class="mg-badge">
                              {resolveEntityName(graph, eid)}
                            </span>
                          ))}
                        </div>
                      )}

                      <div class="mg-sim-observable">
                        <span class="mg-sim-observable-tag">外部风声</span>
                        <span>
                          {item.observableSummary?.trim() ||
                            (perspective === 'player'
                              ? '空气中隐约透着山雨欲来的气息，细节尚不清晰。'
                              : '暂无外部风声描述')}
                        </span>
                      </div>
                    </div>
                  )}

                  <div class="mg-sim-card-footer">
                    <VisibilityPicker
                      value={item.visibility}
                      disabled={isBusy}
                      onChange={(vis) =>
                        void runAction(item.id, () =>
                          controller.applySimulationOverride({
                            type: 'visibility',
                            group: 'eventClocks',
                            id: item.id,
                            visibility: vis,
                          }),
                        )
                      }
                    />
                    <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                      {perspective === 'god' ? (
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          onClick={() =>
                            isEditing ? setEditingEventId(null) : beginEditEvent(item)
                          }
                        >
                          <Edit3 size={11} />
                          {isEditing ? '收起' : '编辑'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--ghost"
                          title="编辑事件触发条件与内部综述需切换至上帝视角"
                          onClick={() => onPerspectiveChange('god')}
                        >
                          <Eye size={11} />
                          切至上帝视角编辑
                        </button>
                      )}
                      <button
                        type="button"
                        class={`mg-btn mg-btn--xs ${item.locked ? 'mg-btn--xray' : ''}`}
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(item.id, () =>
                            controller.applySimulationOverride({
                              type: 'lock',
                              group: 'eventClocks',
                              id: item.id,
                              locked: !item.locked,
                            }),
                          )
                        }
                      >
                        {item.locked ? <Lock size={11} /> : <Unlock size={11} />}
                        {item.locked ? '解锁' : '锁定'}
                      </button>
                      <button
                        type="button"
                        class="mg-btn mg-btn--xs"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(item.id, () =>
                            controller.applySimulationOverride({
                              type: 'veto',
                              group: 'eventClocks',
                              id: item.id,
                              vetoed: !isVetoed,
                            }),
                          )
                        }
                      >
                        {isVetoed ? <RotateCcw size={11} /> : <Ban size={11} />}
                        {isVetoed ? '恢复' : '否决'}
                      </button>
                      {isConfirmingDelete ? (
                        <>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--danger"
                            disabled={isBusy}
                            onClick={() => handleDelete('eventClocks', item.id)}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteKey(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--ghost"
                          disabled={isBusy}
                          title="彻底删除此条目"
                          onClick={() => setConfirmDeleteKey(deleteKey)}
                        >
                          <Trash2 size={11} />
                          删除
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section B: Causal Beats */}
      <section class="mg-col" style={{ gap: '10px' }}>
        <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '6px 12px' }}>
          <div class="mg-row" style={{ gap: '7px' }}>
            <Zap size={15} style={{ color: 'var(--mg-loop)' }} />
            <h2 class="mg-section-heading" style={{ margin: 0, fontSize: '15.5px' }}>
              因果涟漪
            </h2>
            <span class="mg-badge mg-mono">{filteredBeats.visible.length}</span>
          </div>
          <span class="mg-hint">由既定事实荡开的后续连锁影响</span>
        </div>

        {filteredBeats.visible.length === 0 ? (
          <div class="mg-card mg-sim-empty-inline" style={{ padding: '24px 18px' }}>
            <Sparkles size={18} style={{ color: 'var(--mg-ink-faint)' }} />
            <div>
              {allBeats.length === 0
                ? '目前还没有记录到因果涟漪。'
                : filteredBeats.hiddenLatent > 0
                  ? '该筛选下的因果涟漪暂未公开。'
                  : '当前筛选下没有匹配的因果涟漪。'}
            </div>
          </div>
        ) : (
          <div class="mg-sim-card-grid">
            {filteredBeats.visible.map((item) => {
              const isEditing = perspective === 'god' && editingBeatId === item.id;
              const isBusy = busyId === item.id;
              const isVetoed = item.status === 'vetoed';
              const deleteKey = `${state.chatId ?? ''}:${branchKey}:causalBeats:${item.id}`;
              const isConfirmingDelete = confirmDeleteKey === deleteKey;
              const sources = resolveSourceEvents(item.causeEventIds ?? item.sourceEventIds);

              return (
                <div
                  key={item.id}
                  class={`mg-card mg-sim-card ${isVetoed ? 'mg-sim-card--vetoed' : ''}`}
                >
                  <div class="mg-sim-card-head">
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      <VisibilityBadge visibility={item.visibility} />
                      <StatusBadge status={item.status} />
                      {item.locked && (
                        <span class="mg-badge mg-badge--loop">
                          <Lock size={10} />
                          已锁定
                        </span>
                      )}
                      {item.source && (
                        <span class="mg-hint mg-mono">#{item.source.floorId}</span>
                      )}
                    </div>
                  </div>

                  {isEditing ? (
                    <fieldset
                      disabled={isBusy}
                      class="mg-sim-inline-editor"
                      style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
                    >
                      <div class="mg-field">
                        <label class="mg-label">因果综述（上帝视角）</label>
                        <textarea
                          class="mg-textarea"
                          rows={2}
                          value={beatSummary}
                          onInput={(e) => setBeatSummary((e.target as HTMLTextAreaElement).value)}
                        />
                      </div>
                      <div class="mg-field">
                        <label class="mg-label">外部可感知迹象（可注入正文）</label>
                        <textarea
                          class="mg-textarea"
                          rows={2}
                          value={beatObservable}
                          onInput={(e) =>
                            setBeatObservable((e.target as HTMLTextAreaElement).value)
                          }
                        />
                      </div>
                      <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '6px' }}>
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          onClick={() => setEditingBeatId(null)}
                        >
                          <X size={12} />
                          取消
                        </button>
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--primary"
                          disabled={isBusy}
                          onClick={() => void saveBeat(item)}
                        >
                          <Save size={12} />
                          保存
                        </button>
                      </div>
                    </fieldset>
                  ) : (
                    <div class="mg-sim-card-body">
                      {sources.length > 0 && (
                        <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                          <span class="mg-hint">起因：</span>
                          {sources.map((src) => (
                            <span key={src.id} class="mg-badge mg-badge--event">
                              {src.label}
                            </span>
                          ))}
                        </div>
                      )}

                      {perspective === 'god' && <p class="mg-sim-summary">{item.summary}</p>}

                      {item.involvedEntityIds.length > 0 && (
                        <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                          {item.involvedEntityIds.map((eid) => (
                            <span key={eid} class="mg-badge">
                              {resolveEntityName(graph, eid)}
                            </span>
                          ))}
                        </div>
                      )}

                      <div class="mg-sim-observable">
                        <span class="mg-sim-observable-tag">外部迹象</span>
                        <span>
                          {item.observableSummary?.trim() ||
                            (perspective === 'player'
                              ? '细微余波正在蔓延，暂未完全显现。'
                              : '暂无外部迹象描述')}
                        </span>
                      </div>
                    </div>
                  )}

                  <div class="mg-sim-card-footer">
                    <VisibilityPicker
                      value={item.visibility}
                      disabled={isBusy}
                      onChange={(vis) =>
                        void runAction(item.id, () =>
                          controller.applySimulationOverride({
                            type: 'visibility',
                            group: 'causalBeats',
                            id: item.id,
                            visibility: vis,
                          }),
                        )
                      }
                    />
                    <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                      {perspective === 'god' ? (
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          onClick={() => (isEditing ? setEditingBeatId(null) : beginEditBeat(item))}
                        >
                          <Edit3 size={11} />
                          {isEditing ? '收起' : '编辑'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--ghost"
                          title="编辑因果内部综述需切换至上帝视角"
                          onClick={() => onPerspectiveChange('god')}
                        >
                          <Eye size={11} />
                          切至上帝视角编辑
                        </button>
                      )}
                      <button
                        type="button"
                        class={`mg-btn mg-btn--xs ${item.locked ? 'mg-btn--xray' : ''}`}
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(item.id, () =>
                            controller.applySimulationOverride({
                              type: 'lock',
                              group: 'causalBeats',
                              id: item.id,
                              locked: !item.locked,
                            }),
                          )
                        }
                      >
                        {item.locked ? <Lock size={11} /> : <Unlock size={11} />}
                        {item.locked ? '解锁' : '锁定'}
                      </button>
                      <button
                        type="button"
                        class="mg-btn mg-btn--xs"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(item.id, () =>
                            controller.applySimulationOverride({
                              type: 'veto',
                              group: 'causalBeats',
                              id: item.id,
                              vetoed: !isVetoed,
                            }),
                          )
                        }
                      >
                        {isVetoed ? <RotateCcw size={11} /> : <Ban size={11} />}
                        {isVetoed ? '恢复' : '否决'}
                      </button>
                      {isConfirmingDelete ? (
                        <>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--danger"
                            disabled={isBusy}
                            onClick={() => handleDelete('causalBeats', item.id)}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteKey(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--ghost"
                          disabled={isBusy}
                          title="彻底删除此条目"
                          onClick={() => setConfirmDeleteKey(deleteKey)}
                        >
                          <Trash2 size={11} />
                          删除
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {perspective === 'player' && (
        <MistVeilBanner
          count={totalHiddenLatent}
          label="幕后事件与因果涟漪"
          onSwitchGod={() => onPerspectiveChange('god')}
        />
      )}
    </div>
  );
}

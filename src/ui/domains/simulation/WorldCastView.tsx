import {
  Ban,
  Building2,
  Check,
  Edit3,
  Eye,
  Lock,
  RotateCcw,
  Save,
  Trash2,
  Unlock,
  User,
  Users,
  X,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  FactionStateRecord,
  MemoGraphController,
  MemoGraphRuntimeState,
  NpcAgendaRecord,
  SimulationItemPatch,
  SimulationItemStatus,
  SimulationVisibility,
} from '../../../types';
import { SIM_STATUS_LABELS } from '../../components/labels';
import {
  MistVeilBanner,
  PerspectiveToggle,
  StatusBadge,
  VisibilityBadge,
  VisibilityPicker,
  resolveEntityName,
  type SimPerspective,
} from './SimulationEmptyState';

interface WorldCastViewProps {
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

export function WorldCastView({
  state,
  controller,
  perspective,
  onPerspectiveChange,
}: WorldCastViewProps) {
  const sim = state.projectedSimulation;
  const graph = state.projectedGraph;

  const [castTab, setCastTab] = useState<'npcs' | 'factions'>('npcs');
  const [statusFilter, setStatusFilter] = useState<SimulationItemStatus | 'all'>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Inline NPC edit state
  const [editingNpcId, setEditingNpcId] = useState<string | null>(null);
  const [npcGoal, setNpcGoal] = useState('');
  const [npcSummary, setNpcSummary] = useState('');
  const [npcObservable, setNpcObservable] = useState('');
  const [npcOffstage, setNpcOffstage] = useState(true);
  const npcEditBaselineRef = useRef<{
    id: string;
    goal: string;
    summary: string;
    observableSummary: string;
    offstage: boolean;
  } | null>(null);

  // Inline Faction edit state
  const [editingFactionId, setEditingFactionId] = useState<string | null>(null);
  const [factionStance, setFactionStance] = useState('');
  const [factionSummary, setFactionSummary] = useState('');
  const [factionObservable, setFactionObservable] = useState('');
  const factionEditBaselineRef = useRef<{
    id: string;
    stance: string;
    summary: string;
    observableSummary: string;
  } | null>(null);

  const chatIdRef = useRef(state.chatId);
  chatIdRef.current = state.chatId;

  const branchKey = (sim?.activeFloorSwipes ?? [])
    .map((entry) => `${entry.floorId}:${entry.swipeId}`)
    .join(',');

  useEffect(() => {
    setEditingNpcId(null);
    setEditingFactionId(null);
    npcEditBaselineRef.current = null;
    factionEditBaselineRef.current = null;
    setConfirmDeleteKey(null);
    setActionError(null);
  }, [state.chatId]);

  useEffect(() => {
    setConfirmDeleteKey(null);
  }, [branchKey]);

  useEffect(() => {
    if (perspective === 'player') {
      setEditingNpcId(null);
      setEditingFactionId(null);
      npcEditBaselineRef.current = null;
      factionEditBaselineRef.current = null;
    }
  }, [perspective]);

  const allNpcs = useMemo(() => [...(sim?.npcAgendas.values() ?? [])], [sim?.npcAgendas]);
  const allFactions = useMemo(() => [...(sim?.factionStates.values() ?? [])], [sim?.factionStates]);

  const statusOrder: Record<SimulationItemStatus, number> = {
    active: 0,
    diverged: 1,
    resolved: 2,
    vetoed: 3,
  };

  const filteredNpcs = useMemo(() => {
    const byStatus = allNpcs.filter((item) => statusFilter === 'all' || item.status === statusFilter);
    const visible =
      perspective === 'god' ? byStatus : byStatus.filter((item) => item.visibility !== 'latent');
    const hiddenLatent = byStatus.length - visible.length;
    visible.sort((a, b) => statusOrder[a.status] - statusOrder[b.status] || a.id.localeCompare(b.id));
    return { visible, hiddenLatent };
  }, [allNpcs, statusFilter, perspective]);

  const filteredFactions = useMemo(() => {
    const byStatus = allFactions.filter(
      (item) => statusFilter === 'all' || item.status === statusFilter,
    );
    const visible =
      perspective === 'god' ? byStatus : byStatus.filter((item) => item.visibility !== 'latent');
    const hiddenLatent = byStatus.length - visible.length;
    visible.sort((a, b) => statusOrder[a.status] - statusOrder[b.status] || a.id.localeCompare(b.id));
    return { visible, hiddenLatent };
  }, [allFactions, statusFilter, perspective]);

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

  const beginEditNpc = (item: NpcAgendaRecord) => {
    if (perspective !== 'god') return;
    npcEditBaselineRef.current = {
      id: item.id,
      goal: item.goal,
      summary: item.summary,
      observableSummary: item.observableSummary ?? '',
      offstage: item.offstage,
    };
    setEditingNpcId(item.id);
    setNpcGoal(item.goal);
    setNpcSummary(item.summary);
    setNpcObservable(item.observableSummary ?? '');
    setNpcOffstage(item.offstage);
  };

  const saveNpc = async (item: NpcAgendaRecord) => {
    const base =
      npcEditBaselineRef.current?.id === item.id
        ? npcEditBaselineRef.current
        : {
            id: item.id,
            goal: item.goal,
            summary: item.summary,
            observableSummary: item.observableSummary ?? '',
            offstage: item.offstage,
          };
    const nextGoal = npcGoal.trim() || base.goal;
    const nextSummary = npcSummary.trim() || base.summary;
    const nextObservable = npcObservable.trim();
    const patch: SimulationItemPatch = {};
    if (nextGoal !== base.goal.trim()) patch.goal = nextGoal;
    if (nextSummary !== base.summary.trim()) patch.summary = nextSummary;
    if (nextObservable !== base.observableSummary.trim()) patch.observableSummary = nextObservable;
    if (npcOffstage !== base.offstage) patch.offstage = npcOffstage;

    if (Object.keys(patch).length === 0) {
      setEditingNpcId((current) => (current === item.id ? null : current));
      return;
    }

    const startedChatId = state.chatId;
    await runAction(item.id, async () => {
      await controller.applySimulationOverride({
        type: 'edit',
        group: 'npcAgendas',
        id: item.id,
        patch,
      });
      if (chatIdRef.current === startedChatId) {
        setEditingNpcId((current) => (current === item.id ? null : current));
      }
    });
  };

  const beginEditFaction = (item: FactionStateRecord) => {
    if (perspective !== 'god') return;
    factionEditBaselineRef.current = {
      id: item.id,
      stance: item.stance,
      summary: item.summary,
      observableSummary: item.observableSummary ?? '',
    };
    setEditingFactionId(item.id);
    setFactionStance(item.stance);
    setFactionSummary(item.summary);
    setFactionObservable(item.observableSummary ?? '');
  };

  const saveFaction = async (item: FactionStateRecord) => {
    const base =
      factionEditBaselineRef.current?.id === item.id
        ? factionEditBaselineRef.current
        : {
            id: item.id,
            stance: item.stance,
            summary: item.summary,
            observableSummary: item.observableSummary ?? '',
          };
    const nextStance = factionStance.trim() || base.stance;
    const nextSummary = factionSummary.trim() || base.summary;
    const nextObservable = factionObservable.trim();
    const patch: SimulationItemPatch = {};
    if (nextStance !== base.stance.trim()) patch.stance = nextStance;
    if (nextSummary !== base.summary.trim()) patch.summary = nextSummary;
    if (nextObservable !== base.observableSummary.trim()) patch.observableSummary = nextObservable;

    if (Object.keys(patch).length === 0) {
      setEditingFactionId((current) => (current === item.id ? null : current));
      return;
    }

    const startedChatId = state.chatId;
    await runAction(item.id, async () => {
      await controller.applySimulationOverride({
        type: 'edit',
        group: 'factionStates',
        id: item.id,
        patch,
      });
      if (chatIdRef.current === startedChatId) {
        setEditingFactionId((current) => (current === item.id ? null : current));
      }
    });
  };

  const handleVisibility = (
    group: 'npcAgendas' | 'factionStates',
    id: string,
    visibility: SimulationVisibility,
  ) => {
    void runAction(id, () =>
      controller.applySimulationOverride({ type: 'visibility', group, id, visibility }),
    );
  };

  const handleToggleLock = (
    group: 'npcAgendas' | 'factionStates',
    id: string,
    locked: boolean,
  ) => {
    void runAction(id, () =>
      controller.applySimulationOverride({ type: 'lock', group, id, locked }),
    );
  };

  const handleToggleVeto = (
    group: 'npcAgendas' | 'factionStates',
    id: string,
    vetoed: boolean,
  ) => {
    void runAction(id, () =>
      controller.applySimulationOverride({ type: 'veto', group, id, vetoed }),
    );
  };

  const handleDelete = (group: 'npcAgendas' | 'factionStates', id: string) => {
    const startedChatId = state.chatId;
    const deleteKey = `${group}:${id}`;
    void runAction(id, async () => {
      await controller.applySimulationOverride({ type: 'delete', group, id });
      if (chatIdRef.current !== startedChatId) return;
      setConfirmDeleteKey((current) => (current === deleteKey ? null : current));
      if (group === 'npcAgendas') {
        setEditingNpcId((current) => (current === id ? null : current));
        if (npcEditBaselineRef.current?.id === id) {
          npcEditBaselineRef.current = null;
        }
      }
      if (group === 'factionStates') {
        setEditingFactionId((current) => (current === id ? null : current));
        if (factionEditBaselineRef.current?.id === id) {
          factionEditBaselineRef.current = null;
        }
      }
    });
  };

  return (
    <div class="mg-page mg-page--narrow">
      {/* Top Bar: Cast Type + Status Filter + Perspective */}
      <div class="mg-sim-filter-bar">
        <div class="mg-segment-bar mg-segment-bar--compact" role="tablist" aria-label="人物与势力切换">
          <button
            type="button"
            role="tab"
            aria-selected={castTab === 'npcs'}
            class={`mg-segment-pill ${castTab === 'npcs' ? 'mg-segment-pill--active' : ''}`}
            onClick={() => setCastTab('npcs')}
          >
            <Users size={14} />
            <span>人物动向</span>
            <span class="mg-mono mg-hint">{allNpcs.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={castTab === 'factions'}
            class={`mg-segment-pill ${castTab === 'factions' ? 'mg-segment-pill--active' : ''}`}
            onClick={() => setCastTab('factions')}
          >
            <Building2 size={14} />
            <span>势力格局</span>
            <span class="mg-mono mg-hint">{allFactions.length}</span>
          </button>
        </div>

        <PerspectiveToggle value={perspective} onChange={onPerspectiveChange} />
      </div>

      {/* Status Filter Chips */}
      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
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

      {actionError && (
        <div class="mg-alert mg-alert--danger" role="alert">
          <span>{actionError}</span>
        </div>
      )}

      {/* NPC Agendas List */}
      {castTab === 'npcs' && (
        <div class="mg-col" style={{ gap: '12px' }}>
          {filteredNpcs.visible.length === 0 ? (
            <div class="mg-card mg-sim-empty-inline" style={{ padding: '32px 20px' }}>
              <User size={20} style={{ color: 'var(--mg-ink-faint)' }} />
              <div>
                {allNpcs.length === 0
                  ? '暂未推演出人物幕后动向。完成一次世界推演后，人物的暗中盘算与迹象会显示在这里。'
                  : filteredNpcs.hiddenLatent > 0
                    ? '当前筛选下没有已公开的人物动向，其余条目正藏在迷雾中。'
                    : '当前状态筛选下没有匹配的人物动向。'}
              </div>
            </div>
          ) : (
            <div class="mg-sim-card-grid">
              {filteredNpcs.visible.map((item) => {
                const isEditing = perspective === 'god' && editingNpcId === item.id;
                const isBusy = busyId === item.id;
                const isVetoed = item.status === 'vetoed';
                const deleteKey = `${state.chatId ?? ''}:${branchKey}:npcAgendas:${item.id}`;
                const isConfirmingDelete = confirmDeleteKey === deleteKey;
                const name = resolveEntityName(graph, item.entityId);

                return (
                  <div
                    key={item.id}
                    class={`mg-card mg-sim-card ${isVetoed ? 'mg-sim-card--vetoed' : ''}`}
                  >
                    <div class="mg-sim-card-head">
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap', minWidth: 0 }}>
                        <strong class="mg-serif mg-sim-card-title">{name}</strong>
                        <span class={`mg-badge ${item.offstage ? '' : 'mg-badge--entity'}`}>
                          {item.offstage ? '离场' : '在场'}
                        </span>
                        <VisibilityBadge visibility={item.visibility} />
                        <StatusBadge status={item.status} />
                        {item.locked && (
                          <span class="mg-badge mg-badge--loop">
                            <Lock size={10} />
                            已锁定
                          </span>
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
                          <label class="mg-label">核心目标（上帝视角）</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={npcGoal}
                            onInput={(e) => setNpcGoal((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">内部综述（上帝视角）</label>
                          <textarea
                            class="mg-textarea"
                            rows={2}
                            value={npcSummary}
                            onInput={(e) => setNpcSummary((e.target as HTMLTextAreaElement).value)}
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">外部可感知迹象（可注入正文）</label>
                          <textarea
                            class="mg-textarea"
                            rows={2}
                            placeholder="只写旁人能听见或看见的表象，不含心理独白…"
                            value={npcObservable}
                            onInput={(e) =>
                              setNpcObservable((e.target as HTMLTextAreaElement).value)
                            }
                          />
                        </div>
                        <div class="mg-row-between">
                          <span class="mg-hint">人物处于离场状态</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={npcOffstage}
                            class={`mg-switch ${npcOffstage ? 'mg-switch--on' : ''}`}
                            onClick={() => setNpcOffstage((v) => !v)}
                          >
                            <span class="mg-switch-thumb" />
                          </button>
                        </div>
                        <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '6px' }}>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            onClick={() => setEditingNpcId(null)}
                          >
                            <X size={12} />
                            取消
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--primary"
                            disabled={isBusy}
                            onClick={() => void saveNpc(item)}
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
                            <div class="mg-sim-kv">
                              <span class="mg-sim-kv-label">核心目标</span>
                              <span class="mg-sim-kv-val">{item.goal}</span>
                            </div>
                            <p class="mg-sim-summary">{item.summary}</p>
                          </>
                        )}

                        <div class="mg-sim-observable">
                          <span class="mg-sim-observable-tag">外部迹象</span>
                          <span>
                            {item.observableSummary?.trim() ||
                              (perspective === 'player'
                                ? '暂时只有模糊传闻，未露明确端倪。'
                                : '暂无外部可感知表象')}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Inline Controls */}
                    <div class="mg-sim-card-footer">
                      <VisibilityPicker
                        value={item.visibility}
                        disabled={isBusy}
                        onChange={(vis) => handleVisibility('npcAgendas', item.id, vis)}
                      />

                      <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                        {perspective === 'god' ? (
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            onClick={() => (isEditing ? setEditingNpcId(null) : beginEditNpc(item))}
                          >
                            <Edit3 size={11} />
                            {isEditing ? '收起' : '编辑'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--ghost"
                            title="编辑内部目标与综述需切换至上帝视角"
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
                          title={item.locked ? '点击解除锁定' : '锁定后推演不会覆写'}
                          onClick={() => handleToggleLock('npcAgendas', item.id, !item.locked)}
                        >
                          {item.locked ? <Lock size={11} /> : <Unlock size={11} />}
                          {item.locked ? '解锁' : '锁定'}
                        </button>
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          onClick={() => handleToggleVeto('npcAgendas', item.id, !isVetoed)}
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
                              onClick={() => handleDelete('npcAgendas', item.id)}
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

          {perspective === 'player' && (
            <MistVeilBanner
              count={filteredNpcs.hiddenLatent}
              label="人物暗中动向"
              onSwitchGod={() => onPerspectiveChange('god')}
            />
          )}
        </div>
      )}

      {/* Faction States List */}
      {castTab === 'factions' && (
        <div class="mg-col" style={{ gap: '12px' }}>
          {filteredFactions.visible.length === 0 ? (
            <div class="mg-card mg-sim-empty-inline" style={{ padding: '32px 20px' }}>
              <Building2 size={20} style={{ color: 'var(--mg-ink-faint)' }} />
              <div>
                {allFactions.length === 0
                  ? '暂未推演出势力格局变化。当剧情牵动组织或阵营时，势力动向会汇聚于此。'
                  : filteredFactions.hiddenLatent > 0
                    ? '当前筛选下没有已公开的势力动向，其余暗涌藏在迷雾中。'
                    : '当前状态筛选下没有匹配的势力条目。'}
              </div>
            </div>
          ) : (
            <div class="mg-sim-card-grid">
              {filteredFactions.visible.map((item) => {
                const isEditing = perspective === 'god' && editingFactionId === item.id;
                const isBusy = busyId === item.id;
                const isVetoed = item.status === 'vetoed';
                const deleteKey = `${state.chatId ?? ''}:${branchKey}:factionStates:${item.id}`;
                const isConfirmingDelete = confirmDeleteKey === deleteKey;
                const name = resolveEntityName(graph, item.entityId);

                return (
                  <div
                    key={item.id}
                    class={`mg-card mg-sim-card ${isVetoed ? 'mg-sim-card--vetoed' : ''}`}
                  >
                    <div class="mg-sim-card-head">
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap', minWidth: 0 }}>
                        <strong class="mg-serif mg-sim-card-title">{name}</strong>
                        {perspective === 'god' && item.stance && (
                          <span class="mg-badge mg-badge--entity">{item.stance}</span>
                        )}
                        <VisibilityBadge visibility={item.visibility} />
                        <StatusBadge status={item.status} />
                        {item.locked && (
                          <span class="mg-badge mg-badge--loop">
                            <Lock size={10} />
                            已锁定
                          </span>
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
                          <label class="mg-label">势力立场</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={factionStance}
                            onInput={(e) => setFactionStance((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">内部综述（上帝视角）</label>
                          <textarea
                            class="mg-textarea"
                            rows={2}
                            value={factionSummary}
                            onInput={(e) =>
                              setFactionSummary((e.target as HTMLTextAreaElement).value)
                            }
                          />
                        </div>
                        <div class="mg-field">
                          <label class="mg-label">外部表征（可注入正文）</label>
                          <textarea
                            class="mg-textarea"
                            rows={2}
                            placeholder="外界能观察到的公开举动或风声…"
                            value={factionObservable}
                            onInput={(e) =>
                              setFactionObservable((e.target as HTMLTextAreaElement).value)
                            }
                          />
                        </div>
                        <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '6px' }}>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            onClick={() => setEditingFactionId(null)}
                          >
                            <X size={12} />
                            取消
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--primary"
                            disabled={isBusy}
                            onClick={() => void saveFaction(item)}
                          >
                            <Check size={12} />
                            保存
                          </button>
                        </div>
                      </fieldset>
                    ) : (
                      <div class="mg-sim-card-body">
                        {perspective === 'god' && <p class="mg-sim-summary">{item.summary}</p>}
                        <div class="mg-sim-observable">
                          <span class="mg-sim-observable-tag">外部表征</span>
                          <span>
                            {item.observableSummary?.trim() ||
                              (perspective === 'player'
                                ? '该势力表面平静，尚未露出明显异动。'
                                : '暂无外部表征')}
                          </span>
                        </div>
                      </div>
                    )}

                    <div class="mg-sim-card-footer">
                      <VisibilityPicker
                        value={item.visibility}
                        disabled={isBusy}
                        onChange={(vis) => handleVisibility('factionStates', item.id, vis)}
                      />

                      <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap' }}>
                        {perspective === 'god' ? (
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={isBusy}
                            onClick={() =>
                              isEditing ? setEditingFactionId(null) : beginEditFaction(item)
                            }
                          >
                            <Edit3 size={11} />
                            {isEditing ? '收起' : '编辑'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--ghost"
                            title="编辑势力立场与内部综述需切换至上帝视角"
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
                          onClick={() => handleToggleLock('factionStates', item.id, !item.locked)}
                        >
                          {item.locked ? <Lock size={11} /> : <Unlock size={11} />}
                          {item.locked ? '解锁' : '锁定'}
                        </button>
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          disabled={isBusy}
                          onClick={() => handleToggleVeto('factionStates', item.id, !isVetoed)}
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
                              onClick={() => handleDelete('factionStates', item.id)}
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

          {perspective === 'player' && (
            <MistVeilBanner
              count={filteredFactions.hiddenLatent}
              label="势力幕后格局"
              onSwitchGod={() => onPerspectiveChange('god')}
            />
          )}
        </div>
      )}
    </div>
  );
}

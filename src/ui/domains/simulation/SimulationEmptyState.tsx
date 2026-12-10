import { Activity, CloudFog, Eye, EyeOff, Globe2, Sparkles } from 'lucide-preact';
import type {
  FloorTimeMark,
  MemoGraphController,
  ProjectedGraph,
  SimulationItemStatus,
  SimulationSettings,
  SimulationVisibility,
} from '../../../types';
import {
  SIM_STATUS_LABELS,
  SIM_VISIBILITY_HINTS,
  SIM_VISIBILITY_LABELS,
} from '../../components/labels';

export type SimPerspective = 'player' | 'god';

export function resolveEntityName(graph: ProjectedGraph | null, entityId: string): string {
  return graph?.entities.get(entityId)?.name ?? entityId;
}

export function formatTimeAdvanceLabel(mark?: FloorTimeMark): string {
  if (!mark) return '';
  const parts: string[] = [];
  if (mark.jump) parts.push(mark.jump);
  else if (mark.days) parts.push(`+${mark.days} 天`);
  if (mark.slot) parts.push(`至${mark.slot}`);
  if (mark.anchor) parts.push(mark.anchor);
  return parts.join(' · ');
}

export function getVisibilityBadgeClass(vis: SimulationVisibility): string {
  if (vis === 'surfaced') return 'mg-badge--entity';
  if (vis === 'rumor') return 'mg-badge--loop';
  return 'mg-badge--tom';
}

export function getStatusBadgeClass(status: SimulationItemStatus): string {
  if (status === 'active') return 'mg-badge--success';
  if (status === 'resolved') return 'mg-badge--entity';
  if (status === 'diverged') return 'mg-badge--warning';
  return 'mg-badge--danger';
}

export function PerspectiveToggle({
  value,
  onChange,
}: {
  value: SimPerspective;
  onChange: (next: SimPerspective) => void;
}) {
  return (
    <div class="mg-perspective-toggle" role="group" aria-label="推演视角切换">
      <button
        type="button"
        class={`mg-perspective-btn ${value === 'player' ? 'mg-perspective-btn--active' : ''}`}
        aria-pressed={value === 'player'}
        title="玩家视角：隐藏幕后暗流与内部动机，只展示可感知的风声与迹象"
        onClick={() => onChange('player')}
      >
        <EyeOff size={13} />
        <span>玩家视角</span>
      </button>
      <button
        type="button"
        class={`mg-perspective-btn ${value === 'god' ? 'mg-perspective-btn--active' : ''}`}
        aria-pressed={value === 'god'}
        title="上帝视角：完整查看所有暗流、动机与编年简报"
        onClick={() => onChange('god')}
      >
        <Eye size={13} />
        <span>上帝视角</span>
      </button>
    </div>
  );
}

export function VisibilityPicker({
  value,
  disabled,
  onChange,
}: {
  value: SimulationVisibility;
  disabled?: boolean;
  onChange: (next: SimulationVisibility) => void;
}) {
  const options: SimulationVisibility[] = ['latent', 'rumor', 'surfaced'];
  return (
    <div class="mg-vis-picker" role="group" aria-label="切换可见度">
      {options.map((vis) => (
        <button
          key={vis}
          type="button"
          disabled={disabled}
          title={SIM_VISIBILITY_HINTS[vis]}
          aria-pressed={value === vis}
          class={`mg-vis-pill mg-vis-pill--${vis} ${value === vis ? 'mg-vis-pill--active' : ''}`}
          onClick={() => {
            if (vis !== value) onChange(vis);
          }}
        >
          {SIM_VISIBILITY_LABELS[vis]}
        </button>
      ))}
    </div>
  );
}

export function MistVeilBanner({
  count,
  label,
  onSwitchGod,
}: {
  count: number;
  label: string;
  onSwitchGod: () => void;
}) {
  if (count <= 0) return null;
  return (
    <div class="mg-mist-banner">
      <div class="mg-row" style={{ gap: '9px', minWidth: 0 }}>
        <CloudFog size={16} style={{ color: 'var(--mg-tom)', flexShrink: 0 }} />
        <span style={{ fontSize: '12.5px', color: 'var(--mg-ink-secondary)' }}>
          还有 <strong class="mg-mono">{count}</strong> 条{label}藏在迷雾中，尚未浮出水面。
        </span>
      </div>
      <button type="button" class="mg-btn mg-btn--xs" onClick={onSwitchGod}>
        <Eye size={12} />
        切上帝视角查看
      </button>
    </div>
  );
}

export function StatusBadge({ status }: { status: SimulationItemStatus }) {
  return <span class={`mg-badge ${getStatusBadgeClass(status)}`}>{SIM_STATUS_LABELS[status]}</span>;
}

export function VisibilityBadge({ visibility }: { visibility: SimulationVisibility }) {
  return (
    <span
      class={`mg-badge ${getVisibilityBadgeClass(visibility)}`}
      title={SIM_VISIBILITY_HINTS[visibility]}
    >
      {SIM_VISIBILITY_LABELS[visibility]}
    </span>
  );
}

interface SimulationDisabledCardProps {
  chatId: string | null;
  simulation: SimulationSettings;
  controller: MemoGraphController;
  onGoPolicy: () => void;
}

export function SimulationDisabledCard({
  chatId,
  simulation,
  controller,
  onGoPolicy,
}: SimulationDisabledCardProps) {
  if (!chatId) {
    return (
      <div class="mg-page mg-page--narrow">
        <div class="mg-sim-onboarding">
          <div class="mg-empty-emblem">
            <Globe2 size={24} />
          </div>
          <h2 class="mg-empty-title">请先打开一段对话</h2>
          <p class="mg-empty-desc">
            在 SillyTavern 进入任意角色聊天后，即可在此推演幕后人物动向、势力暗涌与世界变局。
          </p>
        </div>
      </div>
    );
  }

  const isGloballyOff = !simulation.enabled;

  return (
    <div class="mg-page mg-page--narrow">
      <div class="mg-sim-onboarding">
        <div class="mg-empty-emblem">
          <Globe2 size={24} />
        </div>
        <h2 class="mg-empty-title">
          {isGloballyOff ? '世界推演尚未开启' : '当前对话已暂停世界推演'}
        </h2>
        <p class="mg-empty-desc">
          {isGloballyOff
            ? '开启后，ChronoWeave 会在后台悄然推进离场人物的打算、势力动向与事件钟，只在自然相关时化作细微风声融入场景；关闭时零额外开销。'
            : '你已为这段对话单独暂停推演，不会触发后台评估或模型调用。随时可以重新恢复。'}
        </p>

        <div class="mg-sim-onboarding-points">
          <span class="mg-badge">正文事实优先</span>
          <span class="mg-badge">迷雾防剧透</span>
          <span class="mg-badge">不替玩家做决定</span>
          <span class="mg-badge">关闭时零开销</span>
        </div>

        <div class="mg-empty-actions">
          {isGloballyOff ? (
            <button
              type="button"
              class="mg-btn mg-btn--accent"
              onClick={() =>
                void controller.updateSettings((prev) => ({
                  ...prev,
                  simulation: { ...prev.simulation, enabled: true },
                }))
              }
            >
              <Sparkles size={14} />
              开启世界推演
            </button>
          ) : (
            <button
              type="button"
              class="mg-btn mg-btn--accent"
              onClick={() => void controller.toggleSimulationForCurrentChat(true)}
            >
              <Sparkles size={14} />
              恢复当前对话推演
            </button>
          )}
          <button type="button" class="mg-btn" onClick={onGoPolicy}>
            <Activity size={14} />
            查看推演策略
          </button>
        </div>
      </div>
    </div>
  );
}

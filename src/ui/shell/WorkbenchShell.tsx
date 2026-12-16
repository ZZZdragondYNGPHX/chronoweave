import {
  Activity,
  AlertTriangle,
  BookOpen,
  Compass,
  Cpu,
  Globe2,
  HardDrive,
  KeyRound,
  Loader2,
  Moon,
  Orbit,
  Radar,
  RefreshCw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Sun,
  Terminal,
  Users,
  X,
  Zap,
} from 'lucide-preact';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  isSimulationEnabledForChat,
  type GeneralSubTab,
  type MemoGraphController,
  type MemoGraphRuntimeState,
  type MemorySubTab,
  type SimulationSubTab,
  type WorkbenchDomain,
} from '../../types';
import {
  JOB_STAGE_LABELS,
  SIM_JOB_STAGE_LABELS,
  SIM_SENSITIVITY_THRESHOLD,
} from '../components/labels';
import { getSimulationRunAvailability } from '../runtimeGuards';
import { AstrolabeLogo } from './AstrolabeLogo';

interface WorkbenchShellProps {
  state: MemoGraphRuntimeState;
  controller: MemoGraphController;
  latestExtractableFloor: number | null;
  searchOpen: boolean;
  devLogAlerts: { errors: number; warns: number; total: number };
  onExtractLatest: () => void;
  onRunSimulationStep: () => void;
  onToggleSearch: () => void;
  onToggleTheme: () => void;
  onOpenLogs: () => void;
  children: ComponentChildren;
}

const DOMAIN_ITEMS: ReadonlyArray<{
  id: WorkbenchDomain;
  label: string;
  desc: string;
}> = [
  { id: 'memory', label: '记忆', desc: '星图、楼层、召回与记忆规则' },
  { id: 'simulation', label: '推演', desc: '世界沙盘、默契与舞台、人物势力与事件推演' },
  { id: 'general', label: '通用', desc: '模型渠道、防护、存储与日志' },
];

const MEMORY_SUBTABS: ReadonlyArray<{ id: MemorySubTab; label: string }> = [
  { id: 'atlas', label: '记忆星图' },
  { id: 'chronicle', label: '楼层与截断' },
  { id: 'xray', label: '召回透视' },
  { id: 'rules', label: '记忆规则' },
];

const SIMULATION_SUBTABS: ReadonlyArray<{ id: SimulationSubTab; label: string }> = [
  { id: 'sandbox', label: '世界沙盘' },
  { id: 'covenants', label: '默契与舞台' },
  { id: 'cast', label: '人物与势力' },
  { id: 'events', label: '因果与事件' },
  { id: 'policy', label: '推演策略' },
];

const GENERAL_SUBTABS: ReadonlyArray<{ id: GeneralSubTab; label: string }> = [
  { id: 'models', label: '模型与渠道' },
  { id: 'compat', label: '防护与兼容' },
  { id: 'storage', label: '存储与备份' },
  { id: 'logs', label: '开发日志' },
];

function renderDomainIcon(id: WorkbenchDomain, size = 18) {
  if (id === 'memory') return <Compass size={size} />;
  if (id === 'simulation') return <Globe2 size={size} />;
  return <SlidersHorizontal size={size} />;
}

function renderSubTabIcon(domain: WorkbenchDomain, tabId: string, size = 14) {
  if (domain === 'memory') {
    if (tabId === 'atlas') return <Compass size={size} />;
    if (tabId === 'chronicle') return <BookOpen size={size} />;
    if (tabId === 'xray') return <Radar size={size} />;
    return <SlidersHorizontal size={size} />;
  }
  if (domain === 'simulation') {
    if (tabId === 'sandbox') return <Orbit size={size} />;
    if (tabId === 'covenants') return <KeyRound size={size} />;
    if (tabId === 'cast') return <Users size={size} />;
    if (tabId === 'events') return <Zap size={size} />;
    return <Activity size={size} />;
  }
  if (tabId === 'models') return <Cpu size={size} />;
  if (tabId === 'compat') return <Shield size={size} />;
  if (tabId === 'storage') return <HardDrive size={size} />;
  return <Terminal size={size} />;
}

export function WorkbenchShell({
  state,
  controller,
  latestExtractableFloor,
  searchOpen,
  devLogAlerts,
  onExtractLatest,
  onRunSimulationStep,
  onToggleSearch,
  onToggleTheme,
  onOpenLogs,
  children,
}: WorkbenchShellProps) {
  const isExtracting = state.activeJobs.length > 0;
  const [legacyConflictDismissed, setLegacyConflictDismissed] = useState(false);
  const [legacyConflictStillActiveHint, setLegacyConflictStillActiveHint] = useState(false);
  const prevLegacyConflictRef = useRef(state.legacyRegexConflict);

  useEffect(() => {
    if (!prevLegacyConflictRef.current && state.legacyRegexConflict) {
      setLegacyConflictDismissed(false);
      setLegacyConflictStillActiveHint(false);
    } else if (!state.legacyRegexConflict) {
      setLegacyConflictStillActiveHint(false);
    }
    prevLegacyConflictRef.current = state.legacyRegexConflict;
  }, [state.legacyRegexConflict]);

  const handleRecheckLegacyRegex = () => {
    const stillActive = controller.recheckLegacyRegexConflict();
    setLegacyConflictStillActiveHint(stillActive);
  };
  const primaryJob = state.activeJobs[0];
  const simJob = state.simulationJob;
  const simEnabledForChat = isSimulationEnabledForChat(state.settings.simulation, state.chatId);
  const simThreshold = SIM_SENSITIVITY_THRESHOLD[state.settings.simulation.sensitivity];
  const simTensionValue = state.projectedSimulation?.tension.value ?? 0;
  const simClockLabel = state.projectedSimulation?.effectiveClock?.label;
  const simAvail = getSimulationRunAvailability(state);
  const isLogsActive = state.activeDomain === 'general' && state.generalTab === 'logs';

  const openAlerts = (state.continuityAlerts ?? []).filter((a) => a.resolution === 'open');
  const openAlertsCount = openAlerts.length;
  const hasHighSeverityAlert = openAlerts.some((a) => a.severity === 'high');
  const awaitingCovenantsCount = state.projectedCovenants
    ? [...state.projectedCovenants.covenants.values()].filter(
        (c) => !c.vetoed && c.lifecycle === 'awaiting_response',
      ).length
    : 0;
  const covenantAttentionCount = openAlertsCount + awaitingCovenantsCount;
  const covenantBadgeTone =
    openAlertsCount > 0 ? (hasHighSeverityAlert ? 'error' : 'warn') : 'loop';
  const covenantAttentionTitle = [
    openAlertsCount > 0 ? `${openAlertsCount} 条待裁决哨兵告警` : '',
    awaitingCovenantsCount > 0 ? `${awaitingCovenantsCount} 条默契等待回应` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const activeSubTabs =
    state.activeDomain === 'memory'
      ? MEMORY_SUBTABS.map((item) => ({
          id: item.id,
          label: item.label,
          active: state.memoryTab === item.id,
          onSelect: () => controller.setMemoryTab(item.id),
        }))
      : state.activeDomain === 'simulation'
        ? SIMULATION_SUBTABS.map((item) => ({
            id: item.id,
            label: item.label,
            active: state.simulationTab === item.id,
            onSelect: () => controller.setSimulationTab(item.id),
          }))
        : GENERAL_SUBTABS.map((item) => ({
            id: item.id,
            label: item.label,
            active: state.generalTab === item.id,
            onSelect: () => controller.setGeneralTab(item.id),
          }));

  const renderDomainAction = () => {
    if (state.activeDomain === 'memory') {
      return (
        <div class="mg-topbar-actions">
          {primaryJob && (
            <span
              class="mg-badge mg-badge--loop mg-topbar-status-badge"
              title={`正在处理 #${primaryJob.floorId}`}
            >
              <span class="mg-pulse-dot" style={{ width: '6px', height: '6px' }} />
              <span class="mg-topbar-status-text">
                #{primaryJob.floorId} {JOB_STAGE_LABELS[primaryJob.stage] ?? '处理中'}
              </span>
            </span>
          )}
          <button
            type="button"
            class="mg-btn mg-btn--sm mg-btn--accent mg-primary-cta"
            disabled={!state.settings.enabled || latestExtractableFloor === null || isExtracting}
            title={
              !state.settings.enabled
                ? 'ChronoWeave 插件总开关已停用'
                : latestExtractableFloor !== null
                  ? `抽取最新楼层 #${latestExtractableFloor}`
                  : '当前没有可抽取楼层'
            }
            onClick={onExtractLatest}
          >
            {isExtracting ? <Loader2 size={13} class="mg-spin" /> : <Sparkles size={13} />}
            <span class="mg-cta-label-full">抽取本楼</span>
            <span class="mg-cta-label-short">抽取</span>
          </button>
        </div>
      );
    }

    if (state.activeDomain === 'simulation') {
      return (
        <div class="mg-topbar-actions">
          {simJob ? (
            <>
              <span class="mg-badge mg-badge--event mg-topbar-status-badge">
                <span class="mg-pulse-dot mg-pulse-dot--sim" style={{ width: '6px', height: '6px' }} />
                <span class="mg-topbar-status-text">
                  {SIM_JOB_STAGE_LABELS[simJob.stage] ?? '推演中'}
                </span>
              </span>
              <button
                type="button"
                class="mg-btn mg-btn--sm mg-btn--danger mg-primary-cta"
                onClick={() => controller.cancelSimulationJob()}
              >
                <Square size={12} />
                <span>取消</span>
              </button>
            </>
          ) : simEnabledForChat ? (
            <>
              <span
                class="mg-sim-status-capsule mg-mono"
                title={`当前脉搏势能 ${simTensionValue} / ${simThreshold}`}
              >
                {simClockLabel && <span class="mg-sim-status-clock">{simClockLabel}</span>}
                <span>
                  脉搏 {simTensionValue}/{simThreshold}
                </span>
              </span>
              <button
                type="button"
                class="mg-btn mg-btn--sm mg-btn--accent mg-primary-cta"
                disabled={!simAvail.canRunSim}
                title={simAvail.disabledReason ?? '基于当前局势推演一拍'}
                onClick={onRunSimulationStep}
              >
                <Orbit size={13} />
                <span class="mg-cta-label-full">推演一拍</span>
                <span class="mg-cta-label-short">推演</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-primary-cta"
              onClick={() => controller.setSimulationTab('policy')}
            >
              <Activity size={13} />
              <span class="mg-cta-label-full">推演未开启</span>
              <span class="mg-cta-label-short">未开启</span>
            </button>
          )}
        </div>
      );
    }

    return (
      <div class="mg-topbar-actions">
        <span
          class={`mg-badge mg-topbar-status-badge ${
            state.settings.enabled ? 'mg-badge--success' : 'mg-badge--muted'
          }`}
        >
          {state.settings.enabled ? '运行中' : '已停用'}
        </span>
      </div>
    );
  };

  return (
    <div
      class="mg-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="ChronoWeave 工作台"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          controller.closeWorkbench();
        }
      }}
    >
      <div class="mg-workbench mg-workbench--shell">
        {/* Desktop Slim Left Primary Domain Rail (> 768px) */}
        <aside class="mg-domain-rail" aria-label="主功能域导航">
          <button
            type="button"
            class="mg-rail-brand"
            title="ChronoWeave"
            onClick={() => controller.setActiveDomain('memory')}
          >
            <span class="mg-brand-seal">
              <AstrolabeLogo size={20} />
            </span>
          </button>

          <nav class="mg-rail-domains" aria-label="主域切换">
            {DOMAIN_ITEMS.map((domain) => {
              const isActive = state.activeDomain === domain.id;
              const isRunning =
                (domain.id === 'memory' && isExtracting) ||
                (domain.id === 'simulation' && Boolean(simJob));
              const hasSimReadyDot =
                domain.id === 'simulation' &&
                !simJob &&
                simEnabledForChat &&
                covenantAttentionCount === 0;
              const hasCovenantBadge =
                domain.id === 'simulation' && !simJob && covenantAttentionCount > 0;
              const hasLogDot = domain.id === 'general' && devLogAlerts.total > 0;

              return (
                <button
                  key={domain.id}
                  type="button"
                  class={`mg-rail-item ${isActive ? 'mg-rail-item--active' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  title={
                    hasCovenantBadge
                      ? `${domain.label} · ${covenantAttentionTitle}`
                      : `${domain.label} · ${domain.desc}`
                  }
                  onClick={() => controller.setActiveDomain(domain.id)}
                >
                  <span class="mg-rail-icon">
                    {renderDomainIcon(domain.id, 18)}
                    {isRunning && (
                      <span
                        class={`mg-rail-dot mg-rail-dot--pulse ${
                          domain.id === 'simulation' ? 'mg-rail-dot--sim' : ''
                        }`}
                      />
                    )}
                    {hasCovenantBadge && (
                      <span
                        class={`mg-rail-count mg-mono mg-rail-count--${covenantBadgeTone}`}
                        aria-label={covenantAttentionTitle}
                      >
                        {covenantAttentionCount > 99 ? '99+' : covenantAttentionCount}
                      </span>
                    )}
                    {!isRunning && hasSimReadyDot && (
                      <span class="mg-rail-dot mg-rail-dot--ready" />
                    )}
                    {hasLogDot && (
                      <span
                        class={`mg-rail-dot ${
                          devLogAlerts.errors > 0
                            ? 'mg-rail-dot--error'
                            : 'mg-rail-dot--warn'
                        }`}
                      />
                    )}
                  </span>
                  <span class="mg-rail-label">{domain.label}</span>
                </button>
              );
            })}
          </nav>

          <div class="mg-rail-utils">
            <button
              type="button"
              class={`mg-rail-util-btn ${searchOpen ? 'mg-rail-util-btn--active' : ''}`}
              title="搜索实体、事件或伏笔 (/)"
              aria-label="搜索记忆图谱"
              onClick={onToggleSearch}
            >
              <Search size={15} />
            </button>

            <button
              type="button"
              class={`mg-rail-util-btn mg-log-shortcut-btn ${
                isLogsActive ? 'mg-rail-util-btn--active' : ''
              }`}
              title={
                devLogAlerts.total > 0
                  ? `开发日志（${devLogAlerts.errors} 错误 · ${devLogAlerts.warns} 警告）`
                  : `开发日志（共 ${state.devLogs.length} 条）`
              }
              aria-label="打开开发日志"
              onClick={onOpenLogs}
            >
              <Terminal size={15} />
              {devLogAlerts.total > 0 && (
                <span
                  class={`mg-log-shortcut-badge mg-mono ${
                    devLogAlerts.errors > 0
                      ? 'mg-log-shortcut-badge--error'
                      : 'mg-log-shortcut-badge--warn'
                  }`}
                >
                  {devLogAlerts.total > 99 ? '99+' : devLogAlerts.total}
                </span>
              )}
            </button>

            <button
              type="button"
              class="mg-rail-util-btn"
              title={
                state.settings.theme === 'warm_parchment'
                  ? '切换至夜间书房主题'
                  : '切换至暖色典籍主题'
              }
              aria-label="切换主题"
              onClick={onToggleTheme}
            >
              {state.settings.theme === 'warm_parchment' ? <Moon size={15} /> : <Sun size={15} />}
            </button>

            <button
              type="button"
              class="mg-rail-util-btn"
              title="关闭工作台 (ESC)"
              aria-label="关闭工作台"
              onClick={() => controller.closeWorkbench()}
            >
              <X size={16} />
            </button>
          </div>
        </aside>

        {/* Main Workspace Area */}
        <div class="mg-workspace">
          {/* Top Context & Sub-View Header */}
          <header class="mg-topbar">
            <div class="mg-topbar-left">
              <div class="mg-topbar-mobile-seal">
                <AstrolabeLogo size={17} />
              </div>
              <div class="mg-topbar-title-group">
                <h1 class="mg-brand-title">ChronoWeave</h1>
                <span class="mg-context-pill" title={state.chatId ?? '未打开对话'}>
                  {state.characterName || '未选定对话'}
                  {state.chatId ? ` · ${state.chronicle.length} 楼` : ''}
                </span>
                {state.mvuDetected && (
                  <span class="mg-badge mg-mono mg-topbar-mvu" title="已接入 MVU 变量同步">
                    MVU
                  </span>
                )}
              </div>
            </div>

            {/* Desktop Lightweight Sub-View Navigation */}
            <nav class="mg-subnav mg-subnav--desktop" aria-label="子视图切换">
              {activeSubTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  class={`mg-subnav-tab ${tab.active ? 'mg-subnav-tab--active' : ''}`}
                  aria-current={tab.active ? 'page' : undefined}
                  onClick={tab.onSelect}
                >
                  {renderSubTabIcon(state.activeDomain, tab.id, 14)}
                  <span>{tab.label}</span>
                  {state.activeDomain === 'simulation' &&
                    tab.id === 'covenants' &&
                    covenantAttentionCount > 0 && (
                      <span
                        class={`mg-subnav-count mg-mono mg-subnav-count--${covenantBadgeTone}`}
                        title={covenantAttentionTitle}
                      >
                        {covenantAttentionCount > 99 ? '99+' : covenantAttentionCount}
                      </span>
                    )}
                  {state.activeDomain === 'general' &&
                    tab.id === 'logs' &&
                    devLogAlerts.total > 0 && (
                      <span
                        class={`mg-subnav-count mg-mono ${
                          devLogAlerts.errors > 0
                            ? 'mg-subnav-count--error'
                            : 'mg-subnav-count--warn'
                        }`}
                      >
                        {devLogAlerts.errors > 0 ? devLogAlerts.errors : devLogAlerts.warns}
                      </span>
                    )}
                </button>
              ))}
            </nav>

            {/* Right: Domain CTA + Mobile Utility Icons */}
            <div class="mg-topbar-right">
              {renderDomainAction()}

              <div class="mg-topbar-mobile-utils">
                <button
                  type="button"
                  class={`mg-icon-btn ${searchOpen ? 'mg-icon-btn--active' : ''}`}
                  title="搜索图谱 (/)"
                  aria-label="搜索图谱"
                  onClick={onToggleSearch}
                >
                  <Search size={14} />
                </button>
                <button
                  type="button"
                  class="mg-icon-btn"
                  title="切换主题"
                  aria-label="切换主题"
                  onClick={onToggleTheme}
                >
                  {state.settings.theme === 'warm_parchment' ? (
                    <Moon size={14} />
                  ) : (
                    <Sun size={14} />
                  )}
                </button>
                <button
                  type="button"
                  class="mg-icon-btn"
                  title="关闭工作台"
                  aria-label="关闭工作台"
                  onClick={() => controller.closeWorkbench()}
                >
                  <X size={15} />
                </button>
              </div>
            </div>
          </header>

          {/* Mobile Horizontal Scrollable Sub-View Strip (<= 768px) */}
          <nav class="mg-mobile-subnav" aria-label="子视图胶囊导航">
            {activeSubTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                class={`mg-mobile-subpill ${tab.active ? 'mg-mobile-subpill--active' : ''}`}
                aria-current={tab.active ? 'page' : undefined}
                onClick={tab.onSelect}
              >
                {renderSubTabIcon(state.activeDomain, tab.id, 13)}
                <span>{tab.label}</span>
                {state.activeDomain === 'simulation' &&
                  tab.id === 'covenants' &&
                  covenantAttentionCount > 0 && (
                    <span
                      class={`mg-subnav-count mg-mono mg-subnav-count--${covenantBadgeTone}`}
                    >
                      {covenantAttentionCount > 99 ? '99+' : covenantAttentionCount}
                    </span>
                  )}
              </button>
            ))}
          </nav>

          {/* Legacy MemoGraph Truncation Regex Conflict Banner */}
          {state.legacyRegexConflict && !legacyConflictDismissed && (
            <div class="mg-legacy-conflict-wrap">
              <div class="mg-alert mg-alert--warning mg-legacy-conflict-banner" role="alert">
                <AlertTriangle
                  size={16}
                  style={{ flexShrink: 0, marginTop: '2px', color: 'var(--mg-warning)' }}
                />
                <div class="mg-legacy-conflict-content">
                  <div>
                    检测到旧版 MemoGraph 截断正则仍在启用，可能与 ChronoWeave 新版截断冲突。ChronoWeave
                    不会自动修改旧规则，请在 SillyTavern 正则扩展中手动停用或删除{' '}
                    <code class="mg-mono">memograph-managed-truncate-regex</code>。
                  </div>
                  {legacyConflictStillActiveHint && (
                    <div class="mg-legacy-conflict-status">仍检测到旧正则处于启用状态</div>
                  )}
                </div>
                <div class="mg-legacy-conflict-actions">
                  <button
                    type="button"
                    class="mg-btn mg-btn--xs"
                    onClick={handleRecheckLegacyRegex}
                  >
                    <RefreshCw size={12} />
                    重新检测
                  </button>
                  <button
                    type="button"
                    class="mg-btn mg-btn--xs mg-btn--ghost"
                    onClick={() => setLegacyConflictDismissed(true)}
                  >
                    暂不提醒
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Active Domain Body */}
          <main class="mg-body">{children}</main>

          {/* Mobile Fixed 3-Domain Bottom Tab Bar (<= 768px) */}
          <nav class="mg-bottom-nav mg-bottom-nav--3col" aria-label="移动端主域导航">
            {DOMAIN_ITEMS.map((domain) => {
              const isActive = state.activeDomain === domain.id;
              const isRunning =
                (domain.id === 'memory' && isExtracting) ||
                (domain.id === 'simulation' && Boolean(simJob));
              const hasAlert = domain.id === 'general' && devLogAlerts.total > 0;
              const hasCovenantBadge =
                domain.id === 'simulation' && !simJob && covenantAttentionCount > 0;
              return (
                <button
                  key={domain.id}
                  type="button"
                  class={`mg-bottom-tab ${isActive ? 'mg-bottom-tab--active' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => controller.setActiveDomain(domain.id)}
                >
                  <span class="mg-bottom-tab-icon">
                    {renderDomainIcon(domain.id, 18)}
                    {isRunning && (
                      <span
                        class={`mg-rail-dot mg-rail-dot--pulse ${
                          domain.id === 'simulation' ? 'mg-rail-dot--sim' : ''
                        }`}
                      />
                    )}
                    {hasCovenantBadge && (
                      <span
                        class={`mg-rail-count mg-mono mg-rail-count--${covenantBadgeTone}`}
                      >
                        {covenantAttentionCount > 99 ? '99+' : covenantAttentionCount}
                      </span>
                    )}
                    {!isRunning && hasAlert && (
                      <span
                        class={`mg-rail-dot ${
                          devLogAlerts.errors > 0
                            ? 'mg-rail-dot--error'
                            : 'mg-rail-dot--warn'
                        }`}
                      />
                    )}
                  </span>
                  <span class="mg-bottom-tab-label">{domain.label}</span>
                </button>
              );
            })}
          </nav>
        </div>
      </div>
    </div>
  );
}

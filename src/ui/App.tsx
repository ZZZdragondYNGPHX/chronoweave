import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Compass,
  Info,
  Loader2,
  Moon,
  Radar,
  Search,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  X,
} from 'lucide-preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type {
  MemoGraphController,
  MemoGraphRuntimeState,
  MemoToast,
  WorkbenchTab,
} from '../types';
import { ChronicleView } from './components/ChronicleView';
import { GraphCanvas, type GraphSelection } from './components/GraphCanvas';
import { GraphSearchModal } from './components/GraphSearchModal';
import { NodeInspector } from './components/NodeInspector';
import { RecallXRayView } from './components/RecallXRayView';
import { SettingsView, type AtelierSection } from './components/SettingsView';
import { TimeScrubber } from './components/TimeScrubber';
import { JOB_STAGE_LABELS } from './components/labels';

interface AppProps {
  controller: MemoGraphController;
}

function AstrolabeLogo() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.65"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9.2" stroke-dasharray="2 2.2" opacity="0.65" />
      <circle cx="12" cy="12" r="5.5" />
      <path d="M12 2.5v3.2M12 18.3v3.2M2.5 12h3.2M18.3 12h3.2" />
      <circle cx="12" cy="12" r="1.8" fill="currentColor" />
      <circle cx="17.2" cy="7.2" r="1.35" fill="currentColor" stroke="none" />
      <circle cx="7.4" cy="16.4" r="1.15" fill="currentColor" stroke="none" />
    </svg>
  );
}

const NAV_TABS: Array<{
  id: WorkbenchTab;
  zh: string;
  shortZh: string;
  en: string;
}> = [
  { id: 'atlas', zh: '记忆星图', shortZh: '星图', en: 'Atlas' },
  { id: 'chronicle', zh: '楼层与截断', shortZh: '楼层', en: 'Chronicle' },
  { id: 'xray', zh: '召回透视', shortZh: '透视', en: 'X-Ray' },
  { id: 'atelier', zh: '预设与规则', shortZh: '预设', en: 'Atelier' },
];

export function App({ controller }: AppProps) {
  const [state, setState] = useState<MemoGraphRuntimeState>(() => controller.getState());
  const [selection, setSelection] = useState<GraphSelection>(null);
  const [scrubberFloor, setScrubberFloor] = useState<number | null>(null);
  const [xrayOverlay, setXrayOverlay] = useState(false);
  const [atelierSection, setAtelierSection] = useState<AtelierSection>('llm');
  const [searchOpen, setSearchOpen] = useState(false);

  useEffect(() => {
    setState(controller.getState());
    return controller.subscribe((next) => {
      setState(next);
    });
  }, [controller]);

  // Sync theme attribute to #memograph-root so scoped CSS variables switch instantaneously
  useEffect(() => {
    const root = document.getElementById('memograph-root');
    if (root) {
      root.setAttribute('data-mg-theme', state.settings.theme);
    }
  }, [state.settings.theme]);

  // Sync workbench open state to #memograph-root so modal stacks above host floating FABs while open
  useEffect(() => {
    const root = document.getElementById('memograph-root');
    if (root) {
      root.setAttribute('data-mg-open', state.workbenchOpen ? 'true' : 'false');
    }
    return () => {
      const cleanupRoot = document.getElementById('memograph-root');
      if (cleanupRoot) {
        cleanupRoot.setAttribute('data-mg-open', 'false');
      }
    };
  }, [state.workbenchOpen]);

  // Reset local graph selection, scrubber & search modal when chat switches
  useEffect(() => {
    setSelection(null);
    setScrubberFloor(null);
    setXrayOverlay(false);
    setSearchOpen(false);
  }, [state.chatId]);

  // Reset search modal when workbench closes
  useEffect(() => {
    if (!state.workbenchOpen) {
      setSearchOpen(false);
    }
  }, [state.workbenchOpen]);

  // Keyboard shortcuts while workbench modal is open
  useEffect(() => {
    if (!state.workbenchOpen) return;
    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (target.isContentEditable) return true;
      return Boolean(target.closest('[contenteditable="true"]'));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.isComposing) return;
        if (searchOpen) {
          e.preventDefault();
          setSearchOpen(false);
        } else if (selection) {
          e.preventDefault();
          setSelection(null);
        } else {
          controller.closeWorkbench();
        }
        return;
      }

      if (!isEditableTarget(e.target)) {
        if (
          (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) ||
          ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')
        ) {
          e.preventDefault();
          setSearchOpen(true);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state.workbenchOpen, searchOpen, selection, controller]);

  const latestExtractableFloor = useMemo(() => {
    for (let i = state.chronicle.length - 1; i >= 0; i -= 1) {
      const item = state.chronicle[i];
      if (
        (item.role !== 'user' || state.settings.trigger.extractUserFloors) &&
        (item.floorId !== 0 || state.settings.truncation.includeFloor0InGraph)
      ) {
        return item.floorId;
      }
    }
    return null;
  }, [
    state.chronicle,
    state.settings.trigger.extractUserFloors,
    state.settings.truncation.includeFloor0InGraph,
  ]);

  const isExtracting = state.activeJobs.length > 0;
  const hasExtractPreset = Boolean(
    state.settings.activeExtractPresetId &&
      state.settings.llmPresets.some((p) => p.id === state.settings.activeExtractPresetId),
  );

  const handleExtractLatest = () => {
    if (latestExtractableFloor === null) return;
    void controller.extractFloor(latestExtractableFloor);
  };

  const handleToggleTheme = () => {
    void controller.updateSettings((prev) => ({
      ...prev,
      theme: prev.theme === 'warm_parchment' ? 'night_study' : 'warm_parchment',
    }));
  };

  const handleInspectRecallInAtlas = () => {
    setXrayOverlay(true);
    setScrubberFloor(null);
    controller.setActiveTab('atlas');
  };

  const devLogAlerts = useMemo(() => {
    let errors = 0;
    let warns = 0;
    for (const entry of state.devLogs) {
      if (entry.level === 'error') errors += 1;
      else if (entry.level === 'warn') warns += 1;
    }
    return { errors, warns, total: errors + warns };
  }, [state.devLogs]);

  const isDevLogsActive = state.activeTab === 'atelier' && atelierSection === 'devlogs';

  const handleOpenDevLogs = () => {
    setAtelierSection('devlogs');
    controller.setActiveTab('atelier');
  };

  const handleSelectSearchResult = (sel: GraphSelection) => {
    if (!sel) return;
    controller.setActiveTab('atlas');
    if (scrubberFloor !== null && state.projectedGraph) {
      if (sel.kind === 'event') {
        const ev = state.projectedGraph.events.get(sel.id);
        if (ev && ev.floorId > scrubberFloor) {
          setScrubberFloor(null);
        }
      } else if (sel.kind === 'entity') {
        const ent = state.projectedGraph.entities.get(sel.id);
        if (ent && ent.firstFloor > scrubberFloor) {
          setScrubberFloor(null);
        }
      }
    }
    setSelection(sel);
    setSearchOpen(false);
  };

  const renderToastIcon = (level: MemoToast['level']) => {
    if (level === 'success') {
      return <CheckCircle2 size={14} style={{ color: 'var(--mg-success)', flexShrink: 0 }} />;
    }
    if (level === 'warning') {
      return <AlertTriangle size={14} style={{ color: 'var(--mg-warning)', flexShrink: 0 }} />;
    }
    if (level === 'error') {
      return <AlertCircle size={14} style={{ color: 'var(--mg-danger)', flexShrink: 0 }} />;
    }
    return <Info size={14} style={{ color: 'var(--mg-entity)', flexShrink: 0 }} />;
  };

  const renderTabIcon = (id: WorkbenchTab, size = 14) => {
    if (id === 'atlas') return <Compass size={size} />;
    if (id === 'chronicle') return <BookOpen size={size} />;
    if (id === 'xray') return <Radar size={size} />;
    return <SlidersHorizontal size={size} />;
  };

  const primaryJob = state.activeJobs[0];

  return (
    <>
      {/* Non-blocking Parchment Capsule Toasts & Background Job Indicator */}
      {(state.toasts.length > 0 || (!state.workbenchOpen && primaryJob)) && (
        <div class="mg-floating-layer" aria-live="polite">
          {!state.workbenchOpen && primaryJob && (
            <button
              type="button"
              class="mg-job-pill"
              title="点击展开 MemoGraph 记忆手稿查看进度"
              onClick={() => controller.openWorkbench('chronicle')}
            >
              <span class="mg-pulse-dot" />
              <span class="mg-serif" style={{ fontWeight: 700 }}>
                MemoGraph
              </span>
              <span class="mg-mono">#{primaryJob.floorId}</span>
              <span class="mg-hint">
                {JOB_STAGE_LABELS[primaryJob.stage] ?? '处理中'}
                {state.activeJobs.length > 1 ? ` (+${state.activeJobs.length - 1})` : ''}
              </span>
            </button>
          )}

          {state.toasts.map((toast) => (
            <div key={toast.id} class={`mg-toast mg-toast--${toast.level}`}>
              {renderToastIcon(toast.level)}
              <span class="mg-toast-message">{toast.message}</span>
              <button
                type="button"
                class="mg-toast-close"
                aria-label="关闭提示"
                onClick={() => controller.dismissToast(toast.id)}
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Immersive Warm Manuscript Workbench Modal */}
      {state.workbenchOpen && (
        <div
          class="mg-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="MemoGraph 记忆手稿工作台"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              controller.closeWorkbench();
            }
          }}
        >
          <div class="mg-workbench">
            {/* Manuscript Header */}
            <header class="mg-header">
              <div class="mg-brand">
                <div class="mg-brand-seal">
                  <AstrolabeLogo />
                </div>
                <div class="mg-brand-text">
                  <div class="mg-brand-title-row">
                    <h1 class="mg-brand-title">MemoGraph</h1>
                    <span class="mg-context-pill" title={state.chatId ?? '未打开对话'}>
                      {state.characterName || '未选定角色'}
                      {state.chatId ? ` · ${state.chronicle.length} 楼` : ''}
                    </span>
                    {primaryJob && (
                      <span
                        class="mg-badge mg-badge--loop mg-header-job-badge"
                        title={`正在处理 #${primaryJob.floorId}`}
                      >
                        <span class="mg-pulse-dot" style={{ width: '6px', height: '6px' }} />
                        <span class="mg-header-job-text">
                          #{primaryJob.floorId} {JOB_STAGE_LABELS[primaryJob.stage] ?? '处理中'}
                        </span>
                      </span>
                    )}
                  </div>
                  <div class="mg-brand-sub">
                    <span class="mg-brand-sub-en">Warm Archival Manuscript · </span>
                    <span class="mg-brand-sub-zh">高保真网状记忆工作台</span>
                    {state.mvuDetected && (
                      <>
                        {' '}
                        <span class="mg-brand-sub-mvu mg-mono">· MVU 已感知</span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Four-View Navigation */}
              <nav class="mg-nav" aria-label="工作台视图">
                {NAV_TABS.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    class={`mg-nav-tab ${
                      state.activeTab === tab.id ? 'mg-nav-tab--active' : ''
                    }`}
                    onClick={() => controller.setActiveTab(tab.id)}
                  >
                    {renderTabIcon(tab.id)}
                    <span>{tab.zh}</span>
                    <span class="mg-nav-tab-en">{tab.en}</span>
                  </button>
                ))}
              </nav>

              {/* Quick Actions */}
              <div class="mg-header-actions">
                <button
                  type="button"
                  class="mg-btn mg-btn--sm mg-btn--accent mg-extract-btn"
                  disabled={latestExtractableFloor === null || isExtracting}
                  title={
                    latestExtractableFloor !== null
                      ? `一键异步抽取最新楼层 #${latestExtractableFloor}`
                      : '当前无可用楼层'
                  }
                  onClick={handleExtractLatest}
                >
                  {isExtracting ? (
                    <Loader2 size={13} class="mg-spin" />
                  ) : (
                    <Sparkles size={13} />
                  )}
                  <span class="mg-extract-label-full">抽取本楼</span>
                  <span class="mg-extract-label-short">抽取</span>
                </button>

                <button
                  type="button"
                  class={`mg-icon-btn mg-search-shortcut-btn ${
                    searchOpen ? 'mg-icon-btn--active' : ''
                  }`}
                  title="搜索实体、事件或未决伏笔 (/)"
                  aria-label="搜索实体或事件"
                  onClick={() => setSearchOpen((prev) => !prev)}
                >
                  <Search size={14} />
                </button>

                <button
                  type="button"
                  class={`mg-icon-btn mg-log-shortcut-btn ${
                    isDevLogsActive ? 'mg-icon-btn--active' : ''
                  }`}
                  title={
                    devLogAlerts.total > 0
                      ? `开发者日志（${devLogAlerts.errors} 错误 · ${devLogAlerts.warns} 警告）`
                      : `开发者日志（共 ${state.devLogs.length} 条）`
                  }
                  aria-label="打开开发者日志"
                  onClick={handleOpenDevLogs}
                >
                  <Terminal size={14} />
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
                  class="mg-icon-btn"
                  title={
                    state.settings.theme === 'warm_parchment'
                      ? '切换至深夜书房暖墨主题'
                      : '切换至日间羊皮手稿主题'
                  }
                  onClick={handleToggleTheme}
                >
                  {state.settings.theme === 'warm_parchment' ? (
                    <Moon size={15} />
                  ) : (
                    <Sun size={15} />
                  )}
                </button>

                <button
                  type="button"
                  class="mg-icon-btn"
                  title="关闭工作台 (ESC)"
                  onClick={() => controller.closeWorkbench()}
                >
                  <X size={16} />
                </button>
              </div>
            </header>

            {/* Active View Body */}
            <main class="mg-body">
              {state.activeTab === 'atlas' && (
                <div class="mg-atlas-stage">
                  <GraphCanvas
                    graph={state.projectedGraph}
                    chapters={state.chapters}
                    theme={state.settings.theme}
                    maxFloor={scrubberFloor}
                    selection={selection}
                    onSelect={setSelection}
                    lastRecall={state.lastRecall}
                    xrayOverlay={xrayOverlay}
                    onToggleXray={() => setXrayOverlay((v) => !v)}
                    hasExtractPreset={hasExtractPreset}
                    hasChronicleFloors={state.chronicle.length > 0}
                    onGoConfigure={() => {
                      setAtelierSection('llm');
                      controller.setActiveTab('atelier');
                    }}
                    onExtractLatest={handleExtractLatest}
                    isExtracting={isExtracting}
                  />

                  <TimeScrubber
                    chronicle={state.chronicle}
                    truncationPlan={state.truncationPlan}
                    graph={state.projectedGraph}
                    value={scrubberFloor}
                    onChange={setScrubberFloor}
                    hasInspectorOpen={selection !== null}
                  />

                  {selection && (
                    <NodeInspector
                      selection={selection}
                      graph={state.projectedGraph}
                      controller={controller}
                      onSelect={setSelection}
                      onClose={() => setSelection(null)}
                    />
                  )}
                </div>
              )}

              {state.activeTab === 'chronicle' && (
                <ChronicleView
                  chatId={state.chatId}
                  chronicle={state.chronicle}
                  truncationPlan={state.truncationPlan}
                  activeJobs={state.activeJobs}
                  chapters={state.chapters}
                  compactingChapter={state.compactingChapter}
                  extractUserFloors={state.settings.trigger.extractUserFloors}
                  includeFloor0InGraph={state.settings.truncation.includeFloor0InGraph}
                  controller={controller}
                />
              )}

              {state.activeTab === 'xray' && (
                <RecallXRayView
                  lastRecall={state.lastRecall}
                  graph={state.projectedGraph}
                  chapters={state.chapters}
                  settings={state.settings}
                  controller={controller}
                  onInspectInAtlas={handleInspectRecallInAtlas}
                  onOpenRetrievalSettings={() => {
                    setAtelierSection('embedding');
                    controller.setActiveTab('atelier');
                  }}
                />
              )}

              {state.activeTab === 'atelier' && (
                <SettingsView
                  settings={state.settings}
                  characterKey={state.characterKey}
                  characterName={state.characterName}
                  chronicle={state.chronicle}
                  projectedGraph={state.projectedGraph}
                  devLogs={state.devLogs}
                  activeSection={atelierSection}
                  onSectionChange={setAtelierSection}
                  controller={controller}
                />
              )}
            </main>

            {/* Mobile Warm Manuscript Bottom Tab Bar (<= 768px) */}
            <nav class="mg-bottom-nav" aria-label="移动端视图导航">
              {NAV_TABS.map((tab) => {
                const isActive = state.activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    class={`mg-bottom-tab ${isActive ? 'mg-bottom-tab--active' : ''}`}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => controller.setActiveTab(tab.id)}
                  >
                    <span class="mg-bottom-tab-icon">{renderTabIcon(tab.id, 18)}</span>
                    <span class="mg-bottom-tab-label">{tab.shortZh}</span>
                  </button>
                );
              })}
            </nav>

            <GraphSearchModal
              open={searchOpen}
              chatId={state.chatId}
              graph={state.projectedGraph}
              controller={controller}
              onSelect={handleSelectSearchResult}
              onClose={() => setSearchOpen(false)}
            />
          </div>
        </div>
      )}
    </>
  );
}

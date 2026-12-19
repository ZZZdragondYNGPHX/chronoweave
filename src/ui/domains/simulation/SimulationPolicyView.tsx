import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  Eye,
  FileCode2,
  KeyRound,
  Loader2,
  Orbit,
  Radar,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  isCovenantStageEnabledForChat,
  isSentinelEnabledForChat,
  isSimulationEnabledForChat,
  type EpistemicGuardMode,
  type MemoGraphController,
  type MemoGraphRuntimeState,
  type SimulationModulesConfig,
} from '../../../types';
import { FocusDrawer } from '../../components/FocusDrawer';
import { SubViewFrame } from '../../components/SubViewFrame';
import {
  EPISTEMIC_GUARD_MODE_OPTIONS,
  SIM_INJECT_STYLE_OPTIONS,
  SIM_MODULE_ITEMS,
  SIM_SENSITIVITY_OPTIONS,
} from '../../components/labels';

export type SimulationPolicySubView = 'covenant' | 'world';

interface SimulationPolicyViewProps {
  state: MemoGraphRuntimeState;
  controller: MemoGraphController;
  onGoModels: () => void;
  pendingSubView?: SimulationPolicySubView | null;
  onConsumePendingSubView?: () => void;
}

const GUARD_MODES: readonly EpistemicGuardMode[] = [
  'off',
  'advisory_affirmative',
  'scene_partitioned',
  'strict_speaker',
];

const COVENANT_MODULE_TOGGLES = [
  {
    key: 'stageBriefingEnabled',
    label: '注入认知舞台简报',
  },
  {
    key: 'proactiveInitiation',
    label: '允许角色主动发起默契',
  },
  {
    key: 'autoExtractCovenants',
    label: '抽取记忆时自动捕获默契',
  },
  {
    key: 'narrativePacingEnabled',
    label: '适时推进剧情（实验）',
  },
] as const;

const SENTINEL_TIER_TOGGLES: ReadonlyArray<{
  key: 'tier1aEnabled' | 'tier1bEnabled' | 'rerollEnabled' | 'tier2Enabled';
  label: string;
  hint?: string;
}> = [
  {
    key: 'tier1aEnabled',
    label: 'Tier 1A · 生成后快检',
  },
  {
    key: 'tier1bEnabled',
    label: 'Tier 1B · 抽取后审计',
  },
  {
    key: 'rerollEnabled',
    label: '允许一键定向重 Roll',
  },
  {
    key: 'tier2Enabled',
    label: 'Tier 2 · 副模型语义裁判',
    hint: '额外调副模型',
  },
];

export function SimulationPolicyView({
  state,
  controller,
  onGoModels,
  pendingSubView,
  onConsumePendingSubView,
}: SimulationPolicyViewProps) {
  const simSettings = state.settings.simulation;
  const covSettings = state.settings.covenant;
  const sentinelSettings = state.settings.sentinel;
  const chatId = state.chatId;
  const chatSimEnabled = isSimulationEnabledForChat(simSettings, chatId);
  const chatCovEnabled = isCovenantStageEnabledForChat(covSettings, chatId);
  const chatSentinelEnabled = isSentinelEnabledForChat(sentinelSettings, chatId);
  const snapshot =
    state.lastSimulationInjection && state.lastSimulationInjection.chatId === chatId
      ? state.lastSimulationInjection
      : null;

  const [activeSubView, setActiveSubView] = useState<SimulationPolicySubView | null>(
    () => pendingSubView ?? null,
  );
  const [previewDrawerOpen, setPreviewDrawerOpen] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [copied, setCopied] = useState(false);

  const previewSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (pendingSubView) {
      setActiveSubView(pendingSubView);
      onConsumePendingSubView?.();
    }
  }, [pendingSubView, onConsumePendingSubView]);

  useEffect(() => {
    previewSeqRef.current += 1;
    setPreviewDrawerOpen(false);
    setPreviewing(false);
    setCopied(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [chatId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const activeExtractPreset = useMemo(
    () =>
      state.settings.llmPresets.find((p) => p.id === state.settings.activeExtractPresetId) ?? null,
    [state.settings.llmPresets, state.settings.activeExtractPresetId],
  );

  const sensitivityOpt = useMemo(
    () =>
      SIM_SENSITIVITY_OPTIONS.find((opt) => opt.id === simSettings.sensitivity) ??
      SIM_SENSITIVITY_OPTIONS[1],
    [simSettings.sensitivity],
  );

  const injectStyleOpt = useMemo(
    () =>
      SIM_INJECT_STYLE_OPTIONS.find((opt) => opt.id === simSettings.injectStyle) ??
      SIM_INJECT_STYLE_OPTIONS[1],
    [simSettings.injectStyle],
  );

  const enabledSimModules = useMemo(
    () => Object.values(simSettings.modules).filter(Boolean).length,
    [simSettings.modules],
  );

  const updateSim = (
    updater: (
      prev: MemoGraphRuntimeState['settings']['simulation'],
    ) => MemoGraphRuntimeState['settings']['simulation'],
  ) =>
    controller.updateSettings((prev) => ({
      ...prev,
      simulation: updater(prev.simulation),
    }));

  const updateCovenant = (
    updater: (
      prev: MemoGraphRuntimeState['settings']['covenant'],
    ) => MemoGraphRuntimeState['settings']['covenant'],
  ) =>
    controller.updateSettings((prev) => ({
      ...prev,
      covenant: updater(prev.covenant),
    }));

  const updateSentinel = (
    updater: (
      prev: MemoGraphRuntimeState['settings']['sentinel'],
    ) => MemoGraphRuntimeState['settings']['sentinel'],
  ) =>
    controller.updateSettings((prev) => ({
      ...prev,
      sentinel: updater(prev.sentinel),
    }));

  const toggleCovenantForCurrentChat = (enabled: boolean) => {
    if (!chatId) return;
    void updateCovenant((prev) => ({
      ...prev,
      disabledChatIds: enabled
        ? prev.disabledChatIds.filter((id) => id !== chatId)
        : [...new Set([...prev.disabledChatIds, chatId])],
    }));
  };

  const toggleSentinelForCurrentChat = (enabled: boolean) => {
    if (!chatId) return;
    void updateSentinel((prev) => ({
      ...prev,
      disabledChatIds: enabled
        ? prev.disabledChatIds.filter((id) => id !== chatId)
        : [...new Set([...prev.disabledChatIds, chatId])],
    }));
  };

  const handleToggleModule = (key: keyof SimulationModulesConfig) => {
    void updateSim((prev) => ({
      ...prev,
      modules: { ...prev.modules, [key]: !prev.modules[key] },
    }));
  };

  const handleRunPreview = async () => {
    if (!chatId) return;
    const seq = ++previewSeqRef.current;
    setPreviewing(true);
    try {
      await controller.runSimulationInjectionPreview();
    } finally {
      if (previewSeqRef.current === seq) {
        setPreviewing(false);
      }
    }
  };

  const handleOpenPreviewDrawer = () => {
    setPreviewDrawerOpen(true);
    if (chatId && !snapshot && !previewing) {
      void handleRunPreview();
    }
  };

  const handleCopyPrompt = async () => {
    if (!snapshot?.promptText) return;
    const markCopied = () => {
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1600);
    };
    try {
      await navigator.clipboard.writeText(snapshot.promptText);
      markCopied();
    } catch {
      const ta = document.createElement('textarea');
      ta.value = snapshot.promptText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      markCopied();
    }
  };

  const previewDrawer = (
    <FocusDrawer
      open={previewDrawerOpen}
      title="世界推演注入预览"
      width="lg"
      headerBadge={
        snapshot ? (
          <span class="mg-badge mg-badge--entity mg-mono">
            {snapshot.estimatedTokens} / {simSettings.injectTokenBudget}t
          </span>
        ) : undefined
      }
      onClose={() => setPreviewDrawerOpen(false)}
      footer={
        <>
          <span />
          <div class="mg-row" style={{ gap: '8px' }}>
            {snapshot?.promptText && (
              <button type="button" class="mg-btn mg-btn--sm" onClick={() => void handleCopyPrompt()}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
                {copied ? '已复制' : '一键复制'}
              </button>
            )}
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-btn--accent"
              disabled={previewing || !chatId}
              onClick={() => void handleRunPreview()}
            >
              {previewing ? <Loader2 size={13} class="mg-spin" /> : <Radar size={13} />}
              {previewing ? '预览中…' : '刷新预览'}
            </button>
          </div>
        </>
      }
    >
      <div class="mg-col" style={{ gap: '12px' }}>
        {!chatId ? (
          <div class="mg-alert mg-alert--info">
            <span>请先打开对话</span>
          </div>
        ) : !snapshot ? (
          <div class="mg-sim-empty-inline">
            {previewing ? (
              <>
                <Loader2 size={16} class="mg-spin" />
                <span>正在生成预览…</span>
              </>
            ) : (
              <>
                <Eye size={16} style={{ color: 'var(--mg-ink-faint)' }} />
                <span>点击刷新预览</span>
              </>
            )}
          </div>
        ) : (
          <>
            <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
              <span class="mg-badge mg-badge--entity mg-mono">
                占用 {snapshot.estimatedTokens} / {simSettings.injectTokenBudget} tokens
              </span>
              <span class="mg-badge mg-badge--success mg-mono">
                注入条目 {snapshot.injectedItemIds.length}
              </span>
              <span class="mg-badge mg-badge--tom mg-mono">
                已拦截暗流 {snapshot.suppressedLatentCount} 条
              </span>
            </div>

            {snapshot.promptText ? (
              <pre class="mg-wire-pre">{snapshot.promptText}</pre>
            ) : (
              <div class="mg-alert mg-alert--info">
                <span>
                  {!chatSimEnabled
                    ? '当前对话未开启世界推演'
                    : simSettings.injectStyle === 'silent'
                      ? '静默记录模式，不注入正文'
                      : '暂无可注入的外部迹象'}
                </span>
              </div>
            )}
          </>
        )}
      </div>
    </FocusDrawer>
  );

  /* ========================================================================
     SubView 1: Living Covenants & Cognitive Stage Policy
     ======================================================================== */
  if (activeSubView === 'covenant') {
    const covStatusBadge = !covSettings.enabled
      ? { label: '全局关闭', cls: 'mg-badge--muted' }
      : chatId
        ? chatCovEnabled
          ? { label: '当前对话已启用', cls: 'mg-badge--success' }
          : { label: '当前对话已暂停', cls: 'mg-badge--muted' }
        : { label: '全局开启', cls: 'mg-badge--entity' };

    return (
      <>
        <SubViewFrame
          parentLabel="推演策略"
          title="默契与认知舞台策略"
          badge={<span class={`mg-badge ${covStatusBadge.cls}`}>{covStatusBadge.label}</span>}
          actions={
            <button
              type="button"
              class="mg-btn mg-btn--sm"
              onClick={() => controller.setSimulationTab('covenants')}
            >
              <KeyRound size={13} />
              前往默契与舞台
            </button>
          }
          onBack={() => setActiveSubView(null)}
        >
          <div class="mg-col" style={{ gap: '14px' }}>
            {/* Master & Per-chat toggles */}
            <div class="mg-card mg-section-card">
              <div class="mg-col" style={{ gap: '14px' }}>
                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">启用默契与认知舞台（全局）</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={covSettings.enabled}
                    class={`mg-switch ${covSettings.enabled ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateCovenant((prev) => ({ ...prev, enabled: !prev.enabled }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <hr class="mg-divider" />

                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">
                      <span>当前对话启用默契与舞台</span>
                      {chatId && (
                        <span
                          class={`mg-badge ${
                            chatCovEnabled ? 'mg-badge--success' : 'mg-badge--muted'
                          }`}
                        >
                          {chatCovEnabled ? '已启用' : '已暂停'}
                        </span>
                      )}
                    </div>
                    {!chatId && <div class="mg-hint">请先打开对话</div>}
                  </div>
                  <button
                    type="button"
                    role="switch"
                    disabled={!chatId || !covSettings.enabled}
                    aria-checked={chatCovEnabled}
                    class={`mg-switch ${chatCovEnabled ? 'mg-switch--on' : ''}`}
                    onClick={() => toggleCovenantForCurrentChat(!chatCovEnabled)}
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>
              </div>
            </div>

            {/* 4 Capability Toggles */}
            <div class="mg-card mg-section-card">
              <h3 class="mg-section-heading" style={{ marginBottom: '10px', fontSize: '14.5px' }}>
                核心能力开关
              </h3>
              <div class="mg-sim-module-grid">
                {COVENANT_MODULE_TOGGLES.map((item) => {
                  const on = covSettings[item.key];
                  return (
                    <div
                      key={item.key}
                      class={`mg-sim-module-card ${on ? 'mg-sim-module-card--on' : ''}`}
                    >
                      <div class="mg-row-between" style={{ gap: '10px', alignItems: 'flex-start' }}>
                        <div style={{ minWidth: 0 }}>
                          <div class="mg-label">{item.label}</div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-label={item.label}
                          aria-checked={on}
                          class={`mg-switch ${on ? 'mg-switch--on' : ''}`}
                          onClick={() =>
                            void updateCovenant((prev) => ({
                              ...prev,
                              [item.key]: !prev[item.key],
                            }))
                          }
                        >
                          <span class="mg-switch-thumb" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Epistemic Guard + Budget */}
            <div class="mg-card mg-section-card">
              <div class="mg-col" style={{ gap: '16px' }}>
                <div>
                  <h3 class="mg-section-heading" style={{ marginBottom: '10px', fontSize: '14.5px' }}>
                    认知边界防护模式
                  </h3>
                  <div class="mg-mode-cards">
                    {GUARD_MODES.map((mode) => {
                      const opt = EPISTEMIC_GUARD_MODE_OPTIONS[mode];
                      const active = covSettings.epistemicGuardMode === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          aria-pressed={active}
                          class={`mg-mode-card ${active ? 'mg-mode-card--active' : ''}`}
                          onClick={() =>
                            void updateCovenant((prev) => ({
                              ...prev,
                              epistemicGuardMode: mode,
                            }))
                          }
                        >
                          <div class="mg-mode-card-head">
                            <span class="mg-mode-card-title">{opt.label}</span>
                            <span class={`mg-badge ${active ? 'mg-badge--success' : ''}`}>
                              {opt.tag}
                            </span>
                          </div>
                          <div class="mg-mode-card-desc">{opt.desc}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <hr class="mg-divider" />

                {(() => {
                  const nearFloorMaskApplicable =
                    covSettings.epistemicGuardMode === 'scene_partitioned' ||
                    covSettings.epistemicGuardMode === 'strict_speaker';
                  const isScenePartitioned =
                    covSettings.epistemicGuardMode === 'scene_partitioned';
                  const dualPassLocksMasking =
                    isScenePartitioned && covSettings.dualPassIsolatedGeneration;
                  const effectiveMaskExplicitTags =
                    covSettings.maskNearFloorExplicitTags || dualPassLocksMasking;
                  const hasValidDualPassPreset = covSettings.dualPassPresetId
                    ? state.settings.llmPresets.some((p) => p.id === covSettings.dualPassPresetId)
                    : Boolean(activeExtractPreset);

                  return (
                    <>
                      <div class="mg-col" style={{ gap: '12px' }}>
                        <div>
                          <h4
                            class="mg-section-heading"
                            style={{ marginBottom: '2px', fontSize: '14px' }}
                          >
                            近楼层上下文脱敏
                          </h4>
                          {!nearFloorMaskApplicable && (
                            <div class="mg-hint">仅分仓或严格模式可用</div>
                          )}
                        </div>

                        <div class="mg-row-between">
                          <div>
                            <div class="mg-label">剥离近楼层私密块</div>
                            {dualPassLocksMasking && (
                              <div class="mg-hint">Dual-Pass 已锁定开启</div>
                            )}
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-label="剥离近楼层私密块"
                            disabled={!nearFloorMaskApplicable || dualPassLocksMasking}
                            aria-checked={effectiveMaskExplicitTags}
                            class={`mg-switch ${
                              effectiveMaskExplicitTags ? 'mg-switch--on' : ''
                            }`}
                            onClick={() =>
                              void updateCovenant((prev) => ({
                                ...prev,
                                maskNearFloorExplicitTags: !prev.maskNearFloorExplicitTags,
                              }))
                            }
                          >
                            <span class="mg-switch-thumb" />
                          </button>
                        </div>

                        <div class="mg-row-between">
                          <div>
                            <div class="mg-label">剥离中文括号心理描写</div>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-label="剥离中文括号心理描写"
                            disabled={!nearFloorMaskApplicable}
                            aria-checked={covSettings.maskNearFloorParentheticalThoughts}
                            class={`mg-switch ${
                              covSettings.maskNearFloorParentheticalThoughts
                                ? 'mg-switch--on'
                                : ''
                            }`}
                            onClick={() =>
                              void updateCovenant((prev) => ({
                                ...prev,
                                maskNearFloorParentheticalThoughts:
                                  !prev.maskNearFloorParentheticalThoughts,
                              }))
                            }
                          >
                            <span class="mg-switch-thumb" />
                          </button>
                        </div>
                      </div>

                      <hr class="mg-divider" />

                      <div class="mg-col" style={{ gap: '12px' }}>
                        <div>
                          <h4
                            class="mg-section-heading"
                            style={{ marginBottom: '2px', fontSize: '14px' }}
                          >
                            分角色独立生成
                          </h4>
                          {!isScenePartitioned && (
                            <div class="mg-hint">仅在分仓模式下可用</div>
                          )}
                        </div>

                        {isScenePartitioned && (
                          <>
                            <div class="mg-row-between">
                              <div>
                                <div class="mg-label">分角色独立生成（Dual-Pass）</div>
                                <div class="mg-hint">额外调副模型</div>
                              </div>
                              <button
                                type="button"
                                role="switch"
                                aria-label="分角色独立生成（Dual-Pass）"
                                aria-checked={covSettings.dualPassIsolatedGeneration}
                                class={`mg-switch ${
                                  covSettings.dualPassIsolatedGeneration ? 'mg-switch--on' : ''
                                }`}
                                onClick={() =>
                                  void updateCovenant((prev) => {
                                    const nextEnabled = !prev.dualPassIsolatedGeneration;
                                    return {
                                      ...prev,
                                      dualPassIsolatedGeneration: nextEnabled,
                                      ...(nextEnabled ? { maskNearFloorExplicitTags: true } : {}),
                                    };
                                  })
                                }
                              >
                                <span class="mg-switch-thumb" />
                              </button>
                            </div>

                            {covSettings.dualPassIsolatedGeneration && (
                              <>
                                <div class="mg-field">
                                  <label class="mg-label">
                                    <span>独立生成副模型预设</span>
                                  </label>
                                  <select
                                    class="mg-select"
                                    value={covSettings.dualPassPresetId ?? ''}
                                    onChange={(e) => {
                                      const val = (e.target as HTMLSelectElement).value;
                                      void updateCovenant((prev) => ({
                                        ...prev,
                                        dualPassPresetId: val ? val : null,
                                      }));
                                    }}
                                  >
                                    <option value="">跟随记忆抽取模型（默认）</option>
                                    {state.settings.llmPresets.map((preset) => (
                                      <option key={preset.id} value={preset.id}>
                                        {preset.name}
                                      </option>
                                    ))}
                                  </select>
                                </div>

                                {!covSettings.stageBriefingEnabled && (
                                  <div class="mg-alert mg-alert--warning">
                                    <AlertTriangle
                                      size={15}
                                      style={{ flexShrink: 0, marginTop: '2px' }}
                                    />
                                    <div
                                      class="mg-row-between"
                                      style={{ flex: 1, flexWrap: 'wrap', gap: '8px' }}
                                    >
                                      <span>需先开启舞台简报</span>
                                      <button
                                        type="button"
                                        class="mg-btn mg-btn--sm mg-btn--accent"
                                        onClick={() =>
                                          void updateCovenant((prev) => ({
                                            ...prev,
                                            stageBriefingEnabled: true,
                                          }))
                                        }
                                      >
                                        开启舞台简报
                                      </button>
                                    </div>
                                  </div>
                                )}

                                {state.settings.retrieval.mode === 'local_only' && (
                                  <div class="mg-alert mg-alert--warning">
                                    <AlertTriangle
                                      size={15}
                                      style={{ flexShrink: 0, marginTop: '2px' }}
                                    />
                                    <span>纯本地模式不调副模型</span>
                                  </div>
                                )}

                                {!hasValidDualPassPreset && (
                                  <div class="mg-alert mg-alert--warning">
                                    <AlertTriangle
                                      size={15}
                                      style={{ flexShrink: 0, marginTop: '2px' }}
                                    />
                                    <div
                                      class="mg-row-between"
                                      style={{ flex: 1, flexWrap: 'wrap', gap: '8px' }}
                                    >
                                      <span>需配置有效副模型预设</span>
                                      <button
                                        type="button"
                                        class="mg-btn mg-btn--sm mg-btn--accent"
                                        onClick={onGoModels}
                                      >
                                        <Cpu size={13} />
                                        前往模型与渠道
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </>
                            )}
                          </>
                        )}
                      </div>
                    </>
                  );
                })()}

                <hr class="mg-divider" />

                <div class="mg-field">
                  <label class="mg-label">
                    <span>认知舞台独立 Token 预算</span>
                    <span class="mg-mono" style={{ fontWeight: 700 }}>
                      {covSettings.injectTokenBudget} tokens
                    </span>
                  </label>
                  <div class="mg-row">
                    <input
                      type="range"
                      class="mg-range"
                      min={120}
                      max={1600}
                      step={20}
                      value={Math.max(120, Math.min(1600, covSettings.injectTokenBudget))}
                      onInput={(e) =>
                        void updateCovenant((prev) => ({
                          ...prev,
                          injectTokenBudget: Number((e.target as HTMLInputElement).value),
                        }))
                      }
                    />
                    <input
                      type="number"
                      class="mg-input mg-mono"
                      style={{ width: '90px' }}
                      min={120}
                      max={1600}
                      step={20}
                      value={covSettings.injectTokenBudget}
                      onChange={(e) => {
                        const raw = Number((e.target as HTMLInputElement).value);
                        const clamped = Number.isFinite(raw)
                          ? Math.max(120, Math.min(1600, Math.round(raw)))
                          : 480;
                        void updateCovenant((prev) => ({ ...prev, injectTokenBudget: clamped }));
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Independent 3-Tier Continuity Sentinel & Directed Reroll Card */}
            {(() => {
              const hasValidTier2Preset = sentinelSettings.tier2PresetId
                ? state.settings.llmPresets.some((p) => p.id === sentinelSettings.tier2PresetId)
                : Boolean(activeExtractPreset);
              const auditPresetMissing = Boolean(
                sentinelSettings.auditAssistantPresetId &&
                  !state.settings.llmPresets.some(
                    (p) => p.id === sentinelSettings.auditAssistantPresetId,
                  ),
              );

              return (
                <div class="mg-card mg-section-card">
                  <div class="mg-col" style={{ gap: '14px' }}>
                    <div>
                      <h3
                        class="mg-section-heading"
                        style={{ marginBottom: '2px', fontSize: '14.5px' }}
                      >
                        防穿帮哨兵与定向重 Roll
                      </h3>
                    </div>

                    <div class="mg-row-between">
                      <div>
                        <div class="mg-label">
                          <span>当前对话启用哨兵巡检</span>
                          {chatId && (
                            <span
                              class={`mg-badge ${
                                chatSentinelEnabled ? 'mg-badge--success' : 'mg-badge--muted'
                              }`}
                            >
                              {chatSentinelEnabled ? '已启用' : '已暂停'}
                            </span>
                          )}
                        </div>
                        {!chatId && <div class="mg-hint">请先打开对话</div>}
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-label="当前对话启用哨兵巡检"
                        disabled={!chatId}
                        aria-checked={chatSentinelEnabled}
                        class={`mg-switch ${chatSentinelEnabled ? 'mg-switch--on' : ''}`}
                        onClick={() => toggleSentinelForCurrentChat(!chatSentinelEnabled)}
                      >
                        <span class="mg-switch-thumb" />
                      </button>
                    </div>

                    <hr class="mg-divider" />

                    <div class="mg-sim-module-grid">
                      {SENTINEL_TIER_TOGGLES.map((item) => {
                        const on = sentinelSettings[item.key];
                        return (
                          <div
                            key={item.key}
                            class={`mg-sim-module-card ${on ? 'mg-sim-module-card--on' : ''}`}
                          >
                            <div
                              class="mg-row-between"
                              style={{ gap: '10px', alignItems: 'flex-start' }}
                            >
                              <div style={{ minWidth: 0 }}>
                                <div class="mg-label" style={item.hint ? { marginBottom: '2px' } : undefined}>
                                  {item.label}
                                </div>
                                {item.hint && <div class="mg-hint">{item.hint}</div>}
                              </div>
                              <button
                                type="button"
                                role="switch"
                                aria-label={item.label}
                                aria-checked={on}
                                class={`mg-switch ${on ? 'mg-switch--on' : ''}`}
                                onClick={() =>
                                  void updateSentinel((prev) => ({
                                    ...prev,
                                    [item.key]: !prev[item.key],
                                  }))
                                }
                              >
                                <span class="mg-switch-thumb" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {sentinelSettings.tier2Enabled && (
                      <>
                        <hr class="mg-divider" />

                        <div class="mg-field">
                          <label class="mg-label">
                            <span>Tier 2 裁判副模型预设</span>
                          </label>
                          <select
                            class="mg-select"
                            value={sentinelSettings.tier2PresetId ?? ''}
                            onChange={(e) => {
                              const val = (e.target as HTMLSelectElement).value;
                              void updateSentinel((prev) => ({
                                ...prev,
                                tier2PresetId: val ? val : null,
                              }));
                            }}
                          >
                            <option value="">跟随记忆抽取模型（默认）</option>
                            {state.settings.llmPresets.map((preset) => (
                              <option key={preset.id} value={preset.id}>
                                {preset.name}
                              </option>
                            ))}
                          </select>
                        </div>

                        {state.settings.retrieval.mode === 'local_only' && (
                          <div class="mg-alert mg-alert--warning">
                            <AlertTriangle
                              size={15}
                              style={{ flexShrink: 0, marginTop: '2px' }}
                            />
                            <span>纯本地模式将跳过 Tier 2</span>
                          </div>
                        )}

                        {!hasValidTier2Preset && (
                          <div class="mg-alert mg-alert--warning">
                            <AlertTriangle
                              size={15}
                              style={{ flexShrink: 0, marginTop: '2px' }}
                            />
                            <div
                              class="mg-row-between"
                              style={{ flex: 1, flexWrap: 'wrap', gap: '8px' }}
                            >
                              <span>需配置有效副模型预设</span>
                              <button
                                type="button"
                                class="mg-btn mg-btn--sm mg-btn--accent"
                                onClick={onGoModels}
                              >
                                <Cpu size={13} />
                                前往模型与渠道
                              </button>
                            </div>
                          </div>
                        )}
                      </>
                    )}

                    <hr class="mg-divider" />

                    <div class="mg-field">
                      <label class="mg-label">
                        <span>告警复核模型预设</span>
                      </label>
                      <div class="mg-hint">
                        用于哨兵告警界面的模型复核与解读，默认跟随 Tier 2 或记忆抽取模型
                      </div>
                      <select
                        class="mg-select"
                        value={sentinelSettings.auditAssistantPresetId ?? ''}
                        onChange={(e) => {
                          const val = (e.target as HTMLSelectElement).value;
                          void updateSentinel((prev) => ({
                            ...prev,
                            auditAssistantPresetId: val ? val : null,
                          }));
                        }}
                      >
                        <option value="">跟随 Tier 2 / 记忆抽取模型（默认）</option>
                        {auditPresetMissing && sentinelSettings.auditAssistantPresetId && (
                          <option value={sentinelSettings.auditAssistantPresetId} disabled>
                            原选预设已失效（请重新选择）
                          </option>
                        )}
                        {state.settings.llmPresets.map((preset) => (
                          <option key={preset.id} value={preset.id}>
                            {preset.name}
                          </option>
                        ))}
                      </select>
                      {auditPresetMissing && (
                        <div class="mg-hint">原选预设已不存在，请重新选择预设或切换为默认</div>
                      )}
                      {state.settings.retrieval.mode === 'local_only' && (
                        <div class="mg-hint">纯本地模式下不可调用复核模型</div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        </SubViewFrame>
        {previewDrawer}
      </>
    );
  }

  /* ========================================================================
     SubView 2: World Simulation Policy (World Pulse)
     ======================================================================== */
  if (activeSubView === 'world') {
    const simStatusBadge = !simSettings.enabled
      ? { label: '全局关闭', cls: 'mg-badge--muted' }
      : chatId
        ? chatSimEnabled
          ? { label: '当前对话已启用', cls: 'mg-badge--success' }
          : { label: '当前对话已暂停', cls: 'mg-badge--muted' }
        : { label: '全局开启', cls: 'mg-badge--entity' };

    return (
      <>
        <SubViewFrame
          parentLabel="推演策略"
          title="世界推演策略"
          badge={<span class={`mg-badge ${simStatusBadge.cls}`}>{simStatusBadge.label}</span>}
          actions={
            <button
              type="button"
              class="mg-btn mg-btn--sm"
              onClick={handleOpenPreviewDrawer}
            >
              <FileCode2 size={13} />
              预览世界注入
            </button>
          }
          onBack={() => setActiveSubView(null)}
        >
          <div class="mg-col" style={{ gap: '14px' }}>
            {/* Master Controls & API Channel */}
            <div class="mg-card mg-section-card">
              <h3 class="mg-section-heading" style={{ marginBottom: '12px', fontSize: '14.5px' }}>
                总控与推演渠道
              </h3>

              <div class="mg-col" style={{ gap: '14px' }}>
                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">启用世界推演（全局）</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={simSettings.enabled}
                    class={`mg-switch ${simSettings.enabled ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateSim((prev) => ({ ...prev, enabled: !prev.enabled }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <hr class="mg-divider" />

                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">
                      <span>当前对话启用推演</span>
                      {chatId && (
                        <span
                          class={`mg-badge ${
                            chatSimEnabled ? 'mg-badge--success' : 'mg-badge--muted'
                          }`}
                        >
                          {chatSimEnabled ? '已启用' : '已暂停'}
                        </span>
                      )}
                    </div>
                    {!chatId && <div class="mg-hint">请先打开对话</div>}
                  </div>
                  <button
                    type="button"
                    role="switch"
                    disabled={!chatId || !simSettings.enabled}
                    aria-checked={chatSimEnabled}
                    class={`mg-switch ${chatSimEnabled ? 'mg-switch--on' : ''}`}
                    onClick={() => void controller.toggleSimulationForCurrentChat(!chatSimEnabled)}
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <hr class="mg-divider" />

                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">自动世界脉搏</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={simSettings.autoEnabled}
                    class={`mg-switch ${simSettings.autoEnabled ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateSim((prev) => ({ ...prev, autoEnabled: !prev.autoEnabled }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <hr class="mg-divider" />

                <div class="mg-field">
                  <label class="mg-label">
                    <span>推演专用副模型渠道</span>
                  </label>
                  <select
                    class="mg-select"
                    value={simSettings.presetId ?? ''}
                    onChange={(e) => {
                      const val = (e.target as HTMLSelectElement).value;
                      void updateSim((prev) => ({ ...prev, presetId: val ? val : null }));
                    }}
                  >
                    <option value="">
                      跟随记忆抽取渠道（默认
                      {activeExtractPreset ? ` · ${activeExtractPreset.name}` : ''}）
                    </option>
                    {state.settings.llmPresets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.model ? ` (${p.model})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                {state.settings.llmPresets.length === 0 && (
                  <div class="mg-alert mg-alert--warning">
                    <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '8px' }}>
                      <span>需配置副模型预设</span>
                      <button
                        type="button"
                        class="mg-btn mg-btn--sm mg-btn--accent"
                        onClick={onGoModels}
                      >
                        <Cpu size={13} />
                        前往模型与渠道
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Sensitivity + Inject Style + Token Budget */}
            <div class="mg-card mg-section-card">
              <div class="mg-col" style={{ gap: '16px' }}>
                <div>
                  <h3 class="mg-section-heading" style={{ marginBottom: '10px', fontSize: '14.5px' }}>
                    推演节奏模式
                  </h3>
                  <div class="mg-mode-cards">
                    {SIM_SENSITIVITY_OPTIONS.map((opt) => {
                      const active = simSettings.sensitivity === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          class={`mg-mode-card ${active ? 'mg-mode-card--active' : ''}`}
                          onClick={() =>
                            void updateSim((prev) => ({ ...prev, sensitivity: opt.id }))
                          }
                        >
                          <div class="mg-mode-card-head">
                            <span class="mg-mode-card-title">{opt.label}</span>
                            <span class={`mg-badge ${active ? 'mg-badge--success' : ''}`}>
                              {opt.tag}
                            </span>
                          </div>
                          <div class="mg-mode-card-desc">{opt.summary}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <hr class="mg-divider" />

                <div>
                  <h3 class="mg-section-heading" style={{ marginBottom: '10px', fontSize: '14.5px' }}>
                    正文注入风格
                  </h3>
                  <div class="mg-mode-cards">
                    {SIM_INJECT_STYLE_OPTIONS.map((opt) => {
                      const active = simSettings.injectStyle === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          class={`mg-mode-card ${active ? 'mg-mode-card--active' : ''}`}
                          onClick={() =>
                            void updateSim((prev) => ({ ...prev, injectStyle: opt.id }))
                          }
                        >
                          <div class="mg-mode-card-head">
                            <span class="mg-mode-card-title">{opt.label}</span>
                            <span class={`mg-badge ${active ? 'mg-badge--success' : ''}`}>
                              {opt.tag}
                            </span>
                          </div>
                          <div class="mg-mode-card-desc">{opt.summary}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <hr class="mg-divider" />

                <div class="mg-field">
                  <label class="mg-label">
                    <span>推演独立 Token 预算</span>
                    <span class="mg-mono" style={{ fontWeight: 700 }}>
                      {simSettings.injectTokenBudget} tokens
                    </span>
                  </label>
                  <div class="mg-row">
                    <input
                      type="range"
                      class="mg-range"
                      min={0}
                      max={2400}
                      step={50}
                      value={Math.min(2400, simSettings.injectTokenBudget)}
                      onInput={(e) =>
                        void updateSim((prev) => ({
                          ...prev,
                          injectTokenBudget: Number((e.target as HTMLInputElement).value),
                        }))
                      }
                    />
                    <input
                      type="number"
                      class="mg-input mg-mono"
                      style={{ width: '90px' }}
                      min={0}
                      max={8000}
                      step={50}
                      value={simSettings.injectTokenBudget}
                      onInput={(e) => {
                        const val = Math.max(
                          0,
                          Math.round(Number((e.target as HTMLInputElement).value) || 0),
                        );
                        void updateSim((prev) => ({ ...prev, injectTokenBudget: val }));
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Five Sub-Modules */}
            <div class="mg-card mg-section-card">
              <div
                class="mg-row-between"
                style={{ marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}
              >
                <div>
                  <h3 class="mg-section-heading" style={{ marginBottom: '2px', fontSize: '14.5px' }}>
                    子模块独立开关
                  </h3>
                </div>
                <span class="mg-badge mg-mono">已启 {enabledSimModules} / 5</span>
              </div>

              <div class="mg-sim-module-grid">
                {SIM_MODULE_ITEMS.map((mod) => {
                  const on = simSettings.modules[mod.key];
                  return (
                    <div
                      key={mod.key}
                      class={`mg-sim-module-card ${on ? 'mg-sim-module-card--on' : ''}`}
                    >
                      <div class="mg-row-between" style={{ gap: '10px', alignItems: 'flex-start' }}>
                        <div style={{ minWidth: 0 }}>
                          <div class="mg-label">{mod.label}</div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-label={mod.label}
                          aria-checked={on}
                          class={`mg-switch ${on ? 'mg-switch--on' : ''}`}
                          onClick={() => handleToggleModule(mod.key)}
                        >
                          <span class="mg-switch-thumb" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </SubViewFrame>
        {previewDrawer}
      </>
    );
  }

  /* ========================================================================
     Default Hub View: 2-Card Policy Hub + World Injection Preview Drawer
     ======================================================================== */
  const covHubBadge = !covSettings.enabled
    ? { label: '全局关闭', cls: 'mg-badge--muted' }
    : chatId
      ? chatCovEnabled
        ? { label: '本对话启用', cls: 'mg-badge--success' }
        : { label: '本对话暂停', cls: 'mg-badge--muted' }
      : { label: '全局开启', cls: 'mg-badge--entity' };

  const worldHubBadge = !simSettings.enabled
    ? { label: '全局关闭', cls: 'mg-badge--muted' }
    : chatId
      ? chatSimEnabled
        ? { label: '本对话启用', cls: 'mg-badge--success' }
        : { label: '本对话暂停', cls: 'mg-badge--muted' }
      : { label: '全局开启', cls: 'mg-badge--entity' };

  const covGuardLabel = EPISTEMIC_GUARD_MODE_OPTIONS[covSettings.epistemicGuardMode].label;
  const activeSentinelTiers = [
    sentinelSettings.tier1aEnabled ? '1A' : null,
    sentinelSettings.tier1bEnabled ? '1B' : null,
    sentinelSettings.tier2Enabled ? '2' : null,
  ].filter(Boolean);
  const sentinelHubSummary =
    chatId && !chatSentinelEnabled
      ? '哨兵本对话暂停'
      : activeSentinelTiers.length > 0
        ? `哨兵 Tier ${activeSentinelTiers.join('/')}`
        : '哨兵未开启';

  return (
    <div class="mg-page mg-page--narrow">
      <div class="mg-hub-intro" style={{ flexWrap: 'wrap' }}>
        <div>
          <h2 class="mg-section-heading" style={{ marginBottom: '3px' }}>
            推演策略中枢
          </h2>
        </div>

        <button
          type="button"
          class="mg-btn mg-btn--sm mg-btn--accent"
          onClick={handleOpenPreviewDrawer}
        >
          <FileCode2 size={13} />
          预览世界注入
        </button>
      </div>

      <div class="mg-hub-grid" role="list" aria-label="推演策略模块">
        <button
          type="button"
          role="listitem"
          class="mg-hub-card"
          onClick={() => setActiveSubView('covenant')}
        >
          <span class="mg-hub-icon mg-hub-icon--loop" aria-hidden="true">
            <KeyRound size={18} />
          </span>

          <div class="mg-hub-card-main">
            <div class="mg-hub-card-top">
              <strong class="mg-hub-card-title">默契与认知舞台策略</strong>
              <span class={`mg-badge ${covHubBadge.cls}`}>{covHubBadge.label}</span>
            </div>
            <p class="mg-hub-card-summary">
              认知防护：{covGuardLabel} · 独立预算 {covSettings.injectTokenBudget} tokens ·
              舞台简报{covSettings.stageBriefingEnabled ? '开启' : '关闭'} · {sentinelHubSummary}
            </p>
          </div>

          <ChevronRight size={16} class="mg-hub-chevron" aria-hidden="true" />
        </button>

        <button
          type="button"
          role="listitem"
          class="mg-hub-card"
          onClick={() => setActiveSubView('world')}
        >
          <span class="mg-hub-icon mg-hub-icon--event" aria-hidden="true">
            <Orbit size={18} />
          </span>

          <div class="mg-hub-card-main">
            <div class="mg-hub-card-top">
              <strong class="mg-hub-card-title">世界推演策略</strong>
              <span class={`mg-badge ${worldHubBadge.cls}`}>{worldHubBadge.label}</span>
            </div>
            <p class="mg-hub-card-summary">
              {simSettings.autoEnabled ? `自动脉搏（${sensitivityOpt.label}）` : '仅手动触发'} ·{' '}
              {injectStyleOpt.label} · {simSettings.injectTokenBudget}t · 已启 {enabledSimModules}/5
              模块
            </p>
          </div>

          <ChevronRight size={16} class="mg-hub-chevron" aria-hidden="true" />
        </button>
      </div>

      {previewDrawer}
    </div>
  );
}

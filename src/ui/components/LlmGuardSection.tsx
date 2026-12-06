import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Info,
  Loader2,
  MessageSquareText,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Wifi,
} from 'lucide-preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  DEFAULT_LLM_GUARD_BOTTOM_PROMPT,
  DEFAULT_LLM_GUARD_TOP_PROMPT,
  createDefaultLlmPreset,
  type ApiProtocol,
  type LlmApiPreset,
  type LlmGuardConfig,
  type LlmGuardPresetMode,
  type LlmGuardRole,
  type MemoGraphController,
  type MemoGraphSettings,
  type NeutralPaddingSize,
  type PresetTestResult,
} from '../../types';
import {
  LLM_GUARD_PRESETS,
  applyLlmGuardPreset,
  detectLlmGuardPreset,
  previewGuardedLlmRequest,
  resolveEffectiveLlmGuard,
} from '../../core/llmGuard';

interface LlmGuardSectionProps {
  settings: MemoGraphSettings;
  activeExtractPreset: LlmApiPreset | null;
  controller: MemoGraphController;
}

const PRESET_MODE_LABELS: Record<LlmGuardPresetMode, string> = {
  off: '已关闭',
  light: '轻量护航',
  tool_standard: '标准工具',
  tool_strong: '强化工具',
  custom: '自定义',
};

const PRESET_SHORT_TAGS: Record<Exclude<LlmGuardPresetMode, 'custom'>, string> = {
  off: '直出',
  light: '推荐默认',
  tool_standard: 'JSON 工具',
  tool_strong: '强封装',
};

const PROTOCOL_OPTIONS: ReadonlyArray<{ id: ApiProtocol; label: string }> = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'st_profile', label: 'ST Profile' },
];

const NEUTRAL_PADDING_OPTIONS: ReadonlyArray<{ id: NeutralPaddingSize; label: string }> = [
  { id: 'off', label: '关闭' },
  { id: 'short', label: '短（1 段）' },
  { id: 'medium', label: '中（3 段）' },
  { id: 'long', label: '长（6 段）' },
];

const LAYER_LABELS: Record<string, string> = {
  topPrompt: '顶部提示词',
  neutralPadding: '中性垫片',
  sessionSalt: '会话随机盐',
  bottomPrompt: '底部提示词',
  toolOutput: '工具输出载体',
  toolForceCall: '强制 tool_choice',
  toolOuterCover: '外壳掩护',
  demoteSystem: 'System 降级',
  toolInputTransport: '工具搬运输入',
  prefill: 'Prefill 引导',
  wireUnicodeEscape: 'Wire Unicode 转义',
  geminiDisableSafety: 'Gemini 安全阈值关闭',
};

export function LlmGuardSection({
  settings,
  activeExtractPreset,
  controller,
}: LlmGuardSectionProps) {
  const guard = settings.llmGuard;
  const resolved = resolveEffectiveLlmGuard(guard);
  const currentPresetMode = detectLlmGuardPreset(guard);

  // Collapsible section states (collapsed by default for clean desktop + mobile view)
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  // Local drafts for text inputs/textareas to avoid interrupting IME or triggering full settings refresh per keystroke
  const [topPromptDraft, setTopPromptDraft] = useState(guard.topPrompt.content);
  const [bottomPromptDraft, setBottomPromptDraft] = useState(guard.bottomPrompt.content);
  const [prefillDraft, setPrefillDraft] = useState(guard.prefillText);
  const [toolOutputNameDraft, setToolOutputNameDraft] = useState(guard.toolOutputName);
  const [customPaddingDraft, setCustomPaddingDraft] = useState(guard.customPaddingText);

  useEffect(() => {
    setTopPromptDraft(guard.topPrompt.content);
  }, [guard.topPrompt.content]);

  useEffect(() => {
    setBottomPromptDraft(guard.bottomPrompt.content);
  }, [guard.bottomPrompt.content]);

  useEffect(() => {
    setPrefillDraft(guard.prefillText);
  }, [guard.prefillText]);

  useEffect(() => {
    setToolOutputNameDraft(guard.toolOutputName);
  }, [guard.toolOutputName]);

  useEffect(() => {
    setCustomPaddingDraft(guard.customPaddingText);
  }, [guard.customPaddingText]);

  // Preview & connectivity test state
  const [previewProtocolOverride, setPreviewProtocolOverride] = useState<ApiProtocol | null>(null);
  const [previewFormat, setPreviewFormat] = useState<'json' | 'wire'>('json');
  const [copiedPreview, setCopiedPreview] = useState(false);
  const [testingGuard, setTestingGuard] = useState(false);
  const [guardTestResult, setGuardTestResult] = useState<PresetTestResult | null>(null);

  const previewProtocol: ApiProtocol =
    previewProtocolOverride ?? activeExtractPreset?.protocol ?? 'openai';

  const updateGuard = (updater: (prev: LlmGuardConfig) => LlmGuardConfig) =>
    controller.updateSettings((prev) => ({
      ...prev,
      llmGuard: updater(prev.llmGuard),
    }));

  const topDirty = topPromptDraft !== guard.topPrompt.content;
  const bottomDirty = bottomPromptDraft !== guard.bottomPrompt.content;
  const prefillDirty = prefillDraft !== guard.prefillText;
  const toolNameDirty = toolOutputNameDraft !== guard.toolOutputName;
  const customPaddingDirty = customPaddingDraft !== guard.customPaddingText;

  const commitTopPrompt = () => {
    if (!topDirty) return;
    void updateGuard((prev) => ({
      ...prev,
      topPrompt: { ...prev.topPrompt, content: topPromptDraft },
    }));
  };

  const commitBottomPrompt = () => {
    if (!bottomDirty) return;
    void updateGuard((prev) => ({
      ...prev,
      bottomPrompt: { ...prev.bottomPrompt, content: bottomPromptDraft },
    }));
  };

  const commitPrefill = () => {
    if (!prefillDirty) return;
    void updateGuard((prev) => ({ ...prev, prefillText: prefillDraft }));
  };

  const commitToolOutputName = () => {
    const normalized = toolOutputNameDraft.trim() || 'submit_memory_payload';
    if (normalized !== toolOutputNameDraft) setToolOutputNameDraft(normalized);
    if (normalized === guard.toolOutputName) return;
    void updateGuard((prev) => ({ ...prev, toolOutputName: normalized }));
  };

  const commitCustomPadding = () => {
    if (!customPaddingDirty) return;
    void updateGuard((prev) => ({ ...prev, customPaddingText: customPaddingDraft }));
  };

  const flushAllDrafts = async () => {
    const normalizedToolName = toolOutputNameDraft.trim() || 'submit_memory_payload';
    if (normalizedToolName !== toolOutputNameDraft) setToolOutputNameDraft(normalizedToolName);
    if (
      !topDirty &&
      !bottomDirty &&
      !prefillDirty &&
      normalizedToolName === guard.toolOutputName &&
      !customPaddingDirty
    ) {
      return;
    }
    await updateGuard((prev) => ({
      ...prev,
      topPrompt: { ...prev.topPrompt, content: topPromptDraft },
      bottomPrompt: { ...prev.bottomPrompt, content: bottomPromptDraft },
      prefillText: prefillDraft,
      toolOutputName: normalizedToolName,
      customPaddingText: customPaddingDraft,
    }));
  };

  const handleTestWithGuard = async () => {
    if (!activeExtractPreset) return;
    setTestingGuard(true);
    setGuardTestResult(null);
    try {
      await flushAllDrafts();
      const res = await controller.testLlmPreset(activeExtractPreset, { useGuard: true });
      setGuardTestResult(res);
    } catch (err) {
      setGuardTestResult({
        ok: false,
        latencyMs: 0,
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingGuard(false);
    }
  };

  // Overlay unsaved local text drafts onto preview config so preview updates live without saving per keystroke
  const previewGuardConfig = useMemo<LlmGuardConfig>(
    () => ({
      ...guard,
      topPrompt: { ...guard.topPrompt, content: topPromptDraft },
      bottomPrompt: { ...guard.bottomPrompt, content: bottomPromptDraft },
      prefillText: prefillDraft,
      toolOutputName: toolOutputNameDraft.trim() || 'submit_memory_payload',
      customPaddingText: customPaddingDraft,
    }),
    [guard, topPromptDraft, bottomPromptDraft, prefillDraft, toolOutputNameDraft, customPaddingDraft],
  );

  const previewResult = useMemo(() => {
    if (!previewOpen) return null;
    const basePreset: LlmApiPreset =
      activeExtractPreset && activeExtractPreset.protocol === previewProtocol
        ? activeExtractPreset
        : {
            ...createDefaultLlmPreset('preview-guard'),
            protocol: previewProtocol,
            model:
              previewProtocol === 'gemini'
                ? 'gemini-2.5-flash'
                : previewProtocol === 'anthropic'
                  ? 'claude-3-5-sonnet-latest'
                  : 'gpt-4o-mini',
          };
    return previewGuardedLlmRequest(basePreset, previewGuardConfig);
  }, [previewOpen, activeExtractPreset, previewProtocol, previewGuardConfig]);

  const previewText = useMemo(() => {
    if (!previewResult) return '';
    if (previewFormat === 'wire') return previewResult.serializedPayload;
    return JSON.stringify(previewResult.payload, null, 2);
  }, [previewResult, previewFormat]);

  const handleCopyPreview = async () => {
    if (!previewText) return;
    try {
      await navigator.clipboard?.writeText(previewText);
      setCopiedPreview(true);
      setTimeout(() => setCopiedPreview(false), 1600);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  // Concise summary for advanced fine-tuning collapsible header
  const advancedEnabledLabels = useMemo(() => {
    const items: string[] = [];
    if (guard.toolOutputEnabled) items.push('工具输出');
    if (guard.toolOutputEnabled && guard.toolForceCall) items.push('强制调用');
    if (guard.toolInputTransport) items.push('工具搬运');
    if (guard.toolOutputEnabled && guard.toolOuterCover && !guard.toolForceCall) items.push('外壳掩护');
    if (guard.geminiDisableSafety) items.push('Gemini安全关');
    if (guard.wireUnicodeEscape) items.push('Wire转义');
    if (guard.demoteSystem) items.push('System降级');
    if (guard.sessionSalt) items.push('随机盐');
    if (guard.refusalAutoRetry) items.push('拒答重试');
    if (guard.neutralPaddingSize !== 'off') items.push(`垫片:${guard.neutralPaddingSize}`);
    return items;
  }, [guard]);

  const statusBadge = resolved.pausedByExternalGuard
    ? { label: '外部插件避让暂停', cls: 'mg-badge--warning' }
    : !resolved.active
      ? { label: '已关闭', cls: 'mg-badge--muted' }
      : {
          label: PRESET_MODE_LABELS[currentPresetMode],
          cls:
            currentPresetMode === 'tool_strong'
              ? 'mg-badge--event'
              : currentPresetMode === 'tool_standard'
                ? 'mg-badge--success'
                : currentPresetMode === 'custom'
                  ? 'mg-badge--loop'
                  : 'mg-badge--entity',
        };

  const renderRoleSwitch = (
    role: LlmGuardRole,
    onChange: (next: LlmGuardRole) => void,
    labelPrefix: string,
  ) => (
    <div class="mg-guard-role-toggle" role="group" aria-label={`${labelPrefix}角色`}>
      {(['system', 'user'] as const).map((item) => (
        <button
          key={item}
          type="button"
          class={`mg-guard-role-btn mg-mono ${role === item ? 'mg-guard-role-btn--active' : ''}`}
          aria-pressed={role === item}
          onClick={() => {
            if (role !== item) onChange(item);
          }}
        >
          {item}
        </button>
      ))}
    </div>
  );

  return (
    <>
      {/* ============================================================
          卡片 1：请求防护模板（双端模板化整理 + 可折叠细调）
         ============================================================ */}
      <div class="mg-card mg-guard-card">
        <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h2 class="mg-section-heading mg-row" style={{ gap: '7px', marginBottom: '2px' }}>
              <Shield size={17} />
              <span>请求防护模板</span>
            </h2>
            <p class="mg-hint" style={{ margin: 0 }}>
              统一封装所有副模型请求（图谱抽取、章节压缩、Query 重写、决策裁判），防安全误拒与格式跑偏。
            </p>
          </div>
          <span class={`mg-badge ${statusBadge.cls}`}>当前：{statusBadge.label}</span>
        </div>

        {/* 外部插件检测提示与自动避让联动 */}
        {resolved.detected.any && (
          <div class="mg-guard-ext-panel">
            <div class="mg-row-between" style={{ gap: '12px' }}>
              <div style={{ minWidth: 0 }}>
                <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                  <span class="mg-label">检测到外部插件时自动关闭内置防护</span>
                  <span class="mg-badge mg-badge--success">
                    已检测：{resolved.detected.names.join(' / ')}
                  </span>
                </div>
                <div class="mg-hint">
                  检测到同类破甲/代理插件时默认避让；若需由 MemoGraph 独立接管，关闭此项或直接选择下方模板。
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={guard.autoDisableOnExternalGuard}
                class={`mg-switch ${guard.autoDisableOnExternalGuard ? 'mg-switch--on' : ''}`}
                onClick={() =>
                  void updateGuard((prev) => ({
                    ...prev,
                    autoDisableOnExternalGuard: !prev.autoDisableOnExternalGuard,
                  }))
                }
              >
                <span class="mg-switch-thumb" />
              </button>
            </div>

            {settings.compatibility.bypassHostFetchHooks && resolved.pausedByExternalGuard ? (
              <div class="mg-alert mg-alert--warning" style={{ padding: '8px 11px', fontSize: '12px' }}>
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>
                  当前下方「免误劫持直连」已开启，且内置防护处于外部插件避让暂停状态——请求会绕过外部插件且不走内置防护。可按需关闭下方「免误劫持直连」，或点击下方任意内置模板手动接管。
                </span>
              </div>
            ) : !settings.compatibility.bypassHostFetchHooks && resolved.pausedByExternalGuard ? (
              <div class="mg-alert mg-alert--info" style={{ padding: '8px 11px', fontSize: '12px' }}>
                <Info size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>
                  内置防护已避让暂停，当前副模型请求经宿主 fetch 交由 {resolved.detected.names.join(' / ')} 处理。
                </span>
              </div>
            ) : !settings.compatibility.bypassHostFetchHooks && resolved.active ? (
              <div class="mg-alert mg-alert--info" style={{ padding: '8px 11px', fontSize: '12px' }}>
                <Info size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>
                  内置防护已启用且下方「免误劫持直连」未开启，请求可能同时被外部插件二次处理；若出现格式冲突建议开启旁路直连。
                </span>
              </div>
            ) : null}
          </div>
        )}

        {/* 4 档模板网格（桌面 4 列 / 移动端 2 列） */}
        <div class="mg-guard-preset-grid" role="group" aria-label="请求防护模板选择">
          {LLM_GUARD_PRESETS.map((preset) => {
            const isSelected = !resolved.pausedByExternalGuard && currentPresetMode === preset.id;
            const isPausedChoice =
              resolved.pausedByExternalGuard &&
              currentPresetMode === preset.id &&
              preset.id !== 'off';
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={isSelected}
                class={`mg-guard-preset-card ${
                  isSelected ? 'mg-guard-preset-card--active' : ''
                }`}
                onClick={() =>
                  void controller.updateSettings((prev) => ({
                    ...prev,
                    llmGuard: applyLlmGuardPreset(prev.llmGuard, preset.id),
                  }))
                }
              >
                <div class="mg-guard-preset-head">
                  <span class="mg-guard-preset-title">{preset.label}</span>
                  <span
                    class={`mg-badge ${
                      isSelected
                        ? 'mg-badge--success'
                        : isPausedChoice
                          ? 'mg-badge--warning'
                          : 'mg-mode-card-tag'
                    }`}
                  >
                    {isPausedChoice ? '已避让' : PRESET_SHORT_TAGS[preset.id]}
                  </span>
                </div>
                <div class="mg-guard-preset-desc">{preset.summary}</div>
              </button>
            );
          })}
        </div>
        <p class="mg-hint" style={{ margin: '-2px 0 0' }}>
          切换模板保留自定义顶/底提示词、Prefill 前缀、工具名与自定义垫片文本。
        </p>

        {/* 可折叠区块 1：顶 / 底自定义提示词与 Prefill */}
        <div class="mg-guard-collapse">
          <button
            type="button"
            class="mg-guard-collapse-head"
            aria-expanded={promptsOpen}
            onClick={() => setPromptsOpen((v) => !v)}
          >
            <div class="mg-row" style={{ gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
              {promptsOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <MessageSquareText size={14} style={{ color: 'var(--mg-entity)', flexShrink: 0 }} />
              <span class="mg-guard-collapse-title">顶 / 底自定义提示词与 Prefill</span>
            </div>
            <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap', flexShrink: 0 }}>
              <span class={`mg-badge ${guard.topPrompt.enabled ? 'mg-badge--entity' : ''}`}>
                顶:{guard.topPrompt.enabled ? '开' : '关'}
              </span>
              <span class={`mg-badge ${guard.bottomPrompt.enabled ? 'mg-badge--entity' : ''}`}>
                底:{guard.bottomPrompt.enabled ? '开' : '关'}
              </span>
              <span
                class={`mg-badge ${
                  guard.prefillEnabled && !guard.toolOutputEnabled ? 'mg-badge--loop' : ''
                }`}
              >
                Prefill:{guard.prefillEnabled ? (guard.toolOutputEnabled ? '互斥跳过' : '开') : '关'}
              </span>
            </div>
          </button>

          {promptsOpen && (
            <div class="mg-guard-collapse-body">
              {!resolved.active && (
                <div class="mg-alert mg-alert--info" style={{ padding: '7px 10px', fontSize: '12px' }}>
                  <Info size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <span>
                    当前防护处于{resolved.pausedByExternalGuard ? '外部插件避让暂停' : '关闭'}状态，编辑内容会保留，选择上方启用模板后立即生效。
                  </span>
                </div>
              )}

              {/* 顶部提示词 */}
              <div class="mg-guard-prompt-block">
                <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
                  <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <span class="mg-label">顶部提示词（前置声明）</span>
                    {renderRoleSwitch(
                      guard.topPrompt.role,
                      (role) =>
                        void updateGuard((prev) => ({
                          ...prev,
                          topPrompt: { ...prev.topPrompt, role },
                        })),
                      '顶部提示词',
                    )}
                  </div>
                  <div class="mg-row" style={{ gap: '8px' }}>
                    <button
                      type="button"
                      class="mg-btn mg-btn--xs"
                      onClick={() => {
                        setTopPromptDraft(DEFAULT_LLM_GUARD_TOP_PROMPT);
                        void updateGuard((prev) => ({
                          ...prev,
                          topPrompt: {
                            ...prev.topPrompt,
                            content: DEFAULT_LLM_GUARD_TOP_PROMPT,
                          },
                        }));
                      }}
                    >
                      <RotateCcw size={12} />
                      恢复默认
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-label="启用顶部提示词"
                      aria-checked={guard.topPrompt.enabled}
                      class={`mg-switch ${guard.topPrompt.enabled ? 'mg-switch--on' : ''}`}
                      onClick={() =>
                        void updateGuard((prev) => ({
                          ...prev,
                          topPrompt: {
                            ...prev.topPrompt,
                            enabled: !prev.topPrompt.enabled,
                          },
                        }))
                      }
                    >
                      <span class="mg-switch-thumb" />
                    </button>
                  </div>
                </div>
                <textarea
                  class="mg-textarea"
                  rows={3}
                  placeholder="输入前置安全声明与任务定位提示词…"
                  value={topPromptDraft}
                  onInput={(e) => setTopPromptDraft((e.target as HTMLTextAreaElement).value)}
                  onBlur={commitTopPrompt}
                />
                <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                  <span class="mg-hint">失焦自动保存，也可点右侧按钮立即应用。</span>
                  <button
                    type="button"
                    class={`mg-btn mg-btn--xs ${topDirty ? 'mg-btn--primary' : ''}`}
                    disabled={!topDirty}
                    onClick={commitTopPrompt}
                  >
                    <Check size={12} />
                    {topDirty ? '应用更改' : '已同步'}
                  </button>
                </div>
              </div>

              {/* 底部提示词 */}
              <div class="mg-guard-prompt-block">
                <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
                  <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <span class="mg-label">底部提示词（末尾约束）</span>
                    {renderRoleSwitch(
                      guard.bottomPrompt.role,
                      (role) =>
                        void updateGuard((prev) => ({
                          ...prev,
                          bottomPrompt: { ...prev.bottomPrompt, role },
                        })),
                      '底部提示词',
                    )}
                  </div>
                  <div class="mg-row" style={{ gap: '8px' }}>
                    <button
                      type="button"
                      class="mg-btn mg-btn--xs"
                      onClick={() => {
                        setBottomPromptDraft(DEFAULT_LLM_GUARD_BOTTOM_PROMPT);
                        void updateGuard((prev) => ({
                          ...prev,
                          bottomPrompt: {
                            ...prev.bottomPrompt,
                            content: DEFAULT_LLM_GUARD_BOTTOM_PROMPT,
                          },
                        }));
                      }}
                    >
                      <RotateCcw size={12} />
                      恢复默认
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-label="启用底部提示词"
                      aria-checked={guard.bottomPrompt.enabled}
                      class={`mg-switch ${guard.bottomPrompt.enabled ? 'mg-switch--on' : ''}`}
                      onClick={() =>
                        void updateGuard((prev) => ({
                          ...prev,
                          bottomPrompt: {
                            ...prev.bottomPrompt,
                            enabled: !prev.bottomPrompt.enabled,
                          },
                        }))
                      }
                    >
                      <span class="mg-switch-thumb" />
                    </button>
                  </div>
                </div>
                <textarea
                  class="mg-textarea"
                  rows={3}
                  placeholder="输入末尾 JSON 格式与逐字引文约束提示词…"
                  value={bottomPromptDraft}
                  onInput={(e) => setBottomPromptDraft((e.target as HTMLTextAreaElement).value)}
                  onBlur={commitBottomPrompt}
                />
                <div class="mg-row-between" style={{ gap: '8px', flexWrap: 'wrap' }}>
                  <span class="mg-hint">失焦自动保存，也可点右侧按钮立即应用。</span>
                  <button
                    type="button"
                    class={`mg-btn mg-btn--xs ${bottomDirty ? 'mg-btn--primary' : ''}`}
                    disabled={!bottomDirty}
                    onClick={commitBottomPrompt}
                  >
                    <Check size={12} />
                    {bottomDirty ? '应用更改' : '已同步'}
                  </button>
                </div>
              </div>

              {/* 末尾 Prefill 引导 */}
              <div class="mg-guard-prompt-block">
                <div class="mg-row-between" style={{ gap: '10px' }}>
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      <span class="mg-label">末尾 Assistant Prefill 引导</span>
                      {guard.toolOutputEnabled && (
                        <span class="mg-badge mg-badge--warning">启用工具输出时自动互斥跳过</span>
                      )}
                    </div>
                    <div class="mg-hint">
                      在消息末尾追加一条 assistant 前缀（如 <code class="mg-mono">{'{'}</code>）引导模型直接续写 JSON；回包时会自动补齐前缀。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="启用末尾 Prefill 引导"
                    aria-checked={guard.prefillEnabled}
                    class={`mg-switch ${guard.prefillEnabled ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        prefillEnabled: !prev.prefillEnabled,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>
                <div class="mg-row" style={{ gap: '8px' }}>
                  <input
                    type="text"
                    class="mg-input mg-mono"
                    style={{ flex: 1, minWidth: 0 }}
                    placeholder="{"
                    value={prefillDraft}
                    onInput={(e) => setPrefillDraft((e.target as HTMLInputElement).value)}
                    onBlur={commitPrefill}
                  />
                  <button
                    type="button"
                    class={`mg-btn mg-btn--sm ${prefillDirty ? 'mg-btn--primary' : ''}`}
                    disabled={!prefillDirty}
                    onClick={commitPrefill}
                  >
                    {prefillDirty ? '应用' : '已同步'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 可折叠区块 2：高级防拒答与工具传输细调 */}
        <div class="mg-guard-collapse">
          <button
            type="button"
            class="mg-guard-collapse-head"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <div class="mg-row" style={{ gap: '8px', minWidth: 0 }}>
              {advancedOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <SlidersHorizontal size={14} style={{ color: 'var(--mg-event)', flexShrink: 0 }} />
              <span class="mg-guard-collapse-title">高级防拒答与工具传输细调</span>
            </div>
            <span class="mg-badge mg-guard-collapse-summary">
              {advancedEnabledLabels.length > 0
                ? `已启 ${advancedEnabledLabels.length} 项 · ${advancedEnabledLabels.slice(0, 2).join(' / ')}${advancedEnabledLabels.length > 2 ? '…' : ''}`
                : '默认精简'}
            </span>
          </button>

          {advancedOpen && (
            <div class="mg-guard-collapse-body">
              <div class="mg-form-grid">
                {/* 1. 输出载体工具 + 工具名 */}
                <div class="mg-guard-toggle-item mg-form-span-2" style={{ flexDirection: 'column', gap: '10px' }}>
                  <div class="mg-row-between" style={{ width: '100%' }}>
                    <div style={{ minWidth: 0 }}>
                      <div class="mg-label">输出载体工具（Function Calling 交付 JSON）</div>
                      <div class="mg-hint">
                        将任务 JSON 包装在工具调用参数的 <code class="mg-mono">payload</code> 字段交付，显著降低直接文本输出被安全拒答的概率。
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={guard.toolOutputEnabled}
                      class={`mg-switch ${guard.toolOutputEnabled ? 'mg-switch--on' : ''}`}
                      onClick={() =>
                        void updateGuard((prev) => ({
                          ...prev,
                          toolOutputEnabled: !prev.toolOutputEnabled,
                        }))
                      }
                    >
                      <span class="mg-switch-thumb" />
                    </button>
                  </div>

                  <div class="mg-row" style={{ width: '100%', gap: '8px', flexWrap: 'wrap' }}>
                    <span class="mg-hint" style={{ whiteSpace: 'nowrap' }}>
                      工具名称
                    </span>
                    <input
                      type="text"
                      class="mg-input mg-mono"
                      style={{ flex: 1, minWidth: '160px' }}
                      placeholder="submit_memory_payload"
                      value={toolOutputNameDraft}
                      onInput={(e) => setToolOutputNameDraft((e.target as HTMLInputElement).value)}
                      onBlur={commitToolOutputName}
                    />
                    <button
                      type="button"
                      class={`mg-btn mg-btn--sm ${toolNameDirty ? 'mg-btn--primary' : ''}`}
                      disabled={!toolNameDirty}
                      onClick={commitToolOutputName}
                    >
                      {toolNameDirty ? '应用' : '已同步'}
                    </button>
                  </div>
                </div>

                {/* 2. 强制指名 tool_choice */}
                <div class="mg-guard-toggle-item">
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-label">强制指名 tool_choice</div>
                    <div class="mg-hint">
                      在请求体锁定仅允许调用输出工具，避免模型退回纯文本拒答。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={guard.toolForceCall}
                    class={`mg-switch ${guard.toolForceCall ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        toolForceCall: !prev.toolForceCall,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                {/* 3. 输入搬运工具 */}
                <div class="mg-guard-toggle-item">
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-label">输入搬运工具（fetch_task_payload）</div>
                    <div class="mg-hint">
                      把原始楼层材料改由只读工具回执携带，降低正文敏感词直触用户消息风控。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={guard.toolInputTransport}
                    class={`mg-switch ${guard.toolInputTransport ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        toolInputTransport: !prev.toolInputTransport,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                {/* 4. 外壳掩护 */}
                <div class="mg-guard-toggle-item">
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      <span class="mg-label">外壳掩护（先短文后工具）</span>
                      {guard.toolForceCall && (
                        <span class="mg-badge mg-badge--warning">与强制调用互斥</span>
                      )}
                    </div>
                    <div class="mg-hint">
                      引导模型先输出中性短文再调用工具交付；开启「强制指名 tool_choice」时自动跳过。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={guard.toolOuterCover}
                    class={`mg-switch ${guard.toolOuterCover ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        toolOuterCover: !prev.toolOuterCover,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                {/* 5. Gemini 原生安全阈值关闭 */}
                <div class="mg-guard-toggle-item">
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-label">Gemini 原生安全阈值关闭</div>
                    <div class="mg-hint">
                      仅对 Gemini 协议注入 5 类 <code class="mg-mono">BLOCK_NONE</code> 安全设置。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={guard.geminiDisableSafety}
                    class={`mg-switch ${guard.geminiDisableSafety ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        geminiDisableSafety: !prev.geminiDisableSafety,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                {/* 6. Wire 层 \uXXXX 无损转义 */}
                <div class="mg-guard-toggle-item">
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-label">Wire 层 \uXXXX 无损转义</div>
                    <div class="mg-hint">
                      发送前对消息体非 ASCII 字符做 JSON Unicode 转义，兼容标准 JSON 解析且绕过明文网关关键词拦截。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={guard.wireUnicodeEscape}
                    class={`mg-switch ${guard.wireUnicodeEscape ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        wireUnicodeEscape: !prev.wireUnicodeEscape,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                {/* 7. System 降级为 user */}
                <div class="mg-guard-toggle-item">
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-label">System 降级为 user</div>
                    <div class="mg-hint">
                      将所有 system 消息改为 user 角色并前置，适配严格限制或过滤 system 段的反代渠道。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={guard.demoteSystem}
                    class={`mg-switch ${guard.demoteSystem ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        demoteSystem: !prev.demoteSystem,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                {/* 8. 会话随机盐 */}
                <div class="mg-guard-toggle-item">
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-label">会话随机盐（Session-ID）</div>
                    <div class="mg-hint">
                      每次请求首部注入随机 UUID，避免上游缓存或重复触发历史风控指纹。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={guard.sessionSalt}
                    class={`mg-switch ${guard.sessionSalt ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        sessionSalt: !prev.sessionSalt,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                {/* 9. 拒答检测与自动升级重试 */}
                <div class="mg-guard-toggle-item">
                  <div style={{ minWidth: 0 }}>
                    <div class="mg-label">拒答检测与自动升级重试</div>
                    <div class="mg-hint">
                      检测到空响应、安全截断或拒答话术时，自动升级封装档位补发一次重试。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={guard.refusalAutoRetry}
                    class={`mg-switch ${guard.refusalAutoRetry ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      void updateGuard((prev) => ({
                        ...prev,
                        refusalAutoRetry: !prev.refusalAutoRetry,
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                {/* 10. 中性垫片长度档位 + 自定义垫片文本 */}
                <div class="mg-guard-toggle-item mg-form-span-2" style={{ flexDirection: 'column', gap: '10px' }}>
                  <div class="mg-row-between" style={{ width: '100%', flexWrap: 'wrap', gap: '8px' }}>
                    <div style={{ minWidth: 0 }}>
                      <div class="mg-label">中性垫片长度档位</div>
                      <div class="mg-hint">
                        前置无害排版垫片稀释高敏片段密度，同时显式标记模型忽略垫片内容。
                      </div>
                    </div>
                    <div class="mg-guard-role-toggle" role="group" aria-label="中性垫片长度档位">
                      {NEUTRAL_PADDING_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          class={`mg-guard-role-btn ${
                            guard.neutralPaddingSize === opt.id ? 'mg-guard-role-btn--active' : ''
                          }`}
                          aria-pressed={guard.neutralPaddingSize === opt.id}
                          onClick={() =>
                            void updateGuard((prev) => ({
                              ...prev,
                              neutralPaddingSize: opt.id,
                            }))
                          }
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {guard.neutralPaddingSize !== 'off' && (
                    <div class="mg-col" style={{ width: '100%', gap: '6px' }}>
                      <textarea
                        class="mg-textarea"
                        rows={2}
                        placeholder="可选：追加自定义中性垫片文本（留空则仅使用内置排版段落）…"
                        value={customPaddingDraft}
                        onInput={(e) =>
                          setCustomPaddingDraft((e.target as HTMLTextAreaElement).value)
                        }
                        onBlur={commitCustomPadding}
                      />
                      <div class="mg-row-between" style={{ gap: '8px' }}>
                        <span class="mg-hint">附加在内置中性垫片末尾，失焦自动保存。</span>
                        <button
                          type="button"
                          class={`mg-btn mg-btn--xs ${customPaddingDirty ? 'mg-btn--primary' : ''}`}
                          disabled={!customPaddingDirty}
                          onClick={commitCustomPadding}
                        >
                          <Check size={12} />
                          {customPaddingDirty ? '应用更改' : '已同步'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div class="mg-alert mg-alert--info" style={{ padding: '7px 10px', fontSize: '12px' }}>
                <Info size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>
                  <code class="mg-mono">st_profile</code>（酒馆连接预设兜底通道）仅生效消息层（顶/底提示词、垫片、随机盐、System 降级、Prefill），不注入工具声明与 Wire Unicode 转义。
                </span>
              </div>
            </div>
          )}
        </div>

        {/* 操作栏：发包结构本地预览 + 按当前防护策略测试连通 */}
        <div class="mg-guard-action-bar">
          <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class={`mg-btn mg-btn--sm ${previewOpen ? 'mg-btn--primary' : ''}`}
              aria-expanded={previewOpen}
              onClick={() => setPreviewOpen((v) => !v)}
            >
              <FileCode2 size={14} />
              {previewOpen ? '收起发包结构预览' : '预览发包结构'}
            </button>

            <button
              type="button"
              class="mg-btn mg-btn--sm"
              disabled={!activeExtractPreset || testingGuard}
              title={
                activeExtractPreset
                  ? `使用当前激活渠道「${activeExtractPreset.name}」按当前防护策略发包测试`
                  : '请先在「副 API 预设库」激活一个副模型渠道'
              }
              onClick={handleTestWithGuard}
            >
              {testingGuard ? <Loader2 size={14} class="mg-spin" /> : <Wifi size={14} />}
              {testingGuard ? '测试中…' : '用当前防护策略测试'}
            </button>
          </div>

          <span class="mg-hint">
            {activeExtractPreset
              ? `当前测试渠道：${activeExtractPreset.name}（${activeExtractPreset.protocol}）`
              : '尚未激活副模型渠道，请在「副 API 预设库」激活后测试'}
          </span>
        </div>

        {/* 防护连通测试结果 */}
        {guardTestResult && (
          <div
            class={`mg-alert ${guardTestResult.ok ? 'mg-alert--success' : 'mg-alert--danger'}`}
          >
            {guardTestResult.ok ? (
              <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
            ) : (
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
            )}
            <div>
              <strong>
                {guardTestResult.ok ? '防护策略连通测试通过' : '防护策略连通测试失败'} ·{' '}
                <span class="mg-mono">{guardTestResult.latencyMs}ms</span>
              </strong>
              <div>{guardTestResult.detail}</div>
            </div>
          </div>
        )}

        {/* 发包结构本地预览区 */}
        {previewOpen && previewResult && (
          <div class="mg-guard-preview-box">
            <div class="mg-guard-preview-toolbar">
              <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                <span class="mg-hint" style={{ fontWeight: 600 }}>
                  预览协议
                </span>
                <div class="mg-guard-role-toggle" role="group" aria-label="预览协议选择">
                  {PROTOCOL_OPTIONS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      class={`mg-guard-role-btn ${
                        previewProtocol === item.id ? 'mg-guard-role-btn--active' : ''
                      }`}
                      aria-pressed={previewProtocol === item.id}
                      onClick={() => setPreviewProtocolOverride(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                <div class="mg-guard-role-toggle" role="group" aria-label="预览格式">
                  <button
                    type="button"
                    class={`mg-guard-role-btn ${
                      previewFormat === 'json' ? 'mg-guard-role-btn--active' : ''
                    }`}
                    onClick={() => setPreviewFormat('json')}
                  >
                    格式化 JSON
                  </button>
                  <button
                    type="button"
                    class={`mg-guard-role-btn ${
                      previewFormat === 'wire' ? 'mg-guard-role-btn--active' : ''
                    }`}
                    onClick={() => setPreviewFormat('wire')}
                  >
                    Wire 原文{previewResult.metadata.wireUnicodeEscape ? ' (\\uXXXX)' : ''}
                  </button>
                </div>

                <button
                  type="button"
                  class="mg-btn mg-btn--xs"
                  onClick={handleCopyPreview}
                >
                  {copiedPreview ? <Check size={12} /> : <Copy size={12} />}
                  {copiedPreview ? '已复制' : '复制'}
                </button>
              </div>
            </div>

            <div class="mg-guard-preview-layers">
              <span class="mg-hint">生效层：</span>
              {previewResult.layers.length > 0 ? (
                previewResult.layers.map((layer) => (
                  <span key={layer} class="mg-badge mg-badge--entity">
                    {LAYER_LABELS[layer] ?? layer}
                  </span>
                ))
              ) : (
                <span class="mg-badge mg-badge--muted">
                  {previewResult.pausedByExternalGuard
                    ? '外部插件避让暂停（直出原始消息）'
                    : '无封装层（直出原始消息）'}
                </span>
              )}
            </div>

            <pre class="mg-guard-preview-pre">{previewText}</pre>
          </div>
        )}
      </div>

      {/* ============================================================
          卡片 2：Gemini 插件兼容（卢克之光 / 双马尾）
         ============================================================ */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <h2 class="mg-section-heading">Gemini 插件兼容（卢克之光 / 双马尾）</h2>
        <p class="mg-hint" style={{ margin: '0 0 14px' }}>
          针对高频同开的 Gemini 酒馆助手插件提供旁路、清洗与护栏兼容，不影响原聊天记录与已有存档。
        </p>

        <div class="mg-form-grid">
          <div class="mg-col mg-form-span-2" style={{ gap: '8px' }}>
            <div class="mg-row-between">
              <div>
                <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                  <div class="mg-label">副 API / Embedding 免误劫持直连</div>
                  <span class={`mg-badge ${resolved.detected.any ? 'mg-badge--success' : ''}`}>
                    {resolved.detected.any
                      ? `已检测到 ${resolved.detected.names.join(' / ')}`
                      : '未检测到双马尾 / 卢克之光'}
                  </span>
                </div>
                <div class="mg-hint">
                  开启后自动附加卢克之光旁路符号并绕过双马尾 <code class="mg-mono">window.fetch</code> 拦截，防 JSON 抽取被误加破甲/工具；若想让双马尾代理副模型可关闭。
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.compatibility.bypassHostFetchHooks}
                class={`mg-switch ${
                  settings.compatibility.bypassHostFetchHooks ? 'mg-switch--on' : ''
                }`}
                onClick={() =>
                  controller.updateSettings((prev) => ({
                    ...prev,
                    compatibility: {
                      ...prev.compatibility,
                      bypassHostFetchHooks: !prev.compatibility.bypassHostFetchHooks,
                    },
                  }))
                }
              >
                <span class="mg-switch-thumb" />
              </button>
            </div>

            <div
              class={`mg-alert ${
                settings.compatibility.bypassHostFetchHooks
                  ? resolved.detected.any
                    ? 'mg-alert--warning'
                    : 'mg-alert--info'
                  : resolved.detected.any
                    ? 'mg-alert--success'
                    : 'mg-alert--info'
              }`}
              style={{ padding: '8px 11px', fontSize: '12px' }}
            >
              {settings.compatibility.bypassHostFetchHooks ? (
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
              ) : (
                <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
              )}
              <span>
                {settings.compatibility.bypassHostFetchHooks
                  ? '当前已绕过双马尾/卢克之光拦截；如需在记录记忆时吃到双马尾对 Gemini 的特调，请关闭此开关。'
                  : '当前经宿主 fetch 发出：记录记忆时可吃到双马尾对 Gemini 的插件特调。'}
              </span>
            </div>
          </div>

          <div class="mg-row-between mg-form-span-2">
            <div>
              <div class="mg-label">清洗零宽与盲文排版符</div>
              <div class="mg-hint">
                仅在清洗副本中剥离 <code class="mg-mono">U+2800</code> 盲文空格与零宽字符，防止延迟清洗引发指纹失配或实体分裂。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.compatibility.stripInvisibleChars}
              class={`mg-switch ${
                settings.compatibility.stripInvisibleChars ? 'mg-switch--on' : ''
              }`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  compatibility: {
                    ...prev.compatibility,
                    stripInvisibleChars: !prev.compatibility.stripInvisibleChars,
                  },
                }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>

          <div class="mg-field mg-form-span-2">
            <label class="mg-label">
              <span>自动抽取沉降延迟 (ms)</span>
              <span class="mg-mono" style={{ fontWeight: 700 }}>
                {settings.compatibility.settleDelayMs} ms
              </span>
            </label>
            <div class="mg-row">
              <input
                type="range"
                class="mg-range"
                min={0}
                max={3000}
                step={50}
                value={settings.compatibility.settleDelayMs}
                onInput={(e) => {
                  const raw = Number((e.target as HTMLInputElement).value);
                  const clamped = Number.isFinite(raw)
                    ? Math.min(3000, Math.max(0, Math.round(raw)))
                    : 350;
                  controller.updateSettings((prev) => ({
                    ...prev,
                    compatibility: {
                      ...prev.compatibility,
                      settleDelayMs: clamped,
                    },
                  }));
                }}
              />
              <input
                type="number"
                class="mg-input mg-mono"
                style={{ width: '92px' }}
                min={0}
                max={3000}
                step={50}
                value={settings.compatibility.settleDelayMs}
                onInput={(e) => {
                  const str = (e.target as HTMLInputElement).value.trim();
                  if (str === '') return;
                  const raw = Number(str);
                  if (!Number.isFinite(raw)) return;
                  const clamped = Math.min(3000, Math.max(0, Math.round(raw)));
                  controller.updateSettings((prev) => ({
                    ...prev,
                    compatibility: {
                      ...prev.compatibility,
                      settleDelayMs: clamped,
                    },
                  }));
                }}
              />
            </div>
            <div class="mg-hint">
              自动模式下等待第三方脚本完成 <code class="mg-mono">120ms</code> 就地清洗后再抽取（默认 <code class="mg-mono">350ms</code>）。
            </div>
          </div>

          <div class="mg-row-between mg-form-span-2">
            <div>
              <div class="mg-label">Wire 结构护栏包裹</div>
              <div class="mg-hint">
                默认关闭以便敏感历史原句正常走破甲转码；仅在转码破坏记忆结构 ID 时开启（用 <code class="mg-mono">{'```memograph'}</code> 围栏保护）。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.compatibility.fenceWireForGuards}
              class={`mg-switch ${
                settings.compatibility.fenceWireForGuards ? 'mg-switch--on' : ''
              }`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  compatibility: {
                    ...prev.compatibility,
                    fenceWireForGuards: !prev.compatibility.fenceWireForGuards,
                  },
                }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

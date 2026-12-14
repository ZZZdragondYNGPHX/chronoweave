import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Eye,
  EyeOff,
  Loader2,
  Moon,
  Orbit,
  Palette,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Sun,
  Trash2,
  Wifi,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { resolveApiEndpoint } from '../../../core/llmClient';
import {
  THINKING_EFFORT_OPTIONS,
  createDefaultLlmPreset,
  isSimulationEnabledForChat,
  type ApiProtocol,
  type LlmApiPreset,
  type ManuscriptTheme,
  type MemoGraphController,
  type MemoGraphSettings,
  type PresetTestResult,
  type ThinkingEffort,
} from '../../../types';
import { EndpointPreview } from '../../components/EndpointPreview';
import { FocusDrawer } from '../../components/FocusDrawer';
import { SubViewFrame } from '../../components/SubViewFrame';
import { THINKING_EFFORT_LABELS } from '../../components/labels';
import {
  buildLlmModelsFingerprint,
  buildLlmTestFingerprint,
} from '../../presetFingerprint';
import { reportControllerError } from '../../runtimeGuards';

interface ModelsChannelsViewProps {
  chatId: string | null;
  settings: MemoGraphSettings;
  controller: MemoGraphController;
  onOpenRetrievalMode: () => void;
  onOpenWorldSimulationPolicy: () => void;
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function ModelsChannelsView({
  chatId,
  settings,
  controller,
  onOpenRetrievalMode,
  onOpenWorldSimulationPolicy,
}: ModelsChannelsViewProps) {
  const [subView, setSubView] = useState<'main' | 'appearance'>('main');
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [llmDraft, setLlmDraft] = useState<LlmApiPreset | null>(null);
  const [showLlmKey, setShowLlmKey] = useState(false);
  const [llmModels, setLlmModels] = useState<string[]>([]);
  const [fetchingLlmModels, setFetchingLlmModels] = useState(false);
  const [llmFetchError, setLlmFetchError] = useState<string | null>(null);
  const [testingLlm, setTestingLlm] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<{
    result: PresetTestResult;
    fingerprint: string;
  } | null>(null);
  const [llmModelFilter, setLlmModelFilter] = useState('');
  const [advancedParamsOpen, setAdvancedParamsOpen] = useState(false);
  const [savingLlm, setSavingLlm] = useState(false);
  const [llmSavedFeedback, setLlmSavedFeedback] = useState(false);

  // Per-row quick test state (strictly bound to saved preset config fingerprint)
  const [rowTestingId, setRowTestingId] = useState<string | null>(null);
  const [rowTestResults, setRowTestResults] = useState<
    Record<string, { result: PresetTestResult; fingerprint: string }>
  >({});

  const mountedRef = useRef(true);
  const llmFetchSeqRef = useRef(0);
  const llmTestSeqRef = useRef(0);
  const llmSaveSeqRef = useRef(0);
  const llmSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const llmDraftRef = useRef<LlmApiPreset | null>(llmDraft);
  llmDraftRef.current = llmDraft;
  const rowTestSeqRef = useRef(0);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const clearLlmSavedTimer = () => {
    if (llmSavedTimerRef.current !== null) {
      clearTimeout(llmSavedTimerRef.current);
      llmSavedTimerRef.current = null;
    }
  };

  const editLlmDraft = (next: LlmApiPreset) => {
    clearLlmSavedTimer();
    setLlmSavedFeedback(false);
    setLlmDraft(next);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearLlmSavedTimer();
    };
  }, []);

  const stProfiles = useMemo(() => controller.listStConnectionProfiles(), [controller]);

  const resolvedLlmPreset = editingPresetId
    ? settings.llmPresets.find((p) => p.id === editingPresetId) ?? null
    : null;
  const resolvedLlmId = resolvedLlmPreset?.id ?? null;
  const resolvedLlmPresetRef = useRef<LlmApiPreset | null>(resolvedLlmPreset);
  resolvedLlmPresetRef.current = resolvedLlmPreset;
  const currentLlmIdRef = useRef<string | null>(resolvedLlmId);
  currentLlmIdRef.current = resolvedLlmId;

  useEffect(() => {
    if (editingPresetId && !resolvedLlmId) {
      setEditingPresetId(null);
    }
  }, [editingPresetId, resolvedLlmId]);

  // Sync draft ONLY when opening/closing the drawer or switching target preset ID
  useEffect(() => {
    const targetPreset = resolvedLlmPresetRef.current;
    setLlmDraft(targetPreset ? { ...targetPreset } : null);
    llmFetchSeqRef.current += 1;
    llmTestSeqRef.current += 1;
    llmSaveSeqRef.current += 1;
    clearLlmSavedTimer();
    setFetchingLlmModels(false);
    setTestingLlm(false);
    setSavingLlm(false);
    setLlmSavedFeedback(false);
    setLlmFetchError(null);
    setLlmTestResult(null);
    setLlmModels([]);
    setLlmModelFilter('');
    setShowLlmKey(false);
    setAdvancedParamsOpen(false);
  }, [resolvedLlmId]);

  const currentDraftTestFp = useMemo(
    () => (llmDraft ? buildLlmTestFingerprint(llmDraft, settings) : ''),
    [llmDraft, settings.compatibility.bypassHostFetchHooks, settings.llmGuard],
  );
  const currentDraftModelsFp = useMemo(
    () => (llmDraft ? buildLlmModelsFingerprint(llmDraft, settings) : ''),
    [llmDraft, settings.compatibility.bypassHostFetchHooks],
  );
  const savedPresetTestFp = useMemo(
    () => (resolvedLlmPreset ? buildLlmTestFingerprint(resolvedLlmPreset, settings) : ''),
    [resolvedLlmPreset, settings.compatibility.bypassHostFetchHooks, settings.llmGuard],
  );
  const currentDraftTestFpRef = useRef(currentDraftTestFp);
  currentDraftTestFpRef.current = currentDraftTestFp;
  const currentDraftModelsFpRef = useRef(currentDraftModelsFp);
  currentDraftModelsFpRef.current = currentDraftModelsFp;

  // Invalidate stale connectivity test feedback immediately when draft or guard config changes
  useEffect(() => {
    llmTestSeqRef.current += 1;
    setTestingLlm(false);
    setLlmTestResult(null);
  }, [currentDraftTestFp]);

  // Invalidate stale model fetch feedback/list when endpoint/protocol/credentials change
  useEffect(() => {
    llmFetchSeqRef.current += 1;
    setFetchingLlmModels(false);
    setLlmFetchError(null);
    setLlmModels([]);
    setLlmModelFilter('');
  }, [currentDraftModelsFp]);

  const activeExtractPreset = useMemo(
    () => settings.llmPresets.find((p) => p.id === settings.activeExtractPresetId) ?? null,
    [settings.llmPresets, settings.activeExtractPresetId],
  );

  const filteredLlmModels = useMemo(() => {
    const q = llmModelFilter.trim().toLowerCase();
    if (!q) return llmModels;
    return llmModels.filter((m) => m.toLowerCase().includes(q));
  }, [llmModels, llmModelFilter]);

  const handleAddLlmPreset = async () => {
    const next = createDefaultLlmPreset(createId('llm'));
    next.name = `LLM 模型 ${settings.llmPresets.length + 1}`;
    await controller.saveLlmPreset(next);
    if (!settings.activeExtractPresetId) {
      await controller.updateSettings((prev) => ({
        ...prev,
        activeExtractPresetId: next.id,
      }));
    }
    setEditingPresetId(next.id);
  };

  const handleDuplicateLlmPreset = async (preset: LlmApiPreset) => {
    const copy: LlmApiPreset = {
      ...preset,
      id: createId('llm'),
      name: `${preset.name} (副本)`,
    };
    await controller.saveLlmPreset(copy);
    setEditingPresetId(copy.id);
  };

  const handleDeleteLlmPreset = async (presetId: string) => {
    await controller.deleteLlmPreset(presetId);
    if (editingPresetId === presetId) {
      setEditingPresetId(null);
    }
  };

  const handleSaveLlmDraft = async () => {
    if (!llmDraft || savingLlm) return;
    const submittedDraft = llmDraft;
    const savedCopy: LlmApiPreset = { ...submittedDraft };
    const seq = ++llmSaveSeqRef.current;
    clearLlmSavedTimer();
    setSavingLlm(true);
    setLlmSavedFeedback(false);
    try {
      await controller.saveLlmPreset(savedCopy);
      if (
        !mountedRef.current ||
        llmSaveSeqRef.current !== seq ||
        currentLlmIdRef.current !== savedCopy.id
      ) {
        return;
      }
      if (llmDraftRef.current === submittedDraft) {
        setLlmDraft((curr) => (curr && curr.id === savedCopy.id ? { ...curr } : curr));
        setLlmSavedFeedback(true);
        llmSavedTimerRef.current = setTimeout(() => {
          llmSavedTimerRef.current = null;
          if (mountedRef.current && llmSaveSeqRef.current === seq) {
            setLlmSavedFeedback(false);
          }
        }, 1800);
      }
    } catch (err) {
      if (mountedRef.current) {
        reportControllerError(controller, err);
      }
    } finally {
      if (
        mountedRef.current &&
        llmSaveSeqRef.current === seq &&
        currentLlmIdRef.current === savedCopy.id
      ) {
        setSavingLlm(false);
      }
    }
  };

  const handleFetchLlmModels = async () => {
    if (!llmDraft) return;
    const targetPresetId = llmDraft.id;
    const requestFp = currentDraftModelsFp;
    const seq = ++llmFetchSeqRef.current;
    setFetchingLlmModels(true);
    setLlmFetchError(null);
    try {
      const models = await controller.fetchModelsForLlmPreset(llmDraft);
      if (
        !mountedRef.current ||
        llmFetchSeqRef.current !== seq ||
        currentLlmIdRef.current !== targetPresetId ||
        currentDraftModelsFpRef.current !== requestFp
      ) {
        return;
      }
      setLlmModels(models);
      setLlmModelFilter('');
    } catch (err) {
      if (
        !mountedRef.current ||
        llmFetchSeqRef.current !== seq ||
        currentLlmIdRef.current !== targetPresetId ||
        currentDraftModelsFpRef.current !== requestFp
      ) {
        return;
      }
      setLlmFetchError(`拉取模型失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (
        mountedRef.current &&
        llmFetchSeqRef.current === seq &&
        currentLlmIdRef.current === targetPresetId &&
        currentDraftModelsFpRef.current === requestFp
      ) {
        setFetchingLlmModels(false);
      }
    }
  };

  const handleTestLlm = async () => {
    if (!llmDraft) return;
    const targetPresetId = llmDraft.id;
    const requestFp = currentDraftTestFp;
    const seq = ++llmTestSeqRef.current;
    const rowSeq = ++rowTestSeqRef.current;
    setTestingLlm(true);
    setLlmTestResult(null);
    try {
      const res = await controller.testLlmPreset(llmDraft);
      if (
        !mountedRef.current ||
        llmTestSeqRef.current !== seq ||
        currentLlmIdRef.current !== targetPresetId ||
        currentDraftTestFpRef.current !== requestFp
      ) {
        return;
      }
      setLlmTestResult({ result: res, fingerprint: requestFp });
      const liveSettings = settingsRef.current;
      const savedPreset = liveSettings.llmPresets.find((p) => p.id === targetPresetId);
      if (
        rowTestSeqRef.current === rowSeq &&
        savedPreset &&
        buildLlmTestFingerprint(savedPreset, liveSettings) === requestFp
      ) {
        setRowTestResults((prev) => ({
          ...prev,
          [targetPresetId]: { result: res, fingerprint: requestFp },
        }));
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        llmTestSeqRef.current !== seq ||
        currentLlmIdRef.current !== targetPresetId ||
        currentDraftTestFpRef.current !== requestFp
      ) {
        return;
      }
      const failRes: PresetTestResult = {
        ok: false,
        latencyMs: 0,
        detail: err instanceof Error ? err.message : String(err),
      };
      setLlmTestResult({ result: failRes, fingerprint: requestFp });
      const liveSettings = settingsRef.current;
      const savedPreset = liveSettings.llmPresets.find((p) => p.id === targetPresetId);
      if (
        rowTestSeqRef.current === rowSeq &&
        savedPreset &&
        buildLlmTestFingerprint(savedPreset, liveSettings) === requestFp
      ) {
        setRowTestResults((prev) => ({
          ...prev,
          [targetPresetId]: { result: failRes, fingerprint: requestFp },
        }));
      }
    } finally {
      if (
        mountedRef.current &&
        llmTestSeqRef.current === seq &&
        currentLlmIdRef.current === targetPresetId &&
        currentDraftTestFpRef.current === requestFp
      ) {
        setTestingLlm(false);
      }
    }
  };

  const handleQuickTestPresetRow = async (preset: LlmApiPreset) => {
    const requestFp = buildLlmTestFingerprint(preset, settingsRef.current);
    const seq = ++rowTestSeqRef.current;
    setRowTestingId(preset.id);
    try {
      const res = await controller.testLlmPreset(preset);
      if (!mountedRef.current || rowTestSeqRef.current !== seq) return;
      const liveSettings = settingsRef.current;
      const currentSaved = liveSettings.llmPresets.find((p) => p.id === preset.id);
      if (!currentSaved || buildLlmTestFingerprint(currentSaved, liveSettings) !== requestFp) {
        return;
      }
      setRowTestResults((prev) => ({
        ...prev,
        [preset.id]: { result: res, fingerprint: requestFp },
      }));
    } catch (err) {
      if (!mountedRef.current || rowTestSeqRef.current !== seq) return;
      const liveSettings = settingsRef.current;
      const currentSaved = liveSettings.llmPresets.find((p) => p.id === preset.id);
      if (!currentSaved || buildLlmTestFingerprint(currentSaved, liveSettings) !== requestFp) {
        return;
      }
      setRowTestResults((prev) => ({
        ...prev,
        [preset.id]: {
          result: {
            ok: false,
            latencyMs: 0,
            detail: err instanceof Error ? err.message : String(err),
          },
          fingerprint: requestFp,
        },
      }));
    } finally {
      if (mountedRef.current && rowTestSeqRef.current === seq) {
        setRowTestingId(null);
      }
    }
  };

  const setTheme = (theme: ManuscriptTheme) => {
    void controller.updateSettings((prev) => ({ ...prev, theme }));
  };

  const toggleQuickButton = (key: keyof MemoGraphSettings['quickButtons']) => {
    void controller.updateSettings((prev) => ({
      ...prev,
      quickButtons: {
        ...prev.quickButtons,
        [key]: !prev.quickButtons[key],
      },
    }));
  };

  const enabledQuickButtonCount =
    (settings.quickButtons.extract ? 1 : 0) +
    (settings.quickButtons.reextract ? 1 : 0) +
    (settings.quickButtons.simulate ? 1 : 0) +
    (settings.quickButtons.rollRecall ? 1 : 0);

  const resolvedLlmEndpoint = useMemo(() => {
    if (!llmDraft || llmDraft.protocol === 'st_profile' || !llmDraft.baseUrl.trim()) {
      return null;
    }
    return resolveApiEndpoint(llmDraft.baseUrl, {
      kind: 'llm',
      protocol: llmDraft.protocol,
      model: llmDraft.model,
      stream: llmDraft.stream,
    });
  }, [llmDraft?.baseUrl, llmDraft?.protocol, llmDraft?.model, llmDraft?.stream]);

  const retrievalRoutingSummary = useMemo(() => {
    const decisionEnabled = settings.retrieval.decisionEnabled;
    const queryRewriteEnabled = settings.retrieval.queryRewriteEnabled;

    const resolveChannel = (explicitId: string | null) => {
      if (explicitId) {
        const preset = settings.llmPresets.find((p) => p.id === explicitId) ?? null;
        return { preset, isExplicit: true };
      }
      return { preset: activeExtractPreset, isExplicit: false };
    };

    const decisionChannel = decisionEnabled
      ? resolveChannel(settings.retrieval.decisionPresetId)
      : null;
    const rewriteChannel = queryRewriteEnabled
      ? resolveChannel(settings.retrieval.queryRewritePresetId)
      : null;

    const hasMissingChannel = Boolean(
      (decisionChannel && !decisionChannel.preset) || (rewriteChannel && !rewriteChannel.preset),
    );

    const badge = hasMissingChannel
      ? { label: '缺渠道', cls: 'mg-badge--warning' }
      : !activeExtractPreset
        ? { label: '待配置', cls: 'mg-badge--warning' }
        : decisionEnabled || queryRewriteEnabled
          ? { label: '生效中', cls: 'mg-badge--success' }
          : { label: '已就绪', cls: 'mg-badge--entity' };

    const parts: string[] = [
      activeExtractPreset ? `抽取：${activeExtractPreset.name}` : '抽取：未配置',
    ];
    if (decisionChannel) {
      parts.push(
        `Decision：${
          !decisionChannel.preset
            ? '缺渠道'
            : decisionChannel.isExplicit
              ? decisionChannel.preset.name
              : '跟随抽取'
        }`,
      );
    }
    if (rewriteChannel) {
      parts.push(
        `Query 重写：${
          !rewriteChannel.preset
            ? '缺渠道'
            : rewriteChannel.isExplicit
              ? rewriteChannel.preset.name
              : '跟随抽取'
        }`,
      );
    }

    return {
      badge,
      summary: parts.join(' · '),
    };
  }, [
    settings.retrieval.decisionEnabled,
    settings.retrieval.decisionPresetId,
    settings.retrieval.queryRewriteEnabled,
    settings.retrieval.queryRewritePresetId,
    settings.llmPresets,
    activeExtractPreset,
  ]);

  const simulationRoutingSummary = useMemo(() => {
    const simEnabled = settings.simulation.enabled;
    const chatSimEnabled = isSimulationEnabledForChat(settings.simulation, chatId);
    const simExplicitId = settings.simulation.presetId;
    const effectiveSimPreset = simExplicitId
      ? (settings.llmPresets.find((p) => p.id === simExplicitId) ?? null)
      : activeExtractPreset;

    if (!simEnabled) {
      return {
        badge: { label: '全局关闭', cls: 'mg-badge--muted' },
        summary: '前往世界推演策略开启',
      };
    }

    if (chatId && !chatSimEnabled) {
      return {
        badge: { label: '本对话暂停', cls: 'mg-badge--muted' },
        summary: '当前对话已暂停',
      };
    }

    if (!effectiveSimPreset) {
      return {
        badge: { label: '缺渠道', cls: 'mg-badge--warning' },
        summary: '未指定可用渠道',
      };
    }

    const badge = chatId
      ? { label: '本对话启用', cls: 'mg-badge--success' }
      : { label: '全局开启', cls: 'mg-badge--entity' };

    const summary = simExplicitId
      ? `专属：${effectiveSimPreset.name}`
      : `跟随抽取：${effectiveSimPreset.name}`;

    return { badge, summary };
  }, [settings.simulation, settings.llmPresets, activeExtractPreset, chatId]);

  if (subView === 'appearance') {
    return (
      <SubViewFrame
        parentLabel="模型与渠道"
        title="外观与快捷按钮"
        subtitle="切换工作台视觉主题，管理聊天输入框旁的手动快捷按钮。"
        badge={
          <span class="mg-badge">
            {settings.theme === 'warm_parchment' ? '暖色典籍手稿' : '夜间书房'} ·{' '}
            {enabledQuickButtonCount}/4 快捷按钮
          </span>
        }
        onBack={() => setSubView('main')}
      >
        <div class="mg-col" style={{ gap: '16px' }}>
          {/* Theme Selection Card */}
          <div class="mg-card mg-section-card">
            <div style={{ marginBottom: '12px' }}>
              <h3 class="mg-section-heading" style={{ marginBottom: '2px' }}>
                界面主题
              </h3>
              <p class="mg-hint" style={{ margin: 0 }}>
                严格限定在 ChronoWeave 工作台内部生效，不影响 SillyTavern 宿主主题。
              </p>
            </div>

            <div class="mg-theme-cards">
              <button
                type="button"
                class={`mg-theme-card ${
                  settings.theme === 'warm_parchment' ? 'mg-theme-card--active' : ''
                }`}
                aria-pressed={settings.theme === 'warm_parchment'}
                onClick={() => setTheme('warm_parchment')}
              >
                <span class="mg-theme-swatch mg-theme-swatch--day">
                  <Sun size={15} />
                </span>
                <div class="mg-col" style={{ gap: '2px', textAlign: 'left' }}>
                  <strong style={{ fontSize: '13px' }}>暖色典籍手稿</strong>
                  <span class="mg-hint">羊皮纸底色与墨青朱砂标注，日间阅读柔和不刺眼</span>
                </div>
              </button>

              <button
                type="button"
                class={`mg-theme-card ${
                  settings.theme === 'night_study' ? 'mg-theme-card--active' : ''
                }`}
                aria-pressed={settings.theme === 'night_study'}
                onClick={() => setTheme('night_study')}
              >
                <span class="mg-theme-swatch mg-theme-swatch--night">
                  <Moon size={15} />
                </span>
                <div class="mg-col" style={{ gap: '2px', textAlign: 'left' }}>
                  <strong style={{ fontSize: '13px' }}>夜间书房</strong>
                  <span class="mg-hint">深胡桃木与暖烛光配色，契合暗色 SillyTavern 界面</span>
                </div>
              </button>
            </div>
          </div>

          {/* Quick Action Buttons Card */}
          <div class="mg-card mg-section-card">
            <div style={{ marginBottom: '12px' }}>
              <h3 class="mg-section-heading" style={{ marginBottom: '2px' }}>
                聊天框手动快捷按钮
              </h3>
              <p class="mg-hint" style={{ margin: 0 }}>
                只放常用手动动作；打开完整工作台请点击魔法棒菜单「ChronoWeave」或输入{' '}
                <code class="mg-mono">/cw-open</code>。
              </p>
            </div>

            <div class="mg-quickbtn-grid">
              <div class="mg-quickbtn-tile">
                <div>
                  <div class="mg-label">📝 抽取记忆</div>
                  <div class="mg-hint">补抽当前对话未处理楼层</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="显示抽取记忆按钮"
                  aria-checked={settings.quickButtons.extract}
                  class={`mg-switch ${settings.quickButtons.extract ? 'mg-switch--on' : ''}`}
                  onClick={() => toggleQuickButton('extract')}
                >
                  <span class="mg-switch-thumb" />
                </button>
              </div>

              <div class="mg-quickbtn-tile">
                <div>
                  <div class="mg-label">🔄 同步重抽</div>
                  <div class="mg-hint">重新抽取最新一楼</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="显示同步重抽按钮"
                  aria-checked={settings.quickButtons.reextract}
                  class={`mg-switch ${settings.quickButtons.reextract ? 'mg-switch--on' : ''}`}
                  onClick={() => toggleQuickButton('reextract')}
                >
                  <span class="mg-switch-thumb" />
                </button>
              </div>

              <div class="mg-quickbtn-tile">
                <div>
                  <div class="mg-label">🌀 推演一拍</div>
                  <div class="mg-hint">仅当前对话开启推演时自动显示</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="显示推演一拍按钮"
                  aria-checked={settings.quickButtons.simulate}
                  class={`mg-switch ${settings.quickButtons.simulate ? 'mg-switch--on' : ''}`}
                  onClick={() => toggleQuickButton('simulate')}
                >
                  <span class="mg-switch-thumb" />
                </button>
              </div>

              <div class="mg-quickbtn-tile">
                <div>
                  <div class="mg-label">🔁 Roll 记忆策略</div>
                  <div class="mg-hint">在聊天框旁一键切换 Roll 正文时重召、沿用或询问记忆</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="显示 Roll 记忆策略按钮"
                  aria-checked={settings.quickButtons.rollRecall}
                  class={`mg-switch ${settings.quickButtons.rollRecall ? 'mg-switch--on' : ''}`}
                  onClick={() => toggleQuickButton('rollRecall')}
                >
                  <span class="mg-switch-thumb" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </SubViewFrame>
    );
  }

  return (
    <div class="mg-page mg-page--narrow">
      {/* Compact Top Status Banner + Appearance Entry */}
      <div class="mg-status-entry-grid">
        <div class="mg-card mg-status-banner">
          <div class="mg-row" style={{ gap: '10px', minWidth: 0 }}>
            <span
              class={`mg-hub-icon mg-hub-icon--sm ${
                settings.enabled ? 'mg-hub-icon--success' : 'mg-hub-icon--muted'
              }`}
              aria-hidden="true"
            >
              <Power size={15} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                <strong style={{ fontSize: '13.5px' }}>ChronoWeave 插件总开关</strong>
                <span
                  class={`mg-badge ${
                    settings.enabled ? 'mg-badge--success' : 'mg-badge--muted'
                  }`}
                >
                  {settings.enabled ? '运行中' : '已停用'}
                </span>
              </div>
              <div class="mg-hint">关闭后暂停全部记忆注入、后台抽取、世界推演与快捷按钮。</div>
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-label="启用 ChronoWeave 插件"
            aria-checked={settings.enabled}
            class={`mg-switch ${settings.enabled ? 'mg-switch--on' : ''}`}
            onClick={() =>
              void controller.updateSettings((prev) => ({ ...prev, enabled: !prev.enabled }))
            }
          >
            <span class="mg-switch-thumb" />
          </button>
        </div>

        <button
          type="button"
          class="mg-hub-card mg-hub-card--compact"
          onClick={() => setSubView('appearance')}
        >
          <span class="mg-hub-icon mg-hub-icon--loop mg-hub-icon--sm" aria-hidden="true">
            <Palette size={15} />
          </span>
          <div class="mg-hub-card-main">
            <div class="mg-hub-card-top">
              <strong class="mg-hub-card-title" style={{ fontSize: '13.5px' }}>
                外观与快捷按钮
              </strong>
              <span class="mg-badge">
                {settings.theme === 'warm_parchment' ? '暖色典籍' : '夜间书房'}
              </span>
            </div>
            <p class="mg-hub-card-summary">
              聊天框快捷按钮 {enabledQuickButtonCount}/4
            </p>
          </div>
          <ChevronRight size={15} class="mg-hub-chevron" aria-hidden="true" />
        </button>
      </div>

      {/* Module Routing */}
      <div class="mg-card mg-section-card">
        <div class="mg-row-between" style={{ marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
              模块分流
            </h2>
            <p class="mg-hint" style={{ margin: 0 }}>
              各模块的开关与模型在对应策略页配置。
            </p>
          </div>
          <span class="mg-badge mg-mono">{settings.llmPresets.length} 个模型</span>
        </div>

        <div class="mg-role-grid">
          <button
            type="button"
            class="mg-hub-card mg-hub-card--compact"
            onClick={onOpenRetrievalMode}
          >
            <span class="mg-hub-icon mg-hub-icon--tom mg-hub-icon--sm" aria-hidden="true">
              <Database size={15} />
            </span>
            <div class="mg-hub-card-main">
              <div class="mg-hub-card-top">
                <strong class="mg-hub-card-title" style={{ fontSize: '13.5px' }}>
                  记忆检索
                </strong>
                <span class={`mg-badge ${retrievalRoutingSummary.badge.cls}`}>
                  {retrievalRoutingSummary.badge.label}
                </span>
              </div>
              <p class="mg-hub-card-summary">{retrievalRoutingSummary.summary}</p>
            </div>
            <ChevronRight size={15} class="mg-hub-chevron" aria-hidden="true" />
          </button>

          <button
            type="button"
            class="mg-hub-card mg-hub-card--compact"
            onClick={onOpenWorldSimulationPolicy}
          >
            <span class="mg-hub-icon mg-hub-icon--event mg-hub-icon--sm" aria-hidden="true">
              <Orbit size={15} />
            </span>
            <div class="mg-hub-card-main">
              <div class="mg-hub-card-top">
                <strong class="mg-hub-card-title" style={{ fontSize: '13.5px' }}>
                  世界推演
                </strong>
                <span class={`mg-badge ${simulationRoutingSummary.badge.cls}`}>
                  {simulationRoutingSummary.badge.label}
                </span>
              </div>
              <p class="mg-hub-card-summary">{simulationRoutingSummary.summary}</p>
            </div>
            <ChevronRight size={15} class="mg-hub-chevron" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Clean Single-Column LLM Model Configuration */}
      <div class="mg-col" style={{ gap: '10px' }}>
        <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
              LLM 模型配置
            </h2>
            <p class="mg-hint" style={{ margin: 0 }}>
              独立于 SillyTavern 正文模型，供抽取、检索与推演共用。
            </p>
          </div>
          <button type="button" class="mg-btn mg-btn--sm mg-btn--accent" onClick={handleAddLlmPreset}>
            <Plus size={14} />
            新增 LLM 模型
          </button>
        </div>

        {settings.llmPresets.length === 0 ? (
          <div class="mg-card" style={{ padding: '28px 20px', textAlign: 'center' }}>
            <div class="mg-serif" style={{ fontSize: '15.5px', fontWeight: 700, marginBottom: '6px' }}>
              暂无 LLM 模型
            </div>
            <p class="mg-hint" style={{ margin: '0 0 14px' }}>
              建议选用响应快、结构化输出稳定的模型。
            </p>
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-btn--accent"
              onClick={handleAddLlmPreset}
            >
              <Plus size={13} />
              新增 LLM 模型
            </button>
          </div>
        ) : (
          <div class="mg-channel-list">
            {settings.llmPresets.map((preset) => {
              const isExtract = settings.activeExtractPresetId === preset.id;
              const isSim = settings.simulation.presetId === preset.id;
              const isDecision = settings.retrieval.decisionPresetId === preset.id;
              const isRewrite = settings.retrieval.queryRewritePresetId === preset.id;
              const isRowTesting = rowTestingId === preset.id;
              const rowTestEntry = rowTestResults[preset.id];
              const rowTest =
                rowTestEntry &&
                rowTestEntry.fingerprint === buildLlmTestFingerprint(preset, settings)
                  ? rowTestEntry.result
                  : null;

              return (
                <div key={preset.id} class="mg-channel-row">
                  <div class="mg-channel-main">
                    <div class="mg-row" style={{ gap: '7px', flexWrap: 'wrap' }}>
                      <strong class="mg-channel-name">{preset.name}</strong>
                      <span class="mg-badge mg-mono">{preset.protocol}</span>
                      {isExtract && <span class="mg-badge mg-badge--entity">记忆抽取</span>}
                      {isSim && <span class="mg-badge mg-badge--event">世界推演</span>}
                      {isDecision && <span class="mg-badge mg-badge--loop">Decision</span>}
                      {isRewrite && <span class="mg-badge mg-badge--tom">Query 重写</span>}
                    </div>
                    <div class="mg-channel-sub mg-mono">
                      <span>{preset.model || '未选择模型'}</span>
                      <span class="mg-channel-dot" aria-hidden="true">
                        ·
                      </span>
                      <span>{preset.maxTokens}t</span>
                      <span class="mg-channel-dot" aria-hidden="true">
                        ·
                      </span>
                      <span>{preset.stream ? 'SSE' : '非流式'}</span>
                      {rowTest && (
                        <>
                          <span class="mg-channel-dot" aria-hidden="true">
                            ·
                          </span>
                          <span
                            class={`mg-badge ${
                              rowTest.ok ? 'mg-badge--success' : 'mg-badge--danger'
                            }`}
                            title={rowTest.detail}
                          >
                            {rowTest.ok ? `连通 ${rowTest.latencyMs}ms` : '连通失败'}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div class="mg-channel-actions">
                    <button
                      type="button"
                      class="mg-btn mg-btn--sm"
                      disabled={isRowTesting}
                      onClick={() => void handleQuickTestPresetRow(preset)}
                    >
                      {isRowTesting ? (
                        <Loader2 size={13} class="mg-spin" />
                      ) : (
                        <Wifi size={13} />
                      )}
                      测试
                    </button>
                    <button
                      type="button"
                      class="mg-btn mg-btn--sm mg-btn--primary"
                      onClick={() => setEditingPresetId(preset.id)}
                    >
                      <Pencil size={13} />
                      编辑
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Preset Editor FocusDrawer (Complete 10-field Form) */}
      <FocusDrawer
        open={editingPresetId !== null && llmDraft !== null}
        title={llmDraft ? `编辑模型：${llmDraft.name || '未命名'}` : '编辑 LLM 模型'}
        subtitle="保存后立即生效。"
        headerBadge={
          llmDraft ? <span class="mg-badge mg-mono">{llmDraft.protocol}</span> : undefined
        }
        width="lg"
        onClose={() => setEditingPresetId(null)}
        footer={
          llmDraft ? (
            <div class="mg-row-between" style={{ width: '100%', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                class="mg-btn"
                disabled={testingLlm}
                onClick={handleTestLlm}
              >
                {testingLlm ? <Loader2 size={14} class="mg-spin" /> : <Wifi size={14} />}
                测试连通性
              </button>
              <div class="mg-row" style={{ gap: '8px' }}>
                <button
                  type="button"
                  class="mg-btn mg-btn--ghost"
                  onClick={() => setEditingPresetId(null)}
                >
                  关闭
                </button>
                <button
                  type="button"
                  class="mg-btn mg-btn--primary"
                  disabled={savingLlm}
                  onClick={() => void handleSaveLlmDraft()}
                >
                  {savingLlm ? (
                    <>
                      <Loader2 size={14} class="mg-spin" />
                      保存中…
                    </>
                  ) : llmSavedFeedback ? (
                    <>
                      <CheckCircle2 size={14} />
                      已保存
                    </>
                  ) : (
                    <>
                      <Save size={14} />
                      保存配置
                    </>
                  )}
                </button>
              </div>
            </div>
          ) : undefined
        }
      >
        {llmDraft && (
          <div class="mg-col" style={{ gap: '14px' }}>
            {/* Preset Actions */}
            <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                class="mg-btn mg-btn--xs"
                onClick={() => void handleDuplicateLlmPreset(llmDraft)}
              >
                <Copy size={12} />
                复制
              </button>
              <button
                type="button"
                class="mg-btn mg-btn--xs mg-btn--danger"
                onClick={() => void handleDeleteLlmPreset(llmDraft.id)}
              >
                <Trash2 size={12} />
                删除
              </button>
            </div>

            {/* 10 Core Fields */}
            <div class="mg-form-grid mg-form-grid--mobile-2col">
              <div class="mg-field mg-mobile-full">
                <label class="mg-label">渠道名</label>
                <input
                  type="text"
                  class="mg-input"
                  value={llmDraft.name}
                  onInput={(e) =>
                    editLlmDraft({ ...llmDraft, name: (e.target as HTMLInputElement).value })
                  }
                />
              </div>

              <div class="mg-field mg-mobile-full">
                <label class="mg-label">请求协议</label>
                <select
                  class="mg-select"
                  value={llmDraft.protocol}
                  onChange={(e) =>
                    editLlmDraft({
                      ...llmDraft,
                      protocol: (e.target as HTMLSelectElement).value as ApiProtocol,
                    })
                  }
                >
                  <option value="openai">OpenAI 兼容（/v1/chat/completions）</option>
                  <option value="gemini">Google Gemini 原生协议</option>
                  <option value="anthropic">Anthropic Messages 协议</option>
                  <option value="st_profile">ST Connection Profile（跨域兜底）</option>
                </select>
              </div>

              {llmDraft.protocol === 'st_profile' && (
                <div class="mg-field mg-form-span-2">
                  <label class="mg-label">绑定 SillyTavern Connection Profile</label>
                  <select
                    class="mg-select"
                    value={llmDraft.stProfileId ?? ''}
                    onChange={(e) =>
                      editLlmDraft({
                        ...llmDraft,
                        stProfileId: (e.target as HTMLSelectElement).value || undefined,
                      })
                    }
                  >
                    <option value="">选择宿主 Connection Profile…</option>
                    {stProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.id})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div class="mg-field mg-form-span-2">
                <label class="mg-label">API 地址（Base URL）</label>
                <input
                  type="text"
                  class="mg-input mg-mono"
                  placeholder="https://api.openai.com/v1 或完整端点地址"
                  value={llmDraft.baseUrl}
                  onInput={(e) =>
                    editLlmDraft({ ...llmDraft, baseUrl: (e.target as HTMLInputElement).value })
                  }
                />
                {llmDraft.protocol !== 'st_profile' && (
                  <EndpointPreview baseUrl={llmDraft.baseUrl} resolved={resolvedLlmEndpoint} />
                )}
              </div>

              <div class="mg-field mg-form-span-2">
                <label class="mg-label">API 密钥</label>
                <div class="mg-row">
                  <input
                    type={showLlmKey ? 'text' : 'password'}
                    class="mg-input mg-mono"
                    placeholder="sk-..."
                    value={llmDraft.apiKey}
                    onInput={(e) =>
                      editLlmDraft({ ...llmDraft, apiKey: (e.target as HTMLInputElement).value })
                    }
                  />
                  <button
                    type="button"
                    class="mg-icon-btn"
                    title={showLlmKey ? '隐藏密钥' : '显示密钥'}
                    onClick={() => setShowLlmKey((v) => !v)}
                  >
                    {showLlmKey ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </div>

              <div class="mg-field mg-form-span-2">
                <label class="mg-label">
                  <span>模型</span>
                  <span class="mg-hint">可手填或点击右侧拉取</span>
                </label>
                <div class="mg-row">
                  <input
                    type="text"
                    class="mg-input mg-mono"
                    placeholder="输入模型名或点击右侧拉取"
                    value={llmDraft.model}
                    onInput={(e) =>
                      editLlmDraft({ ...llmDraft, model: (e.target as HTMLInputElement).value })
                    }
                  />
                  <button
                    type="button"
                    class="mg-btn mg-btn--sm"
                    disabled={fetchingLlmModels}
                    onClick={handleFetchLlmModels}
                  >
                    <RefreshCw size={13} class={fetchingLlmModels ? 'mg-spin' : ''} />
                    拉取模型
                  </button>
                </div>
                {llmFetchError && (
                  <div
                    class="mg-hint"
                    role="alert"
                    style={{ color: 'var(--mg-danger)', marginTop: '6px' }}
                  >
                    {llmFetchError}
                  </div>
                )}
                {llmModels.length > 0 && (
                  <div class="mg-col" style={{ gap: '6px', marginTop: '6px' }}>
                    <div class="mg-row mg-mobile-stack-row">
                      <input
                        type="text"
                        class="mg-input"
                        placeholder={`筛选已拉取的 ${llmModels.length} 个模型…`}
                        value={llmModelFilter}
                        onInput={(e) =>
                          setLlmModelFilter((e.target as HTMLInputElement).value)
                        }
                      />
                      <select
                        class="mg-select mg-mono"
                        value={llmDraft.model}
                        onChange={(e) =>
                          editLlmDraft({
                            ...llmDraft,
                            model: (e.target as HTMLSelectElement).value,
                          })
                        }
                      >
                        <option value="">从列表快速选用…</option>
                        {filteredLlmModels.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {/* Collapsible Advanced Generation & Transport Parameters */}
              <div class="mg-form-span-2">
                <div class="mg-guard-collapse">
                  <button
                    type="button"
                    class="mg-guard-collapse-head"
                    aria-expanded={advancedParamsOpen}
                    onClick={() => setAdvancedParamsOpen((v) => !v)}
                  >
                    <div class="mg-row" style={{ gap: '8px' }}>
                      {advancedParamsOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      <SlidersHorizontal size={14} style={{ color: 'var(--mg-entity)' }} />
                      <span class="mg-guard-collapse-title">
                        生成与传输参数（温度 / Token / 超时 / 思考 / 流式）
                      </span>
                    </div>
                    <span class="mg-badge mg-mono">
                      {llmDraft.maxTokens}t · {llmDraft.thinkingEffort} ·{' '}
                      {llmDraft.stream ? 'SSE' : '非流式'}
                    </span>
                  </button>

                  {advancedParamsOpen && (
                    <div class="mg-guard-collapse-body">
                      <div class="mg-form-grid mg-form-grid--mobile-2col">
                        <div class="mg-field">
                          <label class="mg-label">
                            <span>温度（Temperature）</span>
                            <span class="mg-hint">留空不传</span>
                          </label>
                          <input
                            type="number"
                            step="0.05"
                            min="0"
                            max="2"
                            class="mg-input mg-mono"
                            placeholder="留空不传"
                            value={llmDraft.temperature === null ? '' : llmDraft.temperature}
                            onInput={(e) => {
                              const raw = (e.target as HTMLInputElement).value.trim();
                              editLlmDraft({
                                ...llmDraft,
                                temperature: raw === '' ? null : Number(raw),
                              });
                            }}
                          />
                        </div>

                        <div class="mg-field">
                          <label class="mg-label">最大 Token</label>
                          <input
                            type="number"
                            min="128"
                            step="128"
                            class="mg-input mg-mono"
                            value={llmDraft.maxTokens}
                            onInput={(e) =>
                              editLlmDraft({
                                ...llmDraft,
                                maxTokens: Math.max(
                                  128,
                                  Number((e.target as HTMLInputElement).value) || 2048,
                                ),
                              })
                            }
                          />
                        </div>

                        <div class="mg-field">
                          <label class="mg-label">超时（秒）</label>
                          <input
                            type="number"
                            min="5"
                            max="600"
                            class="mg-input mg-mono"
                            value={llmDraft.timeoutSec}
                            onInput={(e) =>
                              editLlmDraft({
                                ...llmDraft,
                                timeoutSec: Math.max(
                                  5,
                                  Number((e.target as HTMLInputElement).value) || 60,
                                ),
                              })
                            }
                          />
                        </div>

                        <div class="mg-field">
                          <label class="mg-label">思考强度</label>
                          <select
                            class="mg-select"
                            value={llmDraft.thinkingEffort}
                            onChange={(e) =>
                              editLlmDraft({
                                ...llmDraft,
                                thinkingEffort: (e.target as HTMLSelectElement)
                                  .value as ThinkingEffort,
                              })
                            }
                          >
                            {THINKING_EFFORT_OPTIONS.map((opt) => (
                              <option key={opt} value={opt}>
                                {THINKING_EFFORT_LABELS[opt]}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <div class="mg-row-between">
                            <div>
                              <div class="mg-label">流式传输（Stream SSE）</div>
                              <div class="mg-hint">
                                建议开启，减少长响应超时并自动过滤推理段。
                              </div>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={llmDraft.stream}
                              class={`mg-switch ${llmDraft.stream ? 'mg-switch--on' : ''}`}
                              onClick={() =>
                                editLlmDraft({ ...llmDraft, stream: !llmDraft.stream })
                              }
                            >
                              <span class="mg-switch-thumb" />
                            </button>
                          </div>
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">
                            <span>排除参数（逗号分隔）</span>
                            <span class="mg-hint">发送前从请求体移除</span>
                          </label>
                          <input
                            type="text"
                            class="mg-input mg-mono"
                            placeholder="temperature, reasoning_effort, thinking"
                            value={llmDraft.excludedParams}
                            onInput={(e) =>
                              editLlmDraft({
                                ...llmDraft,
                                excludedParams: (e.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {llmTestResult && llmTestResult.fingerprint === currentDraftTestFp && (
              <div
                class={`mg-alert ${
                  llmTestResult.result.ok ? 'mg-alert--success' : 'mg-alert--danger'
                }`}
              >
                {llmTestResult.result.ok ? (
                  <CheckCircle2 size={15} />
                ) : (
                  <AlertTriangle size={15} />
                )}
                <div>
                  <strong>
                    {llmTestResult.result.ok ? '连通测试通过' : '连通测试失败'} ·{' '}
                    <span class="mg-mono">{llmTestResult.result.latencyMs}ms</span>
                    {currentDraftTestFp !== savedPresetTestFp && (
                      <span class="mg-hint" style={{ marginLeft: '6px', fontWeight: 400 }}>
                        （未保存草稿测试结果）
                      </span>
                    )}
                  </strong>
                  <div>{llmTestResult.result.detail}</div>
                </div>
              </div>
            )}
          </div>
        )}
      </FocusDrawer>
    </div>
  );
}

import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Moon,
  Orbit,
  Plus,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Wifi,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  THINKING_EFFORT_OPTIONS,
  createDefaultLlmPreset,
  type ApiProtocol,
  type LlmApiPreset,
  type ManuscriptTheme,
  type MemoGraphController,
  type MemoGraphSettings,
  type PresetTestResult,
  type ThinkingEffort,
} from '../../../types';
import { THINKING_EFFORT_LABELS } from '../../components/labels';

interface ModelsChannelsViewProps {
  settings: MemoGraphSettings;
  controller: MemoGraphController;
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function ModelsChannelsView({ settings, controller }: ModelsChannelsViewProps) {
  const [selectedLlmId, setSelectedLlmId] = useState<string | null>(
    settings.activeExtractPresetId ?? settings.llmPresets[0]?.id ?? null,
  );
  const [llmDraft, setLlmDraft] = useState<LlmApiPreset | null>(null);
  const [showLlmKey, setShowLlmKey] = useState(false);
  const [llmModels, setLlmModels] = useState<string[]>([]);
  const [fetchingLlmModels, setFetchingLlmModels] = useState(false);
  const [llmFetchError, setLlmFetchError] = useState<string | null>(null);
  const [testingLlm, setTestingLlm] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<PresetTestResult | null>(null);
  const [llmModelFilter, setLlmModelFilter] = useState('');
  const [advancedParamsOpen, setAdvancedParamsOpen] = useState(false);

  const mountedRef = useRef(true);
  const llmFetchSeqRef = useRef(0);
  const llmTestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const stProfiles = useMemo(() => controller.listStConnectionProfiles(), [controller]);

  const resolvedLlmPreset =
    settings.llmPresets.find((p) => p.id === selectedLlmId) ??
    settings.llmPresets[0] ??
    null;
  const resolvedLlmId = resolvedLlmPreset?.id ?? null;
  const resolvedLlmSnapshot = resolvedLlmPreset ? JSON.stringify(resolvedLlmPreset) : '';
  const prevLlmIdRef = useRef<string | null>(resolvedLlmId);
  const currentLlmIdRef = useRef<string | null>(resolvedLlmId);
  currentLlmIdRef.current = resolvedLlmId;

  useEffect(() => {
    if (selectedLlmId !== resolvedLlmId) {
      setSelectedLlmId(resolvedLlmId);
    }
    setLlmDraft(resolvedLlmSnapshot ? (JSON.parse(resolvedLlmSnapshot) as LlmApiPreset) : null);
    if (prevLlmIdRef.current !== resolvedLlmId) {
      prevLlmIdRef.current = resolvedLlmId;
      llmFetchSeqRef.current += 1;
      llmTestSeqRef.current += 1;
      setFetchingLlmModels(false);
      setTestingLlm(false);
      setLlmFetchError(null);
      setLlmTestResult(null);
      setLlmModels([]);
      setLlmModelFilter('');
    }
  }, [resolvedLlmId, resolvedLlmSnapshot]);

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
    next.name = `副模型渠道 ${settings.llmPresets.length + 1}`;
    await controller.saveLlmPreset(next);
    if (!settings.activeExtractPresetId) {
      await controller.updateSettings((prev) => ({
        ...prev,
        activeExtractPresetId: next.id,
      }));
    }
    setSelectedLlmId(next.id);
  };

  const handleDuplicateLlmPreset = async (preset: LlmApiPreset) => {
    const copy: LlmApiPreset = {
      ...preset,
      id: createId('llm'),
      name: `${preset.name} (副本)`,
    };
    await controller.saveLlmPreset(copy);
    setSelectedLlmId(copy.id);
  };

  const handleSaveLlmDraft = async () => {
    if (!llmDraft) return;
    await controller.saveLlmPreset(llmDraft);
  };

  const handleFetchLlmModels = async () => {
    if (!llmDraft) return;
    const targetPresetId = llmDraft.id;
    const seq = ++llmFetchSeqRef.current;
    setFetchingLlmModels(true);
    setLlmFetchError(null);
    try {
      const models = await controller.fetchModelsForLlmPreset(llmDraft);
      if (
        !mountedRef.current ||
        llmFetchSeqRef.current !== seq ||
        currentLlmIdRef.current !== targetPresetId
      ) {
        return;
      }
      setLlmModels(models);
      setLlmModelFilter('');
    } catch (err) {
      if (
        !mountedRef.current ||
        llmFetchSeqRef.current !== seq ||
        currentLlmIdRef.current !== targetPresetId
      ) {
        return;
      }
      setLlmFetchError(`拉取模型失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (
        mountedRef.current &&
        llmFetchSeqRef.current === seq &&
        currentLlmIdRef.current === targetPresetId
      ) {
        setFetchingLlmModels(false);
      }
    }
  };

  const handleTestLlm = async () => {
    if (!llmDraft) return;
    const targetPresetId = llmDraft.id;
    const seq = ++llmTestSeqRef.current;
    setTestingLlm(true);
    setLlmTestResult(null);
    try {
      const res = await controller.testLlmPreset(llmDraft);
      if (
        !mountedRef.current ||
        llmTestSeqRef.current !== seq ||
        currentLlmIdRef.current !== targetPresetId
      ) {
        return;
      }
      setLlmTestResult(res);
    } catch (err) {
      if (
        !mountedRef.current ||
        llmTestSeqRef.current !== seq ||
        currentLlmIdRef.current !== targetPresetId
      ) {
        return;
      }
      setLlmTestResult({
        ok: false,
        latencyMs: 0,
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (
        mountedRef.current &&
        llmTestSeqRef.current === seq &&
        currentLlmIdRef.current === targetPresetId
      ) {
        setTestingLlm(false);
      }
    }
  };

  const followExtractLabel = activeExtractPreset
    ? `跟随记忆抽取（${activeExtractPreset.name}）`
    : '跟随记忆抽取（未指定）';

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

  return (
    <div class="mg-page mg-page--narrow">
      {/* Card 1: Role Assignment Overview */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <div class="mg-row-between" style={{ marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
              角色指派总览
            </h2>
            <p class="mg-hint" style={{ margin: 0 }}>
              一眼看清各模块使用的副模型渠道，可随时独立分流或统一跟随记忆抽取。
            </p>
          </div>
          <span class="mg-badge mg-mono">{settings.llmPresets.length} 个渠道预设</span>
        </div>

        <div class="mg-role-grid">
          <div class="mg-role-tile">
            <div class="mg-row-between" style={{ marginBottom: '6px' }}>
              <span class="mg-label">记忆抽取</span>
              <span
                class={`mg-badge ${
                  activeExtractPreset ? 'mg-badge--entity' : 'mg-badge--warning'
                }`}
              >
                {activeExtractPreset ? '已就绪' : '待配置'}
              </span>
            </div>
            <select
              class="mg-select"
              value={settings.activeExtractPresetId ?? ''}
              onChange={(e) => {
                const val = (e.target as HTMLSelectElement).value;
                void controller.updateSettings((prev) => ({
                  ...prev,
                  activeExtractPresetId: val ? val : null,
                }));
              }}
            >
              <option value="">暂未指定抽取渠道…</option>
              {settings.llmPresets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.model ? ` (${p.model})` : ''}
                </option>
              ))}
            </select>
          </div>

          <div class="mg-role-tile">
            <div class="mg-row-between" style={{ marginBottom: '6px' }}>
              <span class="mg-label">世界推演</span>
              <span
                class={`mg-badge ${
                  settings.simulation.enabled ? 'mg-badge--success' : 'mg-badge--muted'
                }`}
              >
                {settings.simulation.enabled ? '已开启' : '未开启'}
              </span>
            </div>
            <select
              class="mg-select"
              value={settings.simulation.presetId ?? ''}
              onChange={(e) => {
                const val = (e.target as HTMLSelectElement).value;
                void controller.updateSettings((prev) => ({
                  ...prev,
                  simulation: { ...prev.simulation, presetId: val ? val : null },
                }));
              }}
            >
              <option value="">{followExtractLabel}</option>
              {settings.llmPresets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.model ? ` (${p.model})` : ''}
                </option>
              ))}
            </select>
          </div>

          <div class="mg-role-tile">
            <div class="mg-row-between" style={{ marginBottom: '6px' }}>
              <span class="mg-label">Decision 裁判</span>
              <span
                class={`mg-badge ${
                  settings.retrieval.decisionEnabled ? 'mg-badge--success' : 'mg-badge--muted'
                }`}
              >
                {settings.retrieval.decisionEnabled ? '已启用' : '未启用'}
              </span>
            </div>
            <select
              class="mg-select"
              value={settings.retrieval.decisionPresetId ?? ''}
              onChange={(e) => {
                const val = (e.target as HTMLSelectElement).value;
                void controller.updateSettings((prev) => ({
                  ...prev,
                  retrieval: { ...prev.retrieval, decisionPresetId: val ? val : null },
                }));
              }}
            >
              <option value="">{followExtractLabel}</option>
              {settings.llmPresets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.model ? ` (${p.model})` : ''}
                </option>
              ))}
            </select>
          </div>

          <div class="mg-role-tile">
            <div class="mg-row-between" style={{ marginBottom: '6px' }}>
              <span class="mg-label">Query 重写</span>
              <span
                class={`mg-badge ${
                  settings.retrieval.queryRewriteEnabled ? 'mg-badge--success' : 'mg-badge--muted'
                }`}
              >
                {settings.retrieval.queryRewriteEnabled ? '已启用' : '未启用'}
              </span>
            </div>
            <select
              class="mg-select"
              value={settings.retrieval.queryRewritePresetId ?? ''}
              onChange={(e) => {
                const val = (e.target as HTMLSelectElement).value;
                void controller.updateSettings((prev) => ({
                  ...prev,
                  retrieval: { ...prev.retrieval, queryRewritePresetId: val ? val : null },
                }));
              }}
            >
              <option value="">{followExtractLabel}</option>
              {settings.llmPresets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.model ? ` (${p.model})` : ''}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Card 2: Master Switch, Theme, & Quick Action Buttons */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <div class="mg-col" style={{ gap: '16px' }}>
          <div class="mg-row-between">
            <div>
              <div class="mg-label">启用 ChronoWeave 插件</div>
              <div class="mg-hint">关闭后暂停全部记忆注入、后台抽取、世界推演与聊天框快捷按钮。</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.enabled}
              class={`mg-switch ${settings.enabled ? 'mg-switch--on' : ''}`}
              onClick={() =>
                void controller.updateSettings((prev) => ({ ...prev, enabled: !prev.enabled }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>

          <hr class="mg-divider" />

          {/* Theme Cards */}
          <div>
            <div class="mg-label" style={{ marginBottom: '8px' }}>
              界面主题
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

          <hr class="mg-divider" />

          {/* Quick Buttons */}
          <div>
            <div class="mg-row-between" style={{ marginBottom: '8px', flexWrap: 'wrap', gap: '6px' }}>
              <div>
                <div class="mg-label">聊天框手动快捷按钮</div>
                <div class="mg-hint">
                  只放常用手动动作；打开完整工作台请点击魔法棒菜单「ChronoWeave」或输入{' '}
                  <code class="mg-mono">/cw-open</code>。
                </div>
              </div>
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
            </div>
          </div>
        </div>
      </div>

      {/* Card 3: LLM Preset Library */}
      <div class="mg-col" style={{ gap: '12px' }}>
        <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
              副 API 预设库
            </h2>
            <p class="mg-hint" style={{ margin: 0 }}>
              与 SillyTavern 正文模型完全独立，可供记忆抽取、世界推演、裁判与重写自由复用。
            </p>
          </div>
          <button type="button" class="mg-btn mg-btn--accent" onClick={handleAddLlmPreset}>
            <Plus size={14} />
            新增渠道预设
          </button>
        </div>

        <div class="mg-preset-layout">
          <div class="mg-col mg-preset-list">
            {settings.llmPresets.length === 0 ? (
              <div class="mg-card" style={{ padding: '20px 16px', textAlign: 'center' }}>
                <div class="mg-serif" style={{ fontWeight: 700, marginBottom: '6px' }}>
                  还没有副模型渠道
                </div>
                <p class="mg-hint" style={{ margin: '0 0 12px' }}>
                  建议选用响应快、结构化输出稳定的高性价比模型。
                </p>
                <button
                  type="button"
                  class="mg-btn mg-btn--sm mg-btn--accent"
                  onClick={handleAddLlmPreset}
                >
                  <Plus size={13} />
                  创建首个预设
                </button>
              </div>
            ) : (
              <>
                {settings.llmPresets.map((preset) => {
                  const isExtract = settings.activeExtractPresetId === preset.id;
                  const isSim = settings.simulation.presetId === preset.id;
                  const isSelected = selectedLlmId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      class={`mg-preset-card ${isSelected ? 'mg-preset-card--selected' : ''}`}
                      onClick={() => setSelectedLlmId(preset.id)}
                    >
                      <div class="mg-row-between">
                        <strong style={{ fontSize: '13.5px' }}>{preset.name}</strong>
                        <span class="mg-badge mg-mono">{preset.protocol}</span>
                      </div>
                      <div
                        class="mg-mono mg-hint"
                        style={{
                          fontSize: '11.5px',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {preset.model || '未选择模型'}
                      </div>
                      {(isExtract || isSim) && (
                        <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap', marginTop: '2px' }}>
                          {isExtract && <span class="mg-badge mg-badge--entity">记忆抽取</span>}
                          {isSim && <span class="mg-badge mg-badge--event">世界推演</span>}
                        </div>
                      )}
                    </button>
                  );
                })}
                <button
                  type="button"
                  class="mg-preset-add-card"
                  onClick={handleAddLlmPreset}
                >
                  <Plus size={16} />
                  <span>新增预设</span>
                </button>
              </>
            )}
          </div>

          {llmDraft ? (
            <div class="mg-card mg-preset-editor" style={{ padding: '18px 20px' }}>
              <div
                class="mg-row-between mg-preset-top-actions"
                style={{ marginBottom: '14px', flexWrap: 'wrap', gap: '6px' }}
              >
                <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    class={`mg-btn mg-btn--xs mg-preset-activate-btn ${
                      settings.activeExtractPresetId === llmDraft.id ? 'mg-btn--primary' : ''
                    }`}
                    onClick={() =>
                      void controller.updateSettings((prev) => ({
                        ...prev,
                        activeExtractPresetId: llmDraft.id,
                      }))
                    }
                  >
                    <Sparkles size={12} />
                    {settings.activeExtractPresetId === llmDraft.id ? '当前抽取渠道' : '设为抽取'}
                  </button>

                  <button
                    type="button"
                    class={`mg-btn mg-btn--xs ${
                      settings.simulation.presetId === llmDraft.id ? 'mg-btn--accent' : ''
                    }`}
                    onClick={() =>
                      void controller.updateSettings((prev) => ({
                        ...prev,
                        simulation: {
                          ...prev.simulation,
                          presetId:
                            prev.simulation.presetId === llmDraft.id ? null : llmDraft.id,
                        },
                      }))
                    }
                  >
                    <Orbit size={12} />
                    {settings.simulation.presetId === llmDraft.id
                      ? '专属推演渠道（点此改跟随）'
                      : '设为推演'}
                  </button>
                </div>

                <div class="mg-row" style={{ gap: '6px' }}>
                  <button
                    type="button"
                    class="mg-btn mg-btn--xs"
                    onClick={() => handleDuplicateLlmPreset(llmDraft)}
                  >
                    <Copy size={12} />
                    复制
                  </button>
                  <button
                    type="button"
                    class="mg-btn mg-btn--xs mg-btn--danger"
                    onClick={() => controller.deleteLlmPreset(llmDraft.id)}
                  >
                    <Trash2 size={12} />
                    删除
                  </button>
                </div>
              </div>

              <div class="mg-form-grid mg-form-grid--mobile-2col">
                <div class="mg-field mg-mobile-full">
                  <label class="mg-label">渠道名</label>
                  <input
                    type="text"
                    class="mg-input"
                    value={llmDraft.name}
                    onInput={(e) =>
                      setLlmDraft({ ...llmDraft, name: (e.target as HTMLInputElement).value })
                    }
                  />
                </div>

                <div class="mg-field mg-mobile-full">
                  <label class="mg-label">请求协议</label>
                  <select
                    class="mg-select"
                    value={llmDraft.protocol}
                    onChange={(e) =>
                      setLlmDraft({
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
                        setLlmDraft({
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
                    placeholder="https://api.openai.com/v1"
                    value={llmDraft.baseUrl}
                    onInput={(e) =>
                      setLlmDraft({ ...llmDraft, baseUrl: (e.target as HTMLInputElement).value })
                    }
                  />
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
                        setLlmDraft({ ...llmDraft, apiKey: (e.target as HTMLInputElement).value })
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
                        setLlmDraft({ ...llmDraft, model: (e.target as HTMLInputElement).value })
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
                            setLlmDraft({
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

                {/* Collapsible Advanced Generation Parameters */}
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
                        <span class="mg-guard-collapse-title">生成与传输参数（温度 / Token / 超时 / 思考 / 流式）</span>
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
                                setLlmDraft({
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
                                setLlmDraft({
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
                                setLlmDraft({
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
                                setLlmDraft({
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
                                  setLlmDraft({ ...llmDraft, stream: !llmDraft.stream })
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
                                setLlmDraft({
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

              {llmTestResult && (
                <div
                  class={`mg-alert ${llmTestResult.ok ? 'mg-alert--success' : 'mg-alert--danger'}`}
                  style={{ marginTop: '14px' }}
                >
                  {llmTestResult.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                  <div>
                    <strong>
                      {llmTestResult.ok ? '连通测试通过' : '连通测试失败'} ·{' '}
                      <span class="mg-mono">{llmTestResult.latencyMs}ms</span>
                    </strong>
                    <div>{llmTestResult.detail}</div>
                  </div>
                </div>
              )}

              <div class="mg-row-between mg-preset-footer-actions" style={{ marginTop: '16px' }}>
                <button
                  type="button"
                  class="mg-btn"
                  disabled={testingLlm}
                  onClick={handleTestLlm}
                >
                  {testingLlm ? <Loader2 size={14} class="mg-spin" /> : <Wifi size={14} />}
                  测试连通性
                </button>
                <button
                  type="button"
                  class="mg-btn mg-btn--primary"
                  onClick={handleSaveLlmDraft}
                >
                  <Save size={14} />
                  保存渠道预设
                </button>
              </div>
            </div>
          ) : (
            <div class="mg-card" style={{ padding: '28px', color: 'var(--mg-ink-muted)' }}>
              在左侧新增或选择一个副模型渠道进行编辑。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

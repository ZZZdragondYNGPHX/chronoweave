import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Download,
  FlaskConical,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  BUILTIN_TAG_CLEAN_PRESETS,
  type FloorChronicleItem,
  type MemoGraphController,
  type MemoGraphSettings,
  type TagAction,
  type TagCleanPreset,
  type TagCleanRule,
} from '../../../types';
import { TAG_ACTION_LABELS } from '../../components/labels';

const DEFAULT_SANDBOX_RAW = `<think>\n主角此刻心里暗自盘算着隐瞒怀表的事情。\n</think>\n<content>\n沈辞轻轻合上怀表盖，不动声色地放回大衣内袋：“昨晚我一直在书房整理旧信，没见过那把钥匙。”\n</content>\n<UpdateVariable>\n{"沈辞.信任度": 42, "怀表.位置": "大衣内袋"}\n</UpdateVariable>\n<ooc>（这里安排一个伏笔）</ooc>`;

interface TagCleaningSectionProps {
  chatId: string | null;
  settings: MemoGraphSettings;
  characterKey: string | null;
  characterName: string;
  chronicle: FloorChronicleItem[];
  controller: MemoGraphController;
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function TagCleaningSection({
  chatId,
  settings,
  characterKey,
  characterName,
  chronicle,
  controller,
}: TagCleaningSectionProps) {
  const [ruleScope, setRuleScope] = useState<'global' | 'character'>('global');
  const [addRuleTab, setAddRuleTab] = useState<'tag_name' | 'custom_regex'>('tag_name');
  const [newRuleName, setNewRuleName] = useState('');
  const [newTagName, setNewTagName] = useState('');
  const [newRuleAction, setNewRuleAction] = useState<TagAction>('drop_block');
  const [newChannelName, setNewChannelName] = useState('');
  const [newRegexPattern, setNewRegexPattern] = useState('');
  const [newRegexFlags, setNewRegexFlags] = useState('gis');
  const [newRegexReplace, setNewRegexReplace] = useState('');
  const [sandboxRaw, setSandboxRaw] = useState(DEFAULT_SANDBOX_RAW);
  const [selectedSandboxFloor, setSelectedSandboxFloor] = useState('');
  const [sandboxTab, setSandboxTab] = useState<'prose' | 'removed'>('prose');
  const [syncStatus, setSyncStatus] = useState<{
    available: boolean;
    mode: 'bridge' | 'settings' | 'none';
  }>(() => controller.getInkframeTagCleanSyncStatus());
  const [syncBusy, setSyncBusy] = useState<'pull' | 'push' | null>(null);
  const [syncFeedback, setSyncFeedback] = useState<{
    level: 'success' | 'danger';
    message: string;
  } | null>(null);
  const [presetBusyId, setPresetBusyId] = useState<string | null>(null);
  const [newPresetName, setNewPresetName] = useState('');
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetError, setPresetError] = useState<string | null>(null);

  useEffect(() => {
    setSyncStatus(controller.getInkframeTagCleanSyncStatus());
  }, [controller]);

  useEffect(() => {
    setSandboxRaw(DEFAULT_SANDBOX_RAW);
    setSelectedSandboxFloor('');
  }, [chatId]);

  useEffect(() => {
    setRuleScope('global');
    setAddRuleTab('tag_name');
    setNewRuleName('');
    setNewTagName('');
    setNewRuleAction('drop_block');
    setNewChannelName('');
    setNewRegexPattern('');
    setNewRegexFlags('gis');
    setNewRegexReplace('');
    setSyncFeedback(null);
    setPresetError(null);
  }, [characterKey]);

  const hasCharOverride = Boolean(
    characterKey && settings.characterRuleOverrides[characterKey],
  );
  const scopedRules: TagCleanRule[] = useMemo(() => {
    const list =
      ruleScope === 'character' && characterKey && settings.characterRuleOverrides[characterKey]
        ? settings.characterRuleOverrides[characterKey]
        : settings.tagRules;
    return [...list].sort((a, b) => a.order - b.order);
  }, [ruleScope, characterKey, settings.tagRules, settings.characterRuleOverrides]);

  const sandboxResult = useMemo(
    () => controller.previewTagCleaning(sandboxRaw, scopedRules),
    [controller, sandboxRaw, scopedRules],
  );

  const updateScopedRules = async (nextRules: TagCleanRule[]) => {
    const normalized = nextRules.map((r, idx) => ({ ...r, order: (idx + 1) * 10 }));
    await controller.updateSettings((prev) => {
      if (ruleScope === 'character' && characterKey) {
        return {
          ...prev,
          characterRuleOverrides: {
            ...prev.characterRuleOverrides,
            [characterKey]: normalized,
          },
        };
      }
      return { ...prev, tagRules: normalized };
    });
  };

  const handleAddCustomRule = async () => {
    if (addRuleTab === 'tag_name') {
      const cleanTag = newTagName.trim().replace(/^<|>$/g, '').replace(/^\//, '').trim();
      if (!cleanTag || !/^[^\s<>/"'=]+$/.test(cleanTag)) return;
      const rule: TagCleanRule = {
        id: createId('rule'),
        name: newRuleName.trim() || `${TAG_ACTION_LABELS[newRuleAction]} <${cleanTag}>`,
        enabled: true,
        builtIn: false,
        mode: 'tag_name',
        tagName: cleanTag,
        action: newRuleAction,
        channelName:
          newRuleAction === 'extract_channel'
            ? newChannelName.trim() || cleanTag.toLowerCase()
            : undefined,
        order: (scopedRules.length + 1) * 10,
      };
      await updateScopedRules([...scopedRules, rule]);
      setNewRuleName('');
      setNewTagName('');
      setNewChannelName('');
    } else {
      if (!newRegexPattern.trim()) return;
      const rule: TagCleanRule = {
        id: createId('rule'),
        name: newRuleName.trim() || `自定义正则 /${newRegexPattern.slice(0, 18)}/`,
        enabled: true,
        builtIn: false,
        mode: 'custom_regex',
        pattern: newRegexPattern,
        flags: newRegexFlags.trim() || 'gis',
        action: newRuleAction,
        channelName:
          newRuleAction === 'extract_channel'
            ? newChannelName.trim() || 'custom'
            : undefined,
        replaceWith: newRegexReplace.length > 0 ? newRegexReplace : undefined,
        order: (scopedRules.length + 1) * 10,
      };
      await updateScopedRules([...scopedRules, rule]);
      setNewRuleName('');
      setNewRegexPattern('');
      setNewRegexReplace('');
      setNewChannelName('');
    }
  };

  const allPresets = useMemo<TagCleanPreset[]>(
    () => [...BUILTIN_TAG_CLEAN_PRESETS, ...(settings.tagCleanPresets ?? [])],
    [settings.tagCleanPresets],
  );

  const scopeLabel =
    ruleScope === 'character' && characterKey
      ? `角色「${characterName}」覆盖`
      : '全局规则';

  const handleRefreshSyncStatus = () => {
    setSyncStatus(controller.getInkframeTagCleanSyncStatus());
    setSyncFeedback(null);
  };

  const handleSyncPull = async () => {
    if (syncBusy) return;
    setSyncBusy('pull');
    setSyncFeedback(null);
    try {
      const result = await controller.pullTagCleanRulesFromInkframe(ruleScope);
      setSyncStatus(controller.getInkframeTagCleanSyncStatus());
      setSyncFeedback({
        level: 'success',
        message: `已从 Inkframe 拉取 ${result.count} 条规则到${scopeLabel}`,
      });
    } catch (err) {
      setSyncStatus(controller.getInkframeTagCleanSyncStatus());
      setSyncFeedback({
        level: 'danger',
        message: err instanceof Error ? err.message : '从 Inkframe 拉取规则失败',
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handleSyncPush = async () => {
    if (syncBusy) return;
    setSyncBusy('push');
    setSyncFeedback(null);
    try {
      const result = await controller.pushTagCleanRulesToInkframe(ruleScope);
      setSyncStatus(controller.getInkframeTagCleanSyncStatus());
      setSyncFeedback({
        level: 'success',
        message: `已将 ${result.count} 条${scopeLabel}推送到 Inkframe`,
      });
    } catch (err) {
      setSyncStatus(controller.getInkframeTagCleanSyncStatus());
      setSyncFeedback({
        level: 'danger',
        message: err instanceof Error ? err.message : '推送规则到 Inkframe 失败',
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handleApplyPreset = async (preset: TagCleanPreset) => {
    if (presetBusyId) return;
    setPresetBusyId(preset.id);
    setPresetError(null);
    try {
      await controller.applyTagCleanPreset(preset, ruleScope);
    } catch (err) {
      setPresetError(err instanceof Error ? err.message : '应用预设失败');
    } finally {
      setPresetBusyId(null);
    }
  };

  const handleDeletePreset = async (presetId: string) => {
    if (presetBusyId) return;
    setPresetBusyId(presetId);
    setPresetError(null);
    try {
      await controller.deleteTagCleanPreset(presetId);
    } catch (err) {
      setPresetError(err instanceof Error ? err.message : '删除预设失败');
    } finally {
      setPresetBusyId(null);
    }
  };

  const handleSaveCurrentAsPreset = async () => {
    const trimmed = newPresetName.trim();
    if (!trimmed || savingPreset) return;
    setSavingPreset(true);
    setPresetError(null);
    try {
      await controller.saveTagCleanPreset({
        id: createId('preset'),
        name: trimmed,
        stripInvisibleChars: settings.compatibility.stripInvisibleChars,
        rules: scopedRules.map((r) => ({ ...r })),
      });
      setNewPresetName('');
    } catch (err) {
      setPresetError(err instanceof Error ? err.message : '保存预设失败');
    } finally {
      setSavingPreset(false);
    }
  };

  const handleMoveRule = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= scopedRules.length) return;
    const copy = [...scopedRules];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved);
    await updateScopedRules(copy);
  };

  return (
    <div class="mg-col" style={{ gap: '16px' }}>
      <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
            标签清洗规则
          </h2>
          <p class="mg-hint" style={{ margin: 0 }}>
            抽取前剥离思维链、状态栏与 OOC 标签，只在副本中处理，绝不改动原聊天。
          </p>
        </div>

        <div class="mg-row" style={{ gap: '6px' }}>
          <button
            type="button"
            class={`mg-btn mg-btn--sm ${ruleScope === 'global' ? 'mg-btn--primary' : ''}`}
            onClick={() => setRuleScope('global')}
          >
            全局规则
          </button>
          <button
            type="button"
            class={`mg-btn mg-btn--sm ${ruleScope === 'character' ? 'mg-btn--primary' : ''}`}
            disabled={!characterKey}
            title={characterKey ? `编辑角色「${characterName}」专属覆盖` : '当前未加载角色卡'}
            onClick={() => setRuleScope('character')}
          >
            角色覆盖{characterName ? ` · ${characterName}` : ''}
          </button>
        </div>
      </div>

      {/* Cross-Plugin Inkframe Sync Bar */}
      <div class="mg-card mg-tag-sync-bar">
        <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
            <span class="mg-serif" style={{ fontSize: '14px', fontWeight: 700 }}>
              与 Inkframe 一键同步
            </span>
            {syncStatus.mode === 'bridge' ? (
              <span class="mg-badge mg-badge--success">已连接 Inkframe（实时）</span>
            ) : syncStatus.mode === 'settings' ? (
              <span class="mg-badge mg-badge--entity">已检测到 Inkframe 配置</span>
            ) : (
              <span class="mg-badge mg-badge--muted">未检测到 Inkframe</span>
            )}
            <button
              type="button"
              class="mg-icon-btn"
              aria-label="重新检测 Inkframe 连接状态"
              title="重新检测 Inkframe 连接状态"
              disabled={syncBusy !== null}
              onClick={handleRefreshSyncStatus}
            >
              <RefreshCw size={13} />
            </button>
          </div>

          <div class="mg-row mg-tag-sync-actions" style={{ gap: '6px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class="mg-btn mg-btn--sm"
              aria-label="从 Inkframe 拉取标签清洗规则"
              title={
                syncStatus.available
                  ? `从 Inkframe 拉取规则到${scopeLabel}`
                  : '未检测到 Inkframe，请先启用 Inkframe'
              }
              disabled={syncBusy !== null || !syncStatus.available}
              onClick={handleSyncPull}
            >
              {syncBusy === 'pull' ? (
                <Loader2 size={13} class="mg-spin" />
              ) : (
                <Download size={13} />
              )}
              从 Inkframe 拉取
            </button>
            <button
              type="button"
              class="mg-btn mg-btn--sm"
              aria-label="推送标签清洗规则到 Inkframe"
              title={
                syncStatus.available
                  ? `将当前${scopeLabel}推送到 Inkframe`
                  : '未检测到 Inkframe，请先启用 Inkframe'
              }
              disabled={syncBusy !== null || !syncStatus.available}
              onClick={handleSyncPush}
            >
              {syncBusy === 'push' ? (
                <Loader2 size={13} class="mg-spin" />
              ) : (
                <Upload size={13} />
              )}
              推送到 Inkframe
            </button>
          </div>
        </div>

        <p class="mg-hint" style={{ margin: 0 }}>
          同步当前规则集；全局同步同时更新不可见字符设置，角色覆盖不改全局开关。同步回 ChronoWeave 时保留分流通道。
        </p>

        {syncFeedback && (
          <div class={`mg-alert mg-alert--${syncFeedback.level}`} role="status">
            <span>{syncFeedback.message}</span>
          </div>
        )}
      </div>

      {/* Quick Presets */}
      <div class="mg-card" style={{ padding: '14px 16px' }}>
        <div class="mg-row-between" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
          <div class="mg-row" style={{ gap: '7px' }}>
            <Sparkles size={14} style={{ color: 'var(--mg-entity)' }} />
            <span class="mg-serif" style={{ fontSize: '15px', fontWeight: 700 }}>
              快速布置预设
            </span>
          </div>
          <span class="mg-badge">应用目标：{scopeLabel}</span>
        </div>

        <div class="mg-tag-preset-grid">
          {allPresets.map((preset) => {
            const isBusy = presetBusyId === preset.id;
            return (
              <div key={preset.id} class="mg-tag-preset-item">
                <div class="mg-col" style={{ gap: '4px' }}>
                  <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '13px' }}>{preset.name}</strong>
                    {preset.builtIn ? (
                      <span class="mg-badge">内置</span>
                    ) : (
                      <span class="mg-badge mg-badge--loop">自定义</span>
                    )}
                    <span class="mg-badge mg-mono">{preset.rules.length} 条规则</span>
                  </div>
                  {preset.description && (
                    <div class="mg-hint" style={{ fontSize: '11.5px' }}>
                      {preset.description}
                    </div>
                  )}
                </div>

                <div class="mg-row" style={{ justifyContent: 'flex-end', gap: '6px' }}>
                  <button
                    type="button"
                    class="mg-btn mg-btn--xs mg-btn--primary"
                    aria-label={`一键应用预设 ${preset.name}`}
                    disabled={presetBusyId !== null}
                    onClick={() => handleApplyPreset(preset)}
                  >
                    {isBusy && <Loader2 size={12} class="mg-spin" />}
                    一键应用
                  </button>
                  {!preset.builtIn && (
                    <button
                      type="button"
                      class="mg-icon-btn"
                      aria-label={`删除自定义预设 ${preset.name}`}
                      title="删除自定义预设"
                      style={{ color: 'var(--mg-danger)' }}
                      disabled={presetBusyId !== null}
                      onClick={() => handleDeletePreset(preset.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div class="mg-tag-preset-save-row" style={{ marginTop: '10px' }}>
          <input
            type="text"
            class="mg-input"
            aria-label="自定义预设名称"
            placeholder="输入预设名称，将当前规则另存为预设…"
            value={newPresetName}
            onInput={(e) => setNewPresetName((e.target as HTMLInputElement).value)}
          />
          <button
            type="button"
            class="mg-btn mg-btn--sm mg-btn--accent"
            aria-label="保存当前为预设"
            disabled={!newPresetName.trim() || savingPreset}
            onClick={handleSaveCurrentAsPreset}
          >
            {savingPreset ? (
              <Loader2 size={13} class="mg-spin" />
            ) : (
              <BookmarkPlus size={13} />
            )}
            保存当前为预设
          </button>
        </div>

        {presetError && (
          <div class="mg-alert mg-alert--danger" role="alert" style={{ marginTop: '8px' }}>
            <span>{presetError}</span>
          </div>
        )}
      </div>

      {ruleScope === 'character' && characterKey && !hasCharOverride && (
        <div class="mg-alert mg-alert--info">
          <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '8px' }}>
            <span>
              角色「{characterName}」目前继承全局规则。可以为该角色卡派生一份专属清洗表。
            </span>
            <button
              type="button"
              class="mg-btn mg-btn--sm mg-btn--primary"
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  characterRuleOverrides: {
                    ...prev.characterRuleOverrides,
                    [characterKey]: prev.tagRules.map((r) => ({ ...r })),
                  },
                }))
              }
            >
              派生专属覆盖
            </button>
          </div>
        </div>
      )}

      {ruleScope === 'character' && characterKey && hasCharOverride && (
        <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <span class="mg-badge mg-badge--loop">
            正在编辑角色「{characterName}」专属覆盖
          </span>
          <button
            type="button"
            class="mg-btn mg-btn--xs mg-btn--danger"
            onClick={() =>
              controller.updateSettings((prev) => {
                const nextOverrides = { ...prev.characterRuleOverrides };
                delete nextOverrides[characterKey];
                return { ...prev, characterRuleOverrides: nextOverrides };
              })
            }
          >
            移除覆盖（恢复继承全局）
          </button>
        </div>
      )}

      {/* Rules List */}
      <div class="mg-col" style={{ gap: '8px' }}>
        {scopedRules.map((rule, idx) => (
          <div key={rule.id} class="mg-rule-row">
            <div class="mg-row" style={{ gap: '10px', flex: 1, minWidth: 0 }}>
              <button
                type="button"
                role="switch"
                aria-checked={rule.enabled}
                class={`mg-switch ${rule.enabled ? 'mg-switch--on' : ''}`}
                onClick={() =>
                  updateScopedRules(
                    scopedRules.map((r) =>
                      r.id === rule.id ? { ...r, enabled: !r.enabled } : r,
                    ),
                  )
                }
              >
                <span class="mg-switch-thumb" />
              </button>

              <div style={{ minWidth: 0, flex: 1 }}>
                <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: '13px' }}>{rule.name}</strong>
                  {rule.builtIn ? (
                    <span class="mg-badge">内置</span>
                  ) : (
                    <span class="mg-badge mg-badge--loop">自定义</span>
                  )}
                  <span
                    class={`mg-badge ${
                      rule.action === 'drop_block'
                        ? 'mg-badge--event'
                        : rule.action === 'extract_channel'
                          ? 'mg-badge--tom'
                          : 'mg-badge--entity'
                    }`}
                  >
                    {TAG_ACTION_LABELS[rule.action]}
                    {rule.action === 'extract_channel' && rule.channelName
                      ? ` → ${rule.channelName}`
                      : ''}
                  </span>
                </div>
                <div class="mg-mono mg-hint" style={{ fontSize: '11.5px', marginTop: '2px' }}>
                  {rule.mode === 'tag_name'
                    ? `<${rule.tagName}>…</${rule.tagName}>（容错大小写/属性/未闭合）`
                    : `/${rule.pattern}/${rule.flags ?? 'gis'}${rule.replaceWith ? ` → "${rule.replaceWith}"` : ''}`}
                </div>
              </div>
            </div>

            <div class="mg-row" style={{ gap: '4px', flexShrink: 0 }}>
              <button
                type="button"
                class="mg-icon-btn"
                title="上移优先级"
                disabled={idx === 0}
                onClick={() => handleMoveRule(idx, -1)}
              >
                <ArrowUp size={13} />
              </button>
              <button
                type="button"
                class="mg-icon-btn"
                title="下移优先级"
                disabled={idx === scopedRules.length - 1}
                onClick={() => handleMoveRule(idx, 1)}
              >
                <ArrowDown size={13} />
              </button>
              {!rule.builtIn && (
                <button
                  type="button"
                  class="mg-icon-btn"
                  title="删除自定义规则"
                  style={{ color: 'var(--mg-danger)' }}
                  onClick={() =>
                    updateScopedRules(scopedRules.filter((r) => r.id !== rule.id))
                  }
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Add Custom Rule */}
      <div class="mg-card" style={{ padding: '16px 18px' }}>
        <div class="mg-row-between" style={{ marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
          <span class="mg-serif" style={{ fontSize: '15px', fontWeight: 700 }}>
            添加自定义规则
          </span>
          <div class="mg-row" style={{ gap: '6px' }}>
            <button
              type="button"
              class={`mg-chip ${addRuleTab === 'tag_name' ? 'mg-chip--active' : ''}`}
              onClick={() => setAddRuleTab('tag_name')}
            >
              按标签名
            </button>
            <button
              type="button"
              class={`mg-chip ${addRuleTab === 'custom_regex' ? 'mg-chip--active' : ''}`}
              onClick={() => setAddRuleTab('custom_regex')}
            >
              按自定义正则
            </button>
          </div>
        </div>

        <div class="mg-form-grid">
          <div class="mg-field">
            <label class="mg-label">规则名称（可选）</label>
            <input
              type="text"
              class="mg-input"
              placeholder="如：排除 OOC 旁白块"
              value={newRuleName}
              onInput={(e) => setNewRuleName((e.target as HTMLInputElement).value)}
            />
          </div>

          <div class="mg-field">
            <label class="mg-label">处理动作</label>
            <select
              class="mg-select"
              value={newRuleAction}
              onChange={(e) =>
                setNewRuleAction((e.target as HTMLSelectElement).value as TagAction)
              }
            >
              <option value="drop_block">整块排除（不进入正文抽取）</option>
              <option value="unwrap_keep">去壳保留正文（仅剥离外层标签）</option>
              <option value="extract_channel">分流至专用通道</option>
            </select>
          </div>

          {addRuleTab === 'tag_name' ? (
            <div class="mg-field">
              <label class="mg-label">标签名（无需尖括号）</label>
              <input
                type="text"
                class="mg-input mg-mono"
                placeholder="例如：ooc、inner_monologue、cot"
                value={newTagName}
                onInput={(e) => setNewTagName((e.target as HTMLInputElement).value)}
              />
            </div>
          ) : (
            <>
              <div class="mg-field mg-form-span-2">
                <label class="mg-label">正则表达式源码</label>
                <input
                  type="text"
                  class="mg-input mg-mono"
                  placeholder="例如：\[OOC:[^\]]*\]"
                  value={newRegexPattern}
                  onInput={(e) => setNewRegexPattern((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="mg-field">
                <label class="mg-label">Flags</label>
                <input
                  type="text"
                  class="mg-input mg-mono"
                  placeholder="gis"
                  value={newRegexFlags}
                  onInput={(e) => setNewRegexFlags((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="mg-field">
                <label class="mg-label">替换文本（留空即移除）</label>
                <input
                  type="text"
                  class="mg-input mg-mono"
                  placeholder="留空即移除"
                  value={newRegexReplace}
                  onInput={(e) => setNewRegexReplace((e.target as HTMLInputElement).value)}
                />
              </div>
            </>
          )}

          {newRuleAction === 'extract_channel' && (
            <div class="mg-field">
              <label class="mg-label">分流通道名</label>
              <input
                type="text"
                class="mg-input mg-mono"
                placeholder="如：mvu / status / lore"
                value={newChannelName}
                onInput={(e) => setNewChannelName((e.target as HTMLInputElement).value)}
              />
            </div>
          )}
        </div>

        <div style={{ marginTop: '12px', display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            class="mg-btn mg-btn--sm mg-btn--accent"
            onClick={handleAddCustomRule}
          >
            <Plus size={13} />
            添加到当前规则集
          </button>
        </div>
      </div>

      {/* Live Sandbox */}
      <div class="mg-card" style={{ padding: '16px 18px' }}>
        <div class="mg-row-between" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
          <div class="mg-row" style={{ gap: '7px' }}>
            <FlaskConical size={15} style={{ color: 'var(--mg-event)' }} />
            <span class="mg-serif" style={{ fontSize: '15px', fontWeight: 700 }}>
              清洗预览沙盒
            </span>
          </div>

          {chronicle.length > 0 && (
            <select
              class="mg-select mg-sandbox-select"
              style={{ width: 'auto', minWidth: '210px', padding: '5px 8px', fontSize: '12px' }}
              value={selectedSandboxFloor}
              onChange={(e) => {
                const rawVal = (e.target as HTMLSelectElement).value;
                setSelectedSandboxFloor(rawVal);
                if (!rawVal) {
                  setSandboxRaw(DEFAULT_SANDBOX_RAW);
                  return;
                }
                const floorNum = Number(rawVal);
                const found = chronicle.find((c) => c.floorId === floorNum);
                if (found) setSandboxRaw(found.rawText);
              }}
            >
              <option value="">载入当前聊天楼层原文…</option>
              {chronicle
                .slice()
                .reverse()
                .map((c) => (
                  <option key={`${c.floorId}-${c.swipeId}`} value={String(c.floorId)}>
                    #{c.floorId} {c.speaker}: {c.previewText.slice(0, 24)}
                  </option>
                ))}
            </select>
          )}
        </div>

        <div class="mg-field" style={{ marginBottom: '12px' }}>
          <label class="mg-label">测试原文（仅用于预览，不影响原对话）</label>
          <textarea
            class="mg-textarea mg-mono"
            rows={4}
            style={{ fontSize: '12px' }}
            value={sandboxRaw}
            onInput={(e) => {
              setSelectedSandboxFloor('');
              setSandboxRaw((e.target as HTMLTextAreaElement).value);
            }}
          />
        </div>

        {sandboxResult.warnings.length > 0 && (
          <div class="mg-alert mg-alert--warning" style={{ marginBottom: '12px' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
            <div>
              {sandboxResult.warnings.map((w, i) => (
                <div key={i}>{w}</div>
              ))}
            </div>
          </div>
        )}

        <div
          class="mg-mobile-segmented"
          role="tablist"
          aria-label="清洗结果切换"
          style={{ marginBottom: '10px' }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={sandboxTab === 'prose'}
            class={`mg-mobile-seg-btn ${sandboxTab === 'prose' ? 'mg-mobile-seg-btn--active' : ''}`}
            onClick={() => setSandboxTab('prose')}
          >
            纯净正文 ({sandboxResult.cleanedProse.length}字)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sandboxTab === 'removed'}
            class={`mg-mobile-seg-btn ${sandboxTab === 'removed' ? 'mg-mobile-seg-btn--active' : ''}`}
            onClick={() => setSandboxTab('removed')}
          >
            分流与排除 ({sandboxResult.removedSegments.length})
          </button>
        </div>

        <div class={`mg-sandbox-grid mg-sandbox-grid--mobile-${sandboxTab}`}>
          <div class="mg-panel mg-sandbox-panel--prose">
            <div class="mg-panel-header">
              <span class="mg-panel-title" style={{ fontSize: '13px' }}>
                送入抽取的纯净正文
              </span>
              <span class="mg-hint mg-mono">{sandboxResult.cleanedProse.length} 字</span>
            </div>
            <div
              class="mg-panel-body mg-serif"
              style={{
                whiteSpace: 'pre-wrap',
                fontSize: '13px',
                minHeight: '110px',
                maxHeight: '220px',
              }}
            >
              {sandboxResult.cleanedProse || '（清洗后正文为空）'}
            </div>
          </div>

          <div class="mg-panel mg-sandbox-panel--removed">
            <div class="mg-panel-header">
              <span class="mg-panel-title" style={{ fontSize: '13px' }}>
                被排除 / 分流的标签块
              </span>
              <span class="mg-hint mg-mono">命中 {sandboxResult.removedSegments.length} 处</span>
            </div>
            <div
              class="mg-panel-body"
              style={{ minHeight: '110px', maxHeight: '220px', gap: '8px' }}
            >
              {sandboxResult.removedSegments.length === 0 ? (
                <span class="mg-hint">未命中任何规则</span>
              ) : (
                sandboxResult.removedSegments.map((seg, i) => (
                  <div
                    key={i}
                    class="mg-card"
                    style={{ padding: '8px 10px', fontSize: '12px' }}
                  >
                    <div class="mg-row" style={{ gap: '6px', marginBottom: '4px', flexWrap: 'wrap' }}>
                      <strong>{seg.ruleName}</strong>
                      <span
                        class={`mg-badge ${
                          seg.action === 'extract_channel'
                            ? 'mg-badge--tom'
                            : seg.action === 'drop_block'
                              ? 'mg-badge--event'
                              : 'mg-badge--entity'
                        }`}
                      >
                        {TAG_ACTION_LABELS[seg.action]}
                        {seg.channelName ? ` · ${seg.channelName}` : ''}
                      </span>
                    </div>
                    <div
                      class="mg-mono mg-hint"
                      style={{
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                        fontSize: '11px',
                      }}
                    >
                      {seg.raw.slice(0, 220)}
                      {seg.raw.length > 220 ? '…' : ''}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

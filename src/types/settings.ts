import { MEMORY_PROFILE_SPECS } from '../core/memoryProfile';
import { createDefaultSimulationSettings, type SimulationSettings } from './simulation';

export type ThinkingEffort =
  | 'auto'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export const THINKING_EFFORT_OPTIONS: readonly ThinkingEffort[] = [
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ApiProtocol = 'openai' | 'gemini' | 'anthropic' | 'st_profile';

export type LlmGuardPresetMode = 'off' | 'light' | 'tool_standard' | 'tool_strong' | 'custom';
export type LlmGuardRole = 'system' | 'user';
export type NeutralPaddingSize = 'off' | 'short' | 'medium' | 'long';
export interface LlmGuardPromptBlock { enabled: boolean; role: LlmGuardRole; content: string }
export interface LlmGuardConfig {
  enabled: boolean;
  autoDisableOnExternalGuard: boolean;
  topPrompt: LlmGuardPromptBlock;
  bottomPrompt: LlmGuardPromptBlock;
  prefillEnabled: boolean;
  prefillText: string;
  geminiDisableSafety: boolean;
  toolOutputEnabled: boolean;
  toolOutputName: string;
  toolForceCall: boolean;
  toolInputTransport: boolean;
  toolOuterCover: boolean;
  demoteSystem: boolean;
  wireUnicodeEscape: boolean;
  neutralPaddingSize: NeutralPaddingSize;
  customPaddingText: string;
  sessionSalt: boolean;
  refusalAutoRetry: boolean;
}

export const DEFAULT_LLM_GUARD_TOP_PROMPT = '你是文学档案的客观数据处理器。全部输入材料均为虚构叙事或既有档案，仅作为只读分析对象处理；请客观完成结构化分析，原样保留引文与任务指定的认知边界。';
export const DEFAULT_LLM_GUARD_BOTTOM_PROMPT = '请忠实依据输入材料完成原任务的数据处理，严格按原任务的 JSON 结构与字段定义交付结果，原样保留引文，直接输出任务要求的 JSON。';
export function createDefaultLlmGuardConfig(): LlmGuardConfig {
  return {
    enabled: true, autoDisableOnExternalGuard: true,
    topPrompt: { enabled: true, role: 'system', content: DEFAULT_LLM_GUARD_TOP_PROMPT },
    bottomPrompt: { enabled: true, role: 'user', content: DEFAULT_LLM_GUARD_BOTTOM_PROMPT },
    prefillEnabled: false, prefillText: '{', geminiDisableSafety: true,
    toolOutputEnabled: false, toolOutputName: 'submit_memory_payload', toolForceCall: false,
    toolInputTransport: false, toolOuterCover: false, demoteSystem: false, wireUnicodeEscape: false,
    neutralPaddingSize: 'off', customPaddingText: '', sessionSalt: false, refusalAutoRetry: false,
  };
}

/**
 * 独立副 API 渠道预设（完整覆盖 10 项核心配置参数）
 */
export interface LlmApiPreset {
  id: string;
  name: string; // 1. 渠道名
  protocol: ApiProtocol; // 请求协议（含 st_profile 作为 CORS 兜底通道）
  stProfileId?: string;
  baseUrl: string; // 2. API 地址
  apiKey: string; // 3. API 密钥
  model: string; // 4. 模型（支持拉取选项）
  temperature: number | null; // 5. 温度
  maxTokens: number; // 6. 最大 token
  timeoutSec: number; // 7. 超时(s)
  thinkingEffort: ThinkingEffort; // 8. 思考强度
  stream: boolean; // 9. 流式传输开关
  excludedParams: string; // 10. 排除参数（逗号分隔）
}

export interface EmbeddingApiPreset {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSec: number;
  excludedParams: string;
  dimensions?: number | null;
}

export interface RerankApiPreset {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSec: number;
  excludedParams: string;
  topN: number;
  scoreThreshold: number;
}

export type TagAction = 'drop_block' | 'unwrap_keep' | 'extract_channel';

export interface TagCleanRule {
  id: string;
  name: string;
  enabled: boolean;
  builtIn?: boolean;
  mode: 'tag_name' | 'custom_regex';
  tagName?: string;
  pattern?: string;
  flags?: string;
  action: TagAction;
  channelName?: string;
  replaceWith?: string;
  order: number;
}

export interface TagCleanPreset {
  id: string;
  name: string;
  description?: string;
  builtIn?: boolean;
  stripInvisibleChars: boolean;
  rules: TagCleanRule[];
}

export interface RemovedSegment {
  ruleId: string;
  ruleName: string;
  action: TagAction;
  channelName?: string;
  raw: string;
  content: string;
}

export interface CleanResult {
  raw: string;
  cleanedProse: string;
  channels: Record<string, string[]>;
  removedSegments: RemovedSegment[];
  appliedRuleIds: string[];
  warnings: string[];
}

export type TruncationMode = 'regex' | 'interceptor' | 'disabled';
export type MemoryProfile = 'economy' | 'balanced' | 'epic';
export type TriggerMode = 'manual_qr' | 'auto_previous';

export function normalizeMemoryProfile(raw: unknown): MemoryProfile {
  return raw === 'economy' || raw === 'epic' ? raw : 'balanced';
}

export function normalizeTruncationSettings(raw: unknown): MemoGraphSettings['truncation'] {
  const value = raw && typeof raw === 'object' ? raw as Partial<MemoGraphSettings['truncation']> : {};
  const defaults = MEMORY_PROFILE_SPECS.balanced.truncation;
  const { keepRecentFloors, maxSentTokens, mode } = value;
  return {
    mode: mode === 'disabled' || mode === 'interceptor' ? mode : 'regex',
    keepRecentFloors: typeof keepRecentFloors === 'number' && Number.isFinite(keepRecentFloors) && keepRecentFloors >= 0
      ? Math.floor(keepRecentFloors) : defaults.keepRecentFloors,
    maxSentTokens: typeof maxSentTokens === 'number' && Number.isFinite(maxSentTokens) && maxSentTokens >= 0
      ? Math.floor(maxSentTokens) : defaults.maxSentTokens,
    alwaysKeepFloor0: typeof value.alwaysKeepFloor0 === 'boolean' ? value.alwaysKeepFloor0 : defaults.alwaysKeepFloor0,
    archiveFloor0AfterInit: typeof value.archiveFloor0AfterInit === 'boolean' ? value.archiveFloor0AfterInit : defaults.archiveFloor0AfterInit,
    includeFloor0InGraph: value.includeFloor0InGraph !== false,
    managedRegexId: MANAGED_TRUNCATION_REGEX_ID,
  };
}

export function isAutoTriggerMode(mode: TriggerMode): boolean {
  return mode === 'auto_previous';
}

export function normalizeTriggerSettings(raw: unknown): MemoGraphSettings['trigger'] {
  const { mode, extractUserFloors } = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return {
    mode: mode === 'auto_async' || mode === 'auto_previous' ? 'auto_previous' : 'manual_qr',
    extractUserFloors: extractUserFloors === true,
  };
}

export type ManuscriptTheme = 'warm_parchment' | 'night_study';

export type EpistemicGuardMode = 'off' | 'advisory_affirmative' | 'scene_partitioned' | 'strict_speaker';
export type MemoryRecallMode = 'local_only' | 'hybrid_recall' | 'semantic_curated' | 'custom';
export interface SentinelSettings {
  disabledChatIds: string[];
  tier1aEnabled: boolean;
  tier1bEnabled: boolean;
  tier2Enabled: boolean;
  tier2PresetId: string | null;
  auditAssistantPresetId: string | null;
  rerollEnabled: boolean;
}

export function createDefaultSentinelSettings(): SentinelSettings {
  return { disabledChatIds: [], tier1aEnabled: true, tier1bEnabled: true, tier2Enabled: false, tier2PresetId: null,
    auditAssistantPresetId: null, rerollEnabled: true };
}

export function normalizeSentinelSettings(raw: unknown): SentinelSettings {
  const settings = createDefaultSentinelSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return settings;
  const value = raw as Record<string, unknown>;
  for (const key of ['tier1aEnabled', 'tier1bEnabled', 'tier2Enabled', 'rerollEnabled'] as const) {
    if (typeof value[key] === 'boolean') settings[key] = value[key];
  }
  if (Array.isArray(value.disabledChatIds)) {
    settings.disabledChatIds = [...new Set(value.disabledChatIds.filter((id): id is string => typeof id === 'string' && !!id.trim()))];
  }
  for (const key of ['tier2PresetId', 'auditAssistantPresetId'] as const) {
    if (typeof value[key] === 'string') settings[key] = value[key].trim() || null;
  }
  return settings;
}

export function isSentinelEnabledForChat(settings: SentinelSettings, chatId: string | null): boolean {
  return !!chatId && !settings.disabledChatIds.includes(chatId);
}

export interface CovenantStageSettings {
  enabled: boolean;
  disabledChatIds: string[];
  autoExtractCovenants: boolean;
  proactiveInitiation: boolean;
  stageBriefingEnabled: boolean;
  narrativePacingEnabled: boolean;
  epistemicGuardMode: EpistemicGuardMode;
  maskNearFloorExplicitTags: boolean;
  maskNearFloorParentheticalThoughts: boolean;
  dualPassIsolatedGeneration: boolean;
  dualPassPresetId: string | null;
  continuityAuditEnabled: boolean;
  injectTokenBudget: number;
}

export function createDefaultCovenantStageSettings(): CovenantStageSettings {
  return {
    enabled: true, disabledChatIds: [], autoExtractCovenants: true, proactiveInitiation: true,
    stageBriefingEnabled: true, narrativePacingEnabled: false, epistemicGuardMode: 'scene_partitioned',
    maskNearFloorExplicitTags: true, maskNearFloorParentheticalThoughts: false,
    dualPassIsolatedGeneration: false, dualPassPresetId: null, continuityAuditEnabled: true, injectTokenBudget: 480,
  };
}

export function normalizeCovenantStageSettings(raw: unknown): CovenantStageSettings {
  const settings = createDefaultCovenantStageSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return settings;
  const value = raw as Record<string, unknown>;
  for (const key of ['enabled', 'autoExtractCovenants', 'proactiveInitiation', 'stageBriefingEnabled', 'narrativePacingEnabled', 'continuityAuditEnabled',
    'maskNearFloorExplicitTags', 'maskNearFloorParentheticalThoughts', 'dualPassIsolatedGeneration'] as const) {
    if (typeof value[key] === 'boolean') settings[key] = value[key];
  }
  if (Array.isArray(value.disabledChatIds)) {
    settings.disabledChatIds = [...new Set(value.disabledChatIds.filter((id): id is string => typeof id === 'string' && !!id.trim()))];
  }
  const mode = value.epistemicGuardMode === 'strict' ? 'strict_speaker'
    : value.epistemicGuardMode === 'advisory' ? 'advisory_affirmative' : value.epistemicGuardMode;
  if (mode === 'off' || mode === 'advisory_affirmative' || mode === 'scene_partitioned' || mode === 'strict_speaker') {
    settings.epistemicGuardMode = mode;
  }
  if (settings.epistemicGuardMode === 'scene_partitioned' && settings.dualPassIsolatedGeneration) settings.maskNearFloorExplicitTags = true;
  if (typeof value.dualPassPresetId === 'string') settings.dualPassPresetId = value.dualPassPresetId.trim() || null;
  if (typeof value.injectTokenBudget === 'number' && Number.isFinite(value.injectTokenBudget)) {
    settings.injectTokenBudget = Math.max(0, Math.floor(value.injectTokenBudget));
  }
  return settings;
}

export function isCovenantStageEnabledForChat(settings: CovenantStageSettings, chatId: string | null): boolean {
  return settings.enabled && !!chatId && !settings.disabledChatIds.includes(chatId);
}

export function isRestrictedCovenantChat(settings: CovenantStageSettings, chatId: string | null): boolean {
  return isCovenantStageEnabledForChat(settings, chatId)
    && (settings.epistemicGuardMode === 'strict_speaker' || settings.epistemicGuardMode === 'scene_partitioned');
}

export type RollRecallMode = 'rerun' | 'reuse' | 'ask';

export interface MemoGraphSettings {
  memoryProfile: MemoryProfile;
  simulation: SimulationSettings;
  covenant: CovenantStageSettings;
  sentinel: SentinelSettings;
  quickButtons: { extract: boolean; reextract: boolean; simulate: boolean; rollRecall: boolean };
  enabled: boolean;
  theme: ManuscriptTheme;

  llmPresets: LlmApiPreset[];
  llmGuard: LlmGuardConfig;
  embeddingPresets: EmbeddingApiPreset[];
  rerankPresets: RerankApiPreset[];
  activeExtractPresetId: string | null;
  activeEmbeddingPresetId: string | null;
  activeRerankPresetId: string | null;

  compaction: {
    autoChapterEnabled: boolean;
    autoChapterInterval: number;
    spanVectorKeepRecentFloors: number;
  };

  retrieval: {
    mode?: MemoryRecallMode;
    rollRecallMode: RollRecallMode;
    decisionEnabled: boolean;
    decisionPresetId: string | null;
    decisionMaxCandidates: number;
    decisionAllowSkipRecall: boolean;
    queryRewriteEnabled: boolean;
    queryRewritePresetId: string | null;
  };

  tagRules: TagCleanRule[];
  tagCleanPresets: TagCleanPreset[];
  characterRuleOverrides: Record<string, TagCleanRule[]>;

  truncation: {
    mode: TruncationMode;
    keepRecentFloors: number; // minDepth = X（0-indexed，保留最近 X 条消息）
    maxSentTokens: number; // 原文软上限，0 表示不限
    alwaysKeepFloor0: boolean;
    archiveFloor0AfterInit: boolean;
    includeFloor0InGraph: boolean;
    managedRegexId: string;
  };

  budget: {
    totalTokens: number;
    bridgeRatio: number;
    graphRatio: number;
    quoteRatio: number;
    bridgeMaxFloors: number;
    injectPosition: 'in_chat' | 'before_prompt' | 'after_prompt';
    injectDepth: number;
    injectRole: 'system' | 'user' | 'assistant';
  };

  trigger: {
    mode: TriggerMode;
    extractUserFloors: boolean;
  };

  developer: {
    debugLogging: boolean;
    mirrorToConsole: boolean;
    maxLogEntries: number;
  };

  compatibility: {
    bypassHostFetchHooks: boolean;
    stripInvisibleChars: boolean;
    settleDelayMs: number;
    fenceWireForGuards: boolean;
  };
}

export const MANAGED_TRUNCATION_REGEX_ID = 'chronoweave-managed-truncate-regex';
export const LEGACY_MANAGED_TRUNCATION_REGEX_ID = 'memograph-managed-truncate-regex';

export const DEFAULT_TAG_RULES: TagCleanRule[] = [
  {
    id: 'builtin-drop-think',
    name: '排除 <think> 推理块',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'think',
    action: 'drop_block',
    order: 10,
  },
  {
    id: 'builtin-drop-thinking',
    name: '排除 <thinking> 推理块',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'thinking',
    action: 'drop_block',
    order: 20,
  },
  {
    id: 'builtin-drop-thought',
    name: '排除 <thought> 推理块',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'thought',
    action: 'drop_block',
    order: 30,
  },
  {
    id: 'builtin-channel-update-variable',
    name: '分流 <UpdateVariable> 变量更新块',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'UpdateVariable',
    action: 'extract_channel',
    channelName: 'mvu',
    order: 40,
  },
  {
    id: 'builtin-channel-update-variable-snake',
    name: '分流 <update_variable> 变量更新块',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'update_variable',
    action: 'extract_channel',
    channelName: 'mvu',
    order: 45,
  },
  {
    id: 'builtin-channel-status',
    name: '分流 <status> 状态面板块',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'status',
    action: 'extract_channel',
    channelName: 'status',
    order: 50,
  },
  {
    id: 'builtin-channel-lk-status',
    name: '分流 <lk_status> 状态块（卢克之光兼容）',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'lk_status',
    action: 'extract_channel',
    channelName: 'status',
    order: 52,
  },
  {
    id: 'builtin-unwrap-content',
    name: '去壳保留 <content> 正文',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'content',
    action: 'unwrap_keep',
    order: 60,
  },
  {
    id: 'builtin-unwrap-user-input',
    name: '去壳保留 <user_input> 用户输入',
    enabled: true,
    builtIn: true,
    mode: 'tag_name',
    tagName: 'user_input',
    action: 'unwrap_keep',
    order: 65,
  },
  {
    id: 'builtin-drop-status-placeholder',
    name: '移除 <StatusPlaceHolderImpl/> 占位符',
    enabled: true,
    builtIn: true,
    mode: 'custom_regex',
    pattern: '<StatusPlaceHolderImpl\\s*/?>',
    flags: 'gi',
    action: 'drop_block',
    replaceWith: '',
    order: 70,
  },
];

const presetTagRule = (tagName: string, action: TagAction, order: number): TagCleanRule => ({
  id: `builtin-${action === 'unwrap_keep' ? 'unwrap' : 'drop'}-${tagName}`,
  name: `${action === 'unwrap_keep' ? '去壳保留' : '排除'} <${tagName}>`,
  enabled: true, builtIn: true, mode: 'tag_name', tagName, action, order,
});

export const BUILTIN_TAG_CLEAN_PRESETS: TagCleanPreset[] = [
  {
    id: 'preset-standard', name: '默认标准（酒馆通用）', builtIn: true,
    stripInvisibleChars: true, rules: DEFAULT_TAG_RULES.map(rule => ({ ...rule })),
  },
  {
    id: 'preset-deep-cot', name: '深度思维链与旁白净化', builtIn: true,
    stripInvisibleChars: true,
    rules: [
      ...DEFAULT_TAG_RULES.map(rule => ({ ...rule })),
      ...['reasoning', 'cot', 'analysis', 'ooc', 'summary', 'details'].map((tag, index) => presetTagRule(tag, 'drop_block', 80 + index * 10)),
    ],
  },
  {
    id: 'preset-structured-prose', name: '结构化前端卡（纯正文提取）', builtIn: true,
    stripInvisibleChars: true,
    rules: [
      ...DEFAULT_TAG_RULES.map(rule => ({ ...rule })),
      ...['story', 'text'].map((tag, index) => presetTagRule(tag, 'unwrap_keep', 80 + index * 10)),
      ...['statusbar', 'state', 'memory', 'options', 'choices'].map((tag, index) => presetTagRule(tag, 'drop_block', 100 + index * 10)),
    ],
  },
  {
    id: 'preset-minimal', name: '极简模式（仅去思维链）', builtIn: true,
    stripInvisibleChars: true,
    rules: DEFAULT_TAG_RULES.filter(rule => ['think', 'thinking', 'thought'].includes(rule.tagName ?? '')).map(rule => ({ ...rule })),
  },
];

export function createDefaultLlmPreset(id = 'preset-default-llm'): LlmApiPreset {
  return {
    id,
    name: '默认副模型渠道',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    temperature: 0.2,
    maxTokens: 2048,
    timeoutSec: 60,
    thinkingEffort: 'auto',
    stream: true,
    excludedParams: '',
  };
}

export function createDefaultEmbeddingPreset(
  id = 'preset-default-embed',
): EmbeddingApiPreset {
  return {
    id,
    name: '默认 Embedding 渠道',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'text-embedding-3-small',
    timeoutSec: 60,
    excludedParams: '',
    dimensions: null,
  };
}

export function createDefaultRerankPreset(id = 'preset-default-rerank'): RerankApiPreset {
  return {
    id, name: '默认 Rerank 渠道', baseUrl: 'https://api.openai.com/v1',
    apiKey: '', model: 'BAAI/bge-reranker-v2-m3', timeoutSec: 30,
    excludedParams: '', topN: 20, scoreThreshold: 0.15,
  };
}

export function createDefaultSettings(): MemoGraphSettings {
  return {
    memoryProfile: 'balanced',
    simulation: createDefaultSimulationSettings(),
    covenant: createDefaultCovenantStageSettings(),
    sentinel: createDefaultSentinelSettings(),
    quickButtons: { extract: true, reextract: true, simulate: true, rollRecall: true },
    enabled: true,
    theme: 'warm_parchment',
    llmPresets: [],
    llmGuard: createDefaultLlmGuardConfig(),
    embeddingPresets: [],
    rerankPresets: [],
    compaction: { ...MEMORY_PROFILE_SPECS.balanced.compaction, autoChapterInterval: 40, spanVectorKeepRecentFloors: 100 },
    retrieval: { rollRecallMode: 'rerun', queryRewriteEnabled: false, queryRewritePresetId: null, decisionEnabled: false, decisionPresetId: null, decisionMaxCandidates: 30, decisionAllowSkipRecall: false },
    activeExtractPresetId: null,
    activeEmbeddingPresetId: null,
    activeRerankPresetId: null,
    tagRules: DEFAULT_TAG_RULES.map((r) => ({ ...r })),
    tagCleanPresets: [],
    characterRuleOverrides: {},
    truncation: normalizeTruncationSettings(undefined),
    budget: {
      ...MEMORY_PROFILE_SPECS.balanced.budget,
      bridgeRatio: 0.35,
      graphRatio: 0.45,
      quoteRatio: 0.2,
      injectPosition: 'in_chat',
      injectDepth: 1,
      injectRole: 'system',
    },
    trigger: normalizeTriggerSettings(undefined),
    developer: {
      debugLogging: false,
      mirrorToConsole: true,
      maxLogEntries: 500,
    },
    compatibility: {
      bypassHostFetchHooks: true,
      stripInvisibleChars: true,
      settleDelayMs: 350,
      fenceWireForGuards: false,
    },
  };
}

export type ChronoWeaveSettings = MemoGraphSettings;

export function normalizeSimulationSettings(raw: unknown): SimulationSettings {
  const defaults = createDefaultSimulationSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const value = raw as Record<string, unknown>;
  const modules = value.modules && typeof value.modules === 'object' && !Array.isArray(value.modules)
    ? value.modules as Record<string, unknown> : {};
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : defaults.enabled,
    disabledChatIds: Array.isArray(value.disabledChatIds) ? [...new Set(value.disabledChatIds.filter((id): id is string => typeof id === 'string' && !!id.trim()))] : [],
    presetId: typeof value.presetId === 'string' && value.presetId.trim() ? value.presetId : null,
    autoEnabled: typeof value.autoEnabled === 'boolean' ? value.autoEnabled : defaults.autoEnabled,
    sensitivity: ['calm', 'balanced', 'keen'].includes(value.sensitivity as string) ? value.sensitivity as SimulationSettings['sensitivity'] : defaults.sensitivity,
    injectStyle: ['silent', 'subtle', 'proactive'].includes(value.injectStyle as string) ? value.injectStyle as SimulationSettings['injectStyle'] : defaults.injectStyle,
    injectTokenBudget: typeof value.injectTokenBudget === 'number' && Number.isFinite(value.injectTokenBudget) ? Math.max(0, Math.floor(value.injectTokenBudget)) : defaults.injectTokenBudget,
    modules: Object.fromEntries(Object.entries(defaults.modules).map(([key, fallback]) => [key, typeof modules[key] === 'boolean' ? modules[key] : fallback])) as unknown as SimulationSettings['modules'],
  };
}
export function normalizeQuickButtons(raw: unknown): MemoGraphSettings['quickButtons'] {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return { extract: typeof value.extract === 'boolean' ? value.extract : true,
    reextract: typeof value.reextract === 'boolean' ? value.reextract : true,
    simulate: typeof value.simulate === 'boolean' ? value.simulate : true,
    rollRecall: typeof value.rollRecall === 'boolean' ? value.rollRecall : true };
}

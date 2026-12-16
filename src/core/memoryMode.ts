import type { MemoGraphSettings, MemoryRecallMode } from '../types/settings';
export type { MemoryRecallMode } from '../types/settings';

export type SelectableMemoryRecallMode = Exclude<MemoryRecallMode, 'custom'>;

export interface MemoryModeDescriptor {
  id: SelectableMemoryRecallMode;
  label: string;
  tag: string;
  summary: string;
  latencyHint: string;
}

export interface ApplyMemoryModeResult {
  settings: MemoGraphSettings;
  notice?: string;
  focusTab?: 'embedding' | 'rerank' | 'rewrite' | 'decision' | 'llm';
}

export const MEMORY_MODE_DESCRIPTORS: readonly MemoryModeDescriptor[] = [
  {
    id: 'local_only', label: '纯本地', tag: '零网络请求',
    summary: '仅使用本地授权索引、已有缓存向量与按需关系图谱扩散，严格不发起任何远程模型或向量请求。',
    latencyHint: '0 次远程请求',
  },
  {
    id: 'hybrid_recall', label: '混合召回', tag: '推荐',
    summary: '在本地授权索引基础上启用实时查询 Embedding 语义召回，兼顾速度与跨表述召回率。',
    latencyHint: '1 次 Embedding 请求',
  },
  {
    id: 'semantic_curated', label: '语义精选', tag: '深度精排',
    summary: '在混合召回基础上额外执行最多 1 次 Decision 裁判或 Rerank 精排，适合超长对话精准筛噪。',
    latencyHint: 'Embedding + 1 次裁判/重排',
  },
];

export function getMemoryModeLabel(mode: MemoryRecallMode): string {
  return MEMORY_MODE_DESCRIPTORS.find(descriptor => descriptor.id === mode)?.label ?? '自定义组合';
}

const hasRerank = (settings: MemoGraphSettings) => settings.rerankPresets.some(p => p.id === settings.activeRerankPresetId);

export function detectMemoryMode(settings: MemoGraphSettings): MemoryRecallMode {
  const { mode, queryRewriteEnabled, decisionEnabled } = settings.retrieval;
  if (mode && (mode === 'custom' || MEMORY_MODE_DESCRIPTORS.some(d => d.id === mode))) return mode;
  const rerank = hasRerank(settings);
  if (queryRewriteEnabled || (decisionEnabled && rerank)) return 'custom';
  return decisionEnabled || rerank ? 'semantic_curated' : 'hybrid_recall';
}

export function resolveRetrievalNetworkPolicy(settings: MemoGraphSettings) {
  const mode = detectMemoryMode(settings);
  const advanced = mode === 'semantic_curated' || mode === 'custom';
  const allowDecision = advanced && settings.retrieval.decisionEnabled;
  return {
    allowQueryEmbedding: mode !== 'local_only',
    allowQueryRewrite: mode === 'custom' && settings.retrieval.queryRewriteEnabled,
    allowRerank: advanced && hasRerank(settings) && (!allowDecision || mode === 'custom'),
    allowDecision,
  };
}

export function applyMemoryMode(prev: MemoGraphSettings, mode: SelectableMemoryRecallMode): ApplyMemoryModeResult {
  const curated = mode === 'semantic_curated';
  const rerank = curated && hasRerank(prev);
  const settings = {
    ...prev,
    retrieval: { ...prev.retrieval, mode, queryRewriteEnabled: false, decisionEnabled: curated && !rerank },
    activeRerankPresetId: rerank ? prev.activeRerankPresetId : null,
  };
  if (mode === 'local_only') return { settings };
  if (!settings.embeddingPresets.some(p => p.id === settings.activeEmbeddingPresetId)) {
    return { settings, notice: '已切换至「' + getMemoryModeLabel(mode) + '」，请先配置并激活 Embedding 预设。', focusTab: 'embedding' };
  }
  const decision = settings.retrieval.decisionPresetId;
  if (curated && !rerank && !settings.llmPresets.some(p => p.id === (decision ?? settings.activeExtractPresetId))) {
    return decision
      ? { settings, notice: '已切换至「语义精选」，当前指定的 Decision 预设已失效，请在「Decision 决策裁判」重新选择。', focusTab: 'decision' }
      : { settings, notice: '已切换至「语义精选」，请先指定记忆抽取模型或激活 Rerank 预设。', focusTab: 'llm' };
  }
  return { settings };
}

import type { MemoGraphSettings } from '../types/settings';

export type MemoryRecallMode = 'fast_local' | 'decision_balanced' | 'deep_precision' | 'classic_rerank' | 'custom';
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
    id: 'fast_local', label: '极速本地', tag: '零额外等待',
    summary: '使用本地多通道倒排检索（BM25F / 实体 / 线索 / 伏笔）+ 有向图谱多跳扩散与预算精选（以及已激活的向量），关闭所有远期模型增强。',
    latencyHint: '0 次远期 LLM 请求',
  },
  {
    id: 'decision_balanced', label: '智能裁判', tag: '推荐',
    summary: '本地粗召回后由快速副模型一次性挑选最贴合剧情的远期记忆 ID 与触发伏笔，关闭重写与独立重排。',
    latencyHint: '1 次快模型请求',
  },
  {
    id: 'deep_precision', label: '深度全景', tag: '千楼深度',
    summary: '召回前先由 Query 重写扩写检索词与锚点，召回后再由 Decision 裁判终审精筛，兼顾找全与挑准。',
    latencyHint: '2 次副模型请求',
  },
  {
    id: 'classic_rerank', label: '经典重排', tag: '专用 Rerank',
    summary: '使用独立 /rerank 服务对远期候选精排滤噪，关闭 Decision 裁判与 Query 重写。',
    latencyHint: '1 次 /rerank 请求',
  },
];

export function getMemoryModeLabel(mode: MemoryRecallMode): string {
  return MEMORY_MODE_DESCRIPTORS.find(descriptor => descriptor.id === mode)?.label ?? '自定义组合';
}

export function detectMemoryMode(settings: MemoGraphSettings): MemoryRecallMode {
  const hasActiveRerank = Boolean(settings.activeRerankPresetId && settings.rerankPresets.some(p => p.id === settings.activeRerankPresetId));
  const rewrite = settings.retrieval.queryRewriteEnabled === true;
  const decision = settings.retrieval.decisionEnabled === true;
  if (!rewrite && !decision && !hasActiveRerank) return 'fast_local';
  if (!rewrite && decision && !hasActiveRerank) return 'decision_balanced';
  if (rewrite && decision && !hasActiveRerank) return 'deep_precision';
  if (!rewrite && !decision && hasActiveRerank) return 'classic_rerank';
  return 'custom';
}

export function applyMemoryMode(prev: MemoGraphSettings, mode: SelectableMemoryRecallMode): ApplyMemoryModeResult {
  const decisionPresetId = prev.retrieval.decisionPresetId ?? prev.activeExtractPresetId;
  const rewritePresetId = prev.retrieval.queryRewritePresetId ?? prev.activeExtractPresetId;
  const hasDecisionLlm = Boolean(decisionPresetId && prev.llmPresets.some(p => p.id === decisionPresetId));
  const hasRewriteLlm = Boolean(rewritePresetId && prev.llmPresets.some(p => p.id === rewritePresetId));
  const hasDanglingDecisionId = Boolean(prev.retrieval.decisionPresetId && !hasDecisionLlm);
  const hasDanglingRewriteId = Boolean(prev.retrieval.queryRewritePresetId && !hasRewriteLlm);
  const settings: MemoGraphSettings = {
    ...prev,
    retrieval: {
      ...prev.retrieval,
      queryRewriteEnabled: mode === 'deep_precision',
      decisionEnabled: mode === 'decision_balanced' || mode === 'deep_precision',
    },
    activeRerankPresetId: null,
  };

  switch (mode) {
    case 'decision_balanced':
      if (!hasDecisionLlm) {
        if (hasDanglingDecisionId) return {
          settings,
          notice: '已切换至「智能裁判」模式，当前指定的 Decision 预设已失效，请在「Decision 决策裁判」重新选择预设或恢复跟随默认。',
          focusTab: 'decision',
        };
        return {
          settings,
          notice: '已切换至「智能裁判」模式，请先在「副 API 预设库」配置或激活一个副模型预设后生效。',
          focusTab: 'llm',
        };
      }
      break;
    case 'deep_precision':
      if (!hasDecisionLlm || !hasRewriteLlm) {
        if (hasDanglingDecisionId) return {
          settings,
          notice: '已切换至「深度全景」模式，当前指定的 Decision 预设已失效，请在「Decision 决策裁判」重新选择预设或恢复跟随默认。',
          focusTab: 'decision',
        };
        if (hasDanglingRewriteId) return {
          settings,
          notice: '已切换至「深度全景」模式，当前指定的 Query 重写预设已失效，请在「Query 重写」重新选择预设或恢复跟随默认。',
          focusTab: 'rewrite',
        };
        return {
          settings,
          notice: '已切换至「深度全景」模式，请先在「副 API 预设库」配置并激活可用副模型预设后生效。',
          focusTab: 'llm',
        };
      }
      break;
    case 'classic_rerank':
      settings.activeRerankPresetId = prev.activeRerankPresetId && prev.rerankPresets.some(p => p.id === prev.activeRerankPresetId)
        ? prev.activeRerankPresetId
        : prev.rerankPresets[0]?.id ?? null;
      if (!settings.activeRerankPresetId) return {
        settings,
        notice: '当前尚未配置 Rerank 渠道，请先新增并激活一个 Rerank 预设以启用「经典重排」模式。',
        focusTab: 'rerank',
      };
      break;
  }
  return { settings };
}

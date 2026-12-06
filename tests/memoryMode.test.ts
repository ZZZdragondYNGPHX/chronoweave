import { describe, expect, it } from 'vitest';
import {
  applyMemoryMode, detectMemoryMode, getMemoryModeLabel, MEMORY_MODE_DESCRIPTORS,
  type MemoryRecallMode,
} from '../src/core/memoryMode';
import {
  createDefaultSettings, createDefaultLlmPreset,
  createDefaultEmbeddingPreset, createDefaultRerankPreset,
} from '../src/types/settings';

describe('memory mode descriptors', () => {
  it('keeps selectable modes in order and provides their labels', () => {
    expect(MEMORY_MODE_DESCRIPTORS.map(d => d.id)).toEqual([
      'fast_local', 'decision_balanced', 'deep_precision', 'classic_rerank',
    ]);
    expect(MEMORY_MODE_DESCRIPTORS.map(d => getMemoryModeLabel(d.id))).toEqual([
      '极速本地', '智能裁判', '深度全景', '经典重排',
    ]);
    expect(getMemoryModeLabel('custom')).toBe('自定义组合');
  });
});

describe('detectMemoryMode', () => {
  it.each<[boolean, boolean, boolean, MemoryRecallMode]>([
    [false, false, false, 'fast_local'],
    [false, true, false, 'decision_balanced'],
    [true, true, false, 'deep_precision'],
    [false, false, true, 'classic_rerank'],
    [true, false, false, 'custom'],
    [false, true, true, 'custom'],
    [true, false, true, 'custom'],
    [true, true, true, 'custom'],
  ])('maps rewrite=%s decision=%s rerank=%s to %s', (rewrite, decision, rerank, expected) => {
    const settings = createDefaultSettings();
    settings.retrieval.queryRewriteEnabled = rewrite;
    settings.retrieval.decisionEnabled = decision;
    settings.rerankPresets = [createDefaultRerankPreset('rerank')];
    settings.activeRerankPresetId = rerank ? 'rerank' : null;
    expect(detectMemoryMode(settings)).toBe(expected);
  });

  it('treats a dangling rerank ID as inactive', () => {
    const settings = createDefaultSettings();
    settings.rerankPresets = [createDefaultRerankPreset('existing')];
    settings.activeRerankPresetId = 'missing';
    expect(detectMemoryMode(settings)).toBe('fast_local');
    settings.retrieval.decisionEnabled = true;
    expect(detectMemoryMode(settings)).toBe('decision_balanced');
  });
});

describe('applyMemoryMode', () => {
  it.each(MEMORY_MODE_DESCRIPTORS)('switches to $id without mutating settings or discarding presets', ({ id }) => {
    const prev = createDefaultSettings();
    prev.llmPresets = [createDefaultLlmPreset('llm')];
    prev.activeExtractPresetId = 'llm';
    prev.embeddingPresets = [createDefaultEmbeddingPreset('embed')];
    prev.activeEmbeddingPresetId = 'embed';
    prev.rerankPresets = [createDefaultRerankPreset('first'), createDefaultRerankPreset('second')];
    prev.activeRerankPresetId = 'second';
    prev.retrieval.queryRewriteEnabled = true;
    prev.retrieval.decisionEnabled = true;
    const before = structuredClone(prev);

    const result = applyMemoryMode(prev, id);

    expect(prev).toEqual(before);
    expect(result.settings).not.toBe(prev);
    expect(result.settings.retrieval).not.toBe(prev.retrieval);
    expect(result.settings).toEqual({
      ...prev,
      retrieval: {
        ...prev.retrieval,
        queryRewriteEnabled: id === 'deep_precision',
        decisionEnabled: id === 'deep_precision' || id === 'decision_balanced',
      },
      activeRerankPresetId: id === 'classic_rerank' ? 'second' : null,
    });
    expect(result.settings.llmPresets).toBe(prev.llmPresets);
    expect(result.settings.embeddingPresets).toBe(prev.embeddingPresets);
    expect(result.settings.rerankPresets).toBe(prev.rerankPresets);
    expect(detectMemoryMode(result.settings)).toBe(id);
    expect(result.notice).toBeUndefined();
    expect(result.focusTab).toBeUndefined();
  });

  it.each([null, 'missing'])('activates the first rerank preset when active ID is %s', activeId => {
    const prev = createDefaultSettings();
    prev.rerankPresets = [createDefaultRerankPreset('first'), createDefaultRerankPreset('second')];
    prev.activeRerankPresetId = activeId;
    const result = applyMemoryMode(prev, 'classic_rerank');
    expect(result.settings.activeRerankPresetId).toBe('first');
    expect(detectMemoryMode(result.settings)).toBe('classic_rerank');
    expect(result.notice).toBeUndefined();
  });

  it('reports fast_local and guides rerank setup when no rerank preset exists', () => {
    const prev = createDefaultSettings();
    prev.activeRerankPresetId = 'missing';
    const result = applyMemoryMode(prev, 'classic_rerank');
    expect(result.settings.activeRerankPresetId).toBeNull();
    expect(detectMemoryMode(result.settings)).toBe('fast_local');
    expect(result.focusTab).toBe('rerank');
    expect(result.notice).toBe('当前尚未配置 Rerank 渠道，请先新增并激活一个 Rerank 预设以启用「经典重排」模式。');
  });

  it.each(['decision_balanced', 'deep_precision'] as const)('guides LLM setup for %s when no model exists', mode => {
    const result = applyMemoryMode(createDefaultSettings(), mode);
    expect(detectMemoryMode(result.settings)).toBe(mode);
    expect(result.focusTab).toBe('llm');
    expect(result.notice).toBe(mode === 'decision_balanced'
      ? '已切换至「智能裁判」模式，请先在「副 API 预设库」配置或激活一个副模型预设后生效。'
      : '已切换至「深度全景」模式，请先在「副 API 预设库」配置并激活可用副模型预设后生效。');
  });

  it.each([
    [null, null, 'llm', undefined, undefined],
    ['llm', 'llm', null, undefined, undefined],
    ['missing', 'llm', 'llm', 'decision', 'decision'],
    ['llm', 'missing', 'llm', undefined, 'rewrite'],
    [null, null, 'missing', 'llm', 'llm'],
    [null, null, null, 'llm', 'llm'],
    ['', 'llm', 'llm', 'llm', 'llm'],
    ['llm', '', 'llm', undefined, 'llm'],
  ] as const)('resolves explicit and fallback LLM IDs (%s, %s, %s)', (decisionId, rewriteId, extractId, decisionFocus, deepFocus) => {
    const prev = createDefaultSettings();
    prev.llmPresets = [createDefaultLlmPreset('llm')];
    prev.activeExtractPresetId = extractId;
    prev.retrieval.decisionPresetId = decisionId;
    prev.retrieval.queryRewritePresetId = rewriteId;
    for (const [mode, expectedFocus] of [['decision_balanced', decisionFocus], ['deep_precision', deepFocus]] as const) {
      const result = applyMemoryMode(prev, mode);
      expect(Boolean(result.notice)).toBe(Boolean(expectedFocus));
      expect(result.focusTab).toBe(expectedFocus);
      expect(detectMemoryMode(result.settings)).toBe(mode);
    }
  });
});

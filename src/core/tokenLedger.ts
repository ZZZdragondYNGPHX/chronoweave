import type { ChatMessage } from '../st/hostBridge';
import { computeTruncationPlan, estimateProseTokens } from '../st/truncator';
import type { TruncationPlan } from '../types/recall';
import type { MemoGraphSettings } from '../types/settings';
import { hashJson } from './hash';

export function truncationPlanSignature(plan: TruncationPlan): string {
  return hashJson([plan.totalFloors, plan.sentFloorIds, plan.truncatedFloorIds, plan.hiddenFloorIds]);
}

export interface TokenSavingsSummary {
  fullChatTokens: number;
  sentProseTokens: number;
  injectTokens: number;
  effectiveTotalTokens: number;
  legacyBaselineTokens: number;
  savedVsFullTokens: number;
  savedVsLegacyTokens: number;
  savedRatio: number;
  truncatedFloorCount: number;
}

export function computeTokenSavingsSummary(input: {
  chat: ReadonlyArray<Partial<ChatMessage>>;
  plan: TruncationPlan;
  settings: MemoGraphSettings;
  memoryInjectTokens?: number;
  stageTokens?: number;
  simulationTokens?: number;
  toolsSupported?: boolean;
  regexActive?: boolean;
}): TokenSavingsSummary {
  const { chat, plan, settings, toolsSupported, regexActive } = input;
  const participating = new Set([...plan.sentFloorIds, ...plan.truncatedFloorIds]
    .filter(id => id >= 0 && id < plan.totalFloors));
  for (const id of plan.hiddenFloorIds) participating.delete(id);
  // 保留原楼号，排除楼也不能占用旧窗的八个可见楼名额。
  const history = chat.slice(0, plan.totalFloors).map((message, id) =>
    participating.has(id) ? message : { is_system: true });
  const prose = history.map(message => estimateProseTokens(message.mes ?? ''));
  const sum = (ids: number[]) => ids.reduce((total, id) => total + (prose[id] ?? 0), 0);
  const legacy = computeTruncationPlan(history, {
    ...settings, truncation: { ...settings.truncation, keepRecentFloors: 8, alwaysKeepFloor0: true,
      archiveFloor0AfterInit: false, maxSentTokens: 0 },
  }, { toolsSupported, regexActive });
  const fullChatTokens = prose.reduce((total, tokens) => total + tokens, 0);
  const sentProseTokens = sum(plan.sentFloorIds);
  const legacyBaselineTokens = sum(legacy.sentFloorIds);
  const injectTokens = (input.memoryInjectTokens ?? 0) + (input.stageTokens ?? 0) + (input.simulationTokens ?? 0);
  const effectiveTotalTokens = sentProseTokens + injectTokens;
  const savedVsFullTokens = Math.max(0, fullChatTokens - effectiveTotalTokens);
  return {
    fullChatTokens, sentProseTokens, injectTokens, effectiveTotalTokens, legacyBaselineTokens, savedVsFullTokens,
    savedVsLegacyTokens: Math.max(0, legacyBaselineTokens - effectiveTotalTokens),
    savedRatio: fullChatTokens > 0 ? savedVsFullTokens / fullChatTokens : 0,
    truncatedFloorCount: plan.truncatedFloorIds.filter(id => participating.has(id)).length,
  };
}

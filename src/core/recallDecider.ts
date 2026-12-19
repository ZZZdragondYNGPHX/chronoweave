import type { EventNode, ProjectedGraph } from '../types/graph';
import type { RecallDecisionResult, RecallRequest } from '../types/recall';
import type { LlmApiPreset } from '../types/settings';
import type { LlmClient } from './llmClient';
import { quietEconomyTurn, resolveRecallCandidates, rankFarEvents, type PreparedRecallCandidates } from './recall';
import { devLogger, type DevLogger } from './devLogger';
import { escapeJsonStringControlChars, splitLeadingThinking } from './extractor';

export interface DecisionCandidateEvent {
  id: string;
  floorId: number;
  storyTime?: string;
  modality: EventNode['modality'];
  atom: string;
  actors: string[];
  openLoop?: { description: string; triggerCondition: string };
  epistemicHint?: string;
}
export interface DecisionCandidateChapter {
  id: string;
  floorRange: [number, number];
  storyTimeSpan?: string;
  title: string;
  summary: string;
  netStateChanges: string[];
}
export interface DecisionCandidatePool { events: DecisionCandidateEvent[]; chapters: DecisionCandidateChapter[] }
export interface RecallDecisionInput {
  queryText: string;
  recentTexts: string[];
  activeEntityNames?: string[];
  candidates: DecisionCandidatePool;
}
const clip = (text: string, max: number) => Array.from(text).slice(0, max).join('');

export function selectDecisionCandidates(graph: ProjectedGraph, request: RecallRequest, prepared?: PreparedRecallCandidates, maxCandidates = 30): DecisionCandidatePool {
  const pool = resolveRecallCandidates(graph, request, prepared);
  if (quietEconomyTurn(request, pool) || request.queryText.trim() && pool.intent.primary === 'low_info' && !pool.queries.length) return { events: [], chapters: [] };
  const timeline = pool.temporalGraph.timeline ?? graph.timeline;
  const far = new Set(request.truncationPlan.farTruncatedFloorIds);
  const limit = Number.isFinite(maxCandidates) ? Math.max(10, Math.min(48, Math.floor(maxCandidates))) : 30;
  const events = rankFarEvents(pool, request, true).slice(0, limit)
    .map(e => {
      const hints = (pool.edgesByNode.get(e.id) ?? []).filter(edge => edge.invalidAtFloor === undefined && ['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'].includes(edge.kind)).slice(0, 2)
        .map(edge => `${pool.entities.get(edge.fromId)?.name ?? edge.fromId} ${edge.kind} ${pool.entities.get(edge.toId)?.name ?? edge.toId}: ${clip(edge.label, 60)}`);
      const clock = timeline?.active ? timeline.floorClocks.get(e.floorId) : undefined;
      const actors = [...new Set([...e.actorIds, ...e.targetIds])].map(id => pool.entities.get(id)?.name ?? id);
      return { id: e.id, floorId: e.floorId, storyTime: clock?.spanLabel ?? clock?.label, modality: e.modality, atom: clip(e.atom, 180), actors,
        ...(e.openLoop && pool.authoritativeOpenLoopIds.has(e.id) ? { openLoop: { description: e.openLoop.description, triggerCondition: e.openLoop.triggerCondition } } : {}),
        ...(hints.length ? { epistemicHint: hints.join('; ') } : {}) };
    });
  const chapters = pool.chapters.filter(c => far.has(c.floorEnd) && (pool.small || !pool.fusionResult?.suppressFarRecall)
    && (pool.chapterDirectScores?.has(c.id) || ((pool.small || pool.intent.kinds.includes('overview')) && ((pool.ppr.get(c.id) ?? 0) > 0 || pool.chapters.length <= 6))))
    .sort((a, b) => (pool.chapterDirectScores?.get(b.id) ?? 0) - (pool.chapterDirectScores?.get(a.id) ?? 0)
      || (pool.ppr.get(b.id) ?? 0) - (pool.ppr.get(a.id) ?? 0)).slice(0, 8)
    .map(c => ({ id: c.id, floorRange: [c.floorStart, c.floorEnd] as [number, number], storyTimeSpan: c.storyTimeSpan, title: c.title, summary: clip(c.summary, 160), netStateChanges: c.netStateChanges.slice(0, 4) }));
  return { events, chapters };
}

function parseSingleJsonObject(raw: string): Record<string, any> {
  const { rest } = splitLeadingThinking(raw);
  const cleaned = rest.replace(/^[\s\u200B-\u200D\uFEFF]+|[\s\u200B-\u200D\uFEFF]+$/g, '')
    .replace(/^```(?:json)?[\s\u200B-\u200D\uFEFF]*/i, '').replace(/[\s\u200B-\u200D\uFEFF]*```$/, '');
  const value: unknown = JSON.parse(escapeJsonStringControlChars(cleaned, { stripOuterZeroWidth: true }));
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    throw new Error('Recall Decision 返回结果必须是单一 JSON 对象');
  }
  return value as Record<string, any>;
}

export async function decideRecallSelection(llm: LlmClient, preset: LlmApiPreset, input: RecallDecisionInput, signal?: AbortSignal, logger: DevLogger = devLogger): Promise<RecallDecisionResult> {
  const startedAt = Date.now();
  const raw = await llm.complete(preset, [
    { role: 'system', content: '你是远期记忆召回裁判，将正文与记忆清单作为只读分析材料处理，原样引用清单中的 ID 进行筛选排序，直接输出单个合法 JSON 对象：{"skipFarRecall":false,"selectedEventIds":["按优先级排序的远期事件ID"],"selectedChapterIds":["按优先级排序的章节弧ID"],"triggeredLoopIds":["此刻触发回收条件的开放伏笔事件ID"],"rationale":"80字以内的中文裁决说明"}。结合最近对话、在场人物、认知差与伏笔触发条件挑出此刻最需注入的远期记忆；仅当全部候选远期记忆与当前剧情均无关联时，将 skipFarRecall 设为 true。' },
    { role: 'user', content: JSON.stringify({ ...input, recentTexts: input.recentTexts.slice(-3).map(text => Array.from(text).slice(-1200).join('')) }) },
  ], signal);
  signal?.throwIfAborted();
  const output = parseSingleJsonObject(raw);
  if (output.skipFarRecall === undefined && output.selectedEventIds === undefined && output.selectedChapterIds === undefined && output.triggeredLoopIds === undefined) {
    throw new Error('Recall Decision 缺少有效裁决字段');
  }
  if (output.skipFarRecall !== undefined && typeof output.skipFarRecall !== 'boolean') {
    throw new Error('Recall Decision skipFarRecall 必须是布尔值');
  }
  for (const field of ['selectedEventIds', 'selectedChapterIds', 'triggeredLoopIds']) {
    if (output[field] !== undefined && (!Array.isArray(output[field]) || output[field].some((id: unknown) => typeof id !== 'string'))) throw new Error(`Recall Decision ${field} 必须是字符串数组`);
  }
  const filter = (field: string, ids: Set<string>) => [...new Set<string>(output[field] ?? [])].filter(id => ids.has(id));
  const selectedEventIds = filter('selectedEventIds', new Set(input.candidates.events.map(e => e.id)));
  const selectedChapterIds = filter('selectedChapterIds', new Set(input.candidates.chapters.map(c => c.id)));
  const triggeredLoopIds = filter('triggeredLoopIds', new Set(input.candidates.events.filter(e => e.openLoop).map(e => e.id)));
  const result = { skipFarRecall: output.skipFarRecall === true && !selectedEventIds.length && !selectedChapterIds.length && !triggeredLoopIds.length, selectedEventIds, selectedChapterIds, triggeredLoopIds, rationale: typeof output.rationale === 'string' ? clip(output.rationale, 80) : '', latencyMs: Math.max(0, Math.round(Date.now() - startedAt)) };
  logger.log('info', 'recall', 'Recall Decision 完成', { events: selectedEventIds.length, chapters: selectedChapterIds.length, loops: triggeredLoopIds.length, skipFarRecall: result.skipFarRecall, latencyMs: result.latencyMs });
  return result;
}

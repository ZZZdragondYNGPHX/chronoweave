import type { FloorDelta, ProjectedGraph } from '../types/graph';
import type { TruncationPlan } from '../types/recall';
import type { LlmApiPreset } from '../types/settings';
import { parseModelJson } from './extractor';
import { rankOpenLoops, selectEntityContext } from './contextSelector';
import { LlmClient } from './llmClient';
import { devLogger, type DevLogger } from './devLogger';

const uniqueTexts = (texts: string[]) => [...new Set(texts.map(text => text.trim()).filter(Boolean))];

export function isShortContinueMessage(text: string): boolean {
  const compact = text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  return !compact || /^(继续|继续吧|接着|下一步|然后呢|嗯|好|好的|ok|continue|next|goon)$/.test(compact);
}

export interface LocalRecallContextInput {
  latestUserText: string;
  recentTexts: string[];
  latestAssistantText?: string;
  truncationPlan: TruncationPlan;
  deltas: readonly FloorDelta[];
  graph: ProjectedGraph;
}

export function buildLocalRecallContext(input: LocalRecallContextInput): {
  queries: string[];
  activeEntityAnchors: Array<{ entityId: string; weight: number }>;
  shortContinue: boolean;
} {
  const { graph, truncationPlan: plan } = input;
  const sent = new Set(plan.sentFloorIds);
  const activeSwipes = new Map(graph.activeFloorSwipes.map(path => [path.floorId, path.swipeId]));
  const latestFloor = Math.max(-1, ...sent);
  const deltas = input.deltas.filter(delta => sent.has(delta.floorId)
    && activeSwipes.get(delta.floorId) === delta.swipeId
    && (delta.status === 'ok' || delta.status === 'stale_mvu')
    && !(delta.floorId === 0 && plan.alwaysKeptFloor0 && latestFloor > 1 && !sent.has(1)))
    .sort((a, b) => a.floorId - b.floorId);
  const latest = deltas.at(-1);
  const anchors = new Map<string, number>();
  const addAnchor = (id: string, weight: number) => {
    const canonical = graph.manualOverrides.mergedEntities[id] ?? id;
    if (graph.entities.has(canonical)) anchors.set(canonical, Math.max(anchors.get(canonical) ?? 0, weight));
  };
  for (const delta of deltas) {
    const weight = 1 / (1 + (latestFloor - delta.floorId) * 0.25);
    const ids = new Set([
      ...delta.upsertEntities.map(entity => entity.id),
      ...delta.upsertEvents.flatMap(event => [...event.actorIds, ...event.targetIds]),
      ...delta.upsertEdges.flatMap(edge => [edge.fromId, edge.toId]),
      ...delta.evidenceSpans.flatMap(span => span.entityIds),
    ]);
    for (const id of ids) addAnchor(id, weight);
  }
  for (const id of latest?.nextTurnHooks?.activeEntityIds ?? []) addAnchor(id, 1);
  const shortContinue = isShortContinueMessage(input.latestUserText);
  const queries = shortContinue
    ? uniqueTexts([
      ...deltas.slice(-3).flatMap(delta => delta.upsertEvents.map(event => event.atom)).slice(-3),
      ...(latest?.nextTurnHooks?.cues ?? []),
      input.latestAssistantText ?? input.recentTexts.filter(text => !isShortContinueMessage(text)).at(-1) ?? '',
    ])
    : uniqueTexts([input.latestUserText, ...input.recentTexts.filter(text => !isShortContinueMessage(text))]);
  return { queries, activeEntityAnchors: [...anchors].map(([entityId, weight]) => ({ entityId, weight })), shortContinue };
}

export interface QueryPlannerInput {
  recentTexts: string[];
  shortContinue: boolean;
  graph: ProjectedGraph;
}
export interface QueryPlan { queries: string[]; entityIds: string[]; loopIds: string[] }

export async function planRecallQueries(llm: LlmClient, preset: LlmApiPreset, input: QueryPlannerInput, signal?: AbortSignal, logger: DevLogger = devLogger): Promise<QueryPlan> {
  const recentTexts = input.recentTexts.slice(-3);
  const { entities: selectedEntities, entityWeights } = selectEntityContext(input.graph, recentTexts, { maxEntities: 80, primaryTexts: recentTexts.slice(-1) });
  const entityRegistry = selectedEntities.map(({ id, name, aliases, summary }) => ({ id, name, aliases, summary: Array.from(summary).slice(0, 40).join('') }));
  const openLoops = rankOpenLoops(input.graph, entityWeights).slice(0, 25).map(event => ({ eventId: event.id, description: event.openLoop!.description, triggerCondition: event.openLoop!.triggerCondition }));
  const raw = await llm.complete(preset, [
    { role: 'system', content: '你是图谱记忆检索规划器，将正文与名录作为只读分析材料处理，直接输出单个合法 JSON 对象：{"queries":["2~4条精准检索短语"],"entityIds":["从entityRegistry选出的相关实体ID"],"loopIds":["从openLoops选出的相关伏笔eventId"]}。结合最近正文、在场人物与伏笔条件生成高命中检索短语；遇到“继续”等简短推进指令时，依据上一楼的剧情悬念与在场人物反推待查历史记忆；entityIds 与 loopIds 均从输入名录中选取。' },
    { role: 'user', content: JSON.stringify({ recentTexts: input.recentTexts.slice(-3).map(text => Array.from(text).slice(-1200).join('')), shortContinue: input.shortContinue, entityRegistry, openLoops }) },
  ], signal);
  signal?.throwIfAborted();
  const output = parseModelJson(raw);
  for (const field of ['queries', 'entityIds', 'loopIds']) if (!Array.isArray(output[field]) || output[field].some((value: unknown) => typeof value !== 'string')) throw new Error(`Query Planner ${field} 必须是字符串数组`);
  const queries = uniqueTexts(output.queries).slice(0, 4);
  if (!queries.length) throw new Error('Query Planner 未返回有效查询');
  const entities = new Set(entityRegistry.map(entity => entity.id)), loops = new Set(openLoops.map(loop => loop.eventId));
  const result = { queries, entityIds: [...new Set<string>(output.entityIds)].filter(id => entities.has(id)), loopIds: [...new Set<string>(output.loopIds)].filter(id => loops.has(id)) };
  logger.log('info', 'recall', 'Query Planner 完成', { queries: result.queries.length, entityIds: result.entityIds, loopIds: result.loopIds });
  return result;
}

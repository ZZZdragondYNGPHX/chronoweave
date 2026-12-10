import type { ChapterSummaryNode, EntityNode, EventNode, GraphEdge, ProjectedGraph } from '../types/graph';
import { rankEntitiesByFrequency } from './entityDedupe';

const kindLabels = { character: '角色', item: '物品', location: '地点', faction: '组织', concept: '概念' };
const gapLabels = { UNAWARE_OF: '尚不知晓', MISBELIEVES: '错误认知', CONCEALS: '隐瞒' };
const isGap = (edge: GraphEdge) => edge.invalidAtFloor === undefined && edge.kind in gapLabels;
const openLoops = (graph: ProjectedGraph) => [...graph.events.values()].filter(event => event.openLoop?.status === 'open').sort((a, b) => a.floorId - b.floorId);
const nodeName = (graph: ProjectedGraph, id: string) => graph.entities.get(id)?.name ?? graph.events.get(id)?.atom ?? id;
const edgeText = (graph: ProjectedGraph, edge: GraphEdge) => `${nodeName(graph, edge.fromId)} → ${nodeName(graph, edge.toId)}：${edge.label}${edge.detail ? `；${edge.detail}` : ''}`;
const gapText = (graph: ProjectedGraph, edge: GraphEdge) => `${gapLabels[edge.kind as keyof typeof gapLabels]}：${edgeText(graph, edge)}`;
const loopText = (event: EventNode) => `${event.openLoop!.description}；触发条件：${event.openLoop!.triggerCondition || '未注明'}；来源楼层：${event.floorId}`;

function overview(graph: ProjectedGraph, chapters: readonly ChapterSummaryNode[]): string {
  const valid = chapters.filter(chapter => chapter.status === 'ok').sort((a, b) => a.floorStart - b.floorStart);
  if (valid.length) return valid.map(chapter => `### ${chapter.title}（楼层 ${chapter.floorStart}–${chapter.floorEnd}）\n时间跨度：${chapter.storyTimeSpan || '未注明'}\n\n${chapter.summary}\n\n净状态变化：${chapter.netStateChanges.join('；') || '无'}`).join('\n\n');
  const events = [...graph.events.values()].filter(event => event.salience >= 0.7)
    .sort((a, b) => b.salience - a.salience || a.floorId - b.floorId).slice(0, 20).sort((a, b) => a.floorId - b.floorId);
  return events.length ? `暂无有效章节，重要事件如下：\n${events.map(event => { const clock = graph.timeline?.active ? graph.timeline.floorClocks.get(event.floorId) : undefined; const time = clock?.spanLabel ?? clock?.label; return `- 楼层 ${event.floorId}${time ? `（${time}）` : ''}：[${event.modality}] ${event.atom}`; }).join('\n')}` : '暂无有效章节或重要事件。';
}

function entityContent(graph: ProjectedGraph, entity: EntityNode): string {
  const states = [...graph.edges.values()].filter(edge => edge.kind === 'STATE' && edge.invalidAtFloor === undefined && (edge.fromId === entity.id || edge.toId === entity.id));
  return `种类：${kindLabels[entity.kind]}\n别名：${entity.aliases.filter(Boolean).join('、') || '无'}\n摘要：${entity.summary || '无'}\n当前有效状态：${states.length ? `\n${states.map(edge => `- ${edgeText(graph, edge)}`).join('\n')}` : '无'}`;
}

function sections(graph: ProjectedGraph, chapters: readonly ChapterSummaryNode[]) {
  const gaps = [...graph.edges.values()].filter(isGap);
  const loops = openLoops(graph);
  return {
    overview: `## 剧情章节总览\n\n${overview(graph, chapters)}`,
    gaps: `## 当前认知差与秘密\n\n${gaps.length ? gaps.map(edge => `- ${gapText(graph, edge)}`).join('\n') : '无。'}`,
    loops: `## 未回收伏笔\n\n${loops.length ? loops.map(event => `- ${loopText(event)}`).join('\n') : '无。'}`,
  };
}

export function buildSeasonHandoverMarkdown(graph: ProjectedGraph, chapters: readonly ChapterSummaryNode[], options?: { characterName?: string }): string {
  const text = sections(graph, chapters), entities = rankEntitiesByFrequency(graph).slice(0, 40);
  return [`# ChronoWeave 新季存档继承包${options?.characterName ? ` · ${options.characterName}` : ''}`, text.overview,
    `## 核心角色与实体当前状态\n\n${entities.length ? entities.map(entity => `### ${entity.name}\n\n${entityContent(graph, entity)}`).join('\n\n') : '无。'}`,
    text.gaps, text.loops].join('\n\n');
}

export function buildSeasonWorldInfoJson(graph: ProjectedGraph, chapters: readonly ChapterSummaryNode[], options?: { characterName?: string }): string {
  const text = sections(graph, chapters), entities = rankEntitiesByFrequency(graph).slice(0, 40);
  const entries: Record<string, { uid: number; key: string[]; keysecondary: string[]; comment: string; content: string; constant: boolean; selective: boolean; disable: boolean; order: number; position: number }> = {};
  entries['0'] = { uid: 0, key: [], keysecondary: [], comment: 'ChronoWeave 前季总览与未决伏笔',
    content: [options?.characterName ? `角色：${options.characterName}` : '', text.overview, text.gaps, text.loops].filter(Boolean).join('\n\n'),
    constant: true, selective: false, disable: false, order: 100, position: 0 };
  const gaps = [...graph.edges.values()].filter(isGap), loops = openLoops(graph);
  entities.forEach((entity, index) => {
    const related = (id: string) => {
      if (id === entity.id) return true;
      const event = graph.events.get(id);
      return !!event && (event.actorIds.includes(entity.id) || event.targetIds.includes(entity.id));
    };
    const relatedLoops = loops.filter(event => related(event.id) || [...graph.edges.values()].some(edge => edge.invalidAtFloor === undefined
      && ((edge.fromId === entity.id && edge.toId === event.id) || (edge.toId === entity.id && edge.fromId === event.id))));
    const relatedGaps = gaps.filter(edge => related(edge.fromId) || related(edge.toId));
    const uid = index + 1;
    entries[String(uid)] = { uid, key: [...new Set([entity.name, ...entity.aliases].map(name => name.trim()).filter(Boolean))], keysecondary: [], comment: entity.name,
      content: [`实体：${entity.name}\n${entityContent(graph, entity)}`, `未决伏笔：${relatedLoops.length ? `\n${relatedLoops.map(event => `- ${loopText(event)}`).join('\n')}` : '无'}`,
        `认知差与秘密：${relatedGaps.length ? `\n${relatedGaps.map(edge => `- ${gapText(graph, edge)}`).join('\n')}` : '无'}`].join('\n\n'),
      constant: false, selective: true, disable: false, order: 100 + uid, position: 0 };
  });
  return JSON.stringify({ entries }, null, 2);
}

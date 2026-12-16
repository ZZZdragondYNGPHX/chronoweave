import type { CovenantRecord } from '../types/covenant';
import { isPendingLoop, type ChapterSummaryNode, type EntityNode, type EventNode, type GraphEdge, type ProjectedGraph } from '../types/graph';
import type { RecallPerspective } from '../types/recall';
import { visibleCovenantSignal } from './covenantEngine';
import { rankEntitiesByFrequency } from './entityDedupe';
import { isRestrictedSpan } from './cognitive';
import { chapterAssertionsValid, containsSecretText, EPISTEMIC_GAP_KINDS, filterByPerspective, normalizeSecretText } from './epistemic';

export type SeasonExportScope = 'public' | 'actor' | 'director';
export interface SeasonExportOptions {
  scope?: SeasonExportScope;
  actorId?: string;
  characterName?: string;
  covenants?: readonly CovenantRecord[];
  perspective?: RecallPerspective;
}

const kindLabels = { character: '角色', item: '物品', location: '地点', faction: '组织', concept: '概念' };
const gapLabels = { UNAWARE_OF: '尚不知晓', MISBELIEVES: '错误认知', CONCEALS: '隐瞒' };
const isGap = (edge: GraphEdge) => edge.invalidAtFloor === undefined && edge.kind in gapLabels;
const openLoops = (graph: ProjectedGraph) => [...graph.events.values()]
  .filter(event => isPendingLoop(event.openLoop, graph.world?.commitments.get(event.id))).sort((a, b) => a.floorId - b.floorId);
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

const warning = '> 注意：本归档包含全知视角下的角色秘密与认知差，仅供作者参考；World Info 条目默认全部停用（disable: true），请勿在防全知对话中直接批量启用。';
const archivePrefix = '[作者全知归档 · 默认停用] ';

function seasonView(graph: ProjectedGraph, chapters: readonly ChapterSummaryNode[], options: SeasonExportOptions) {
  const scope = options.scope ?? (options.perspective?.mode === 'character' ? 'actor' : 'public');
  if (!['public', 'actor', 'director'].includes(scope)) throw new Error('不支持的新季导出范围');
  const cast = [...graph.entities.values()].filter(e => e.kind === 'character').map(e => e.id);
  const requested = options.actorId?.trim() ? [options.actorId.trim()] : options.perspective?.entityIds ?? [];
  const audience = scope === 'public' ? cast : [...new Set(requested)];
  if (scope === 'actor') {
    if (!audience.length || audience.some(id => !id.trim())) throw new Error('指定角色视角导出需要选择目标角色');
    if (audience.some(id => !cast.includes(id))) throw new Error('找不到指定的角色实体，无法导出角色视角资料');
  }
  const perspective: RecallPerspective = { mode: 'character', entityIds: audience };
  const source = graph;
  if (source.world) chapters = chapters.filter(c => chapterAssertionsValid(source.world!, c));
  let covenants = options.covenants?.filter(record => !record.vetoed && record.lifecycle !== 'retired' && record.lifecycle !== 'broken') ?? [];
  if (scope !== 'director') {
    const terms = new Set<string>(), hidden = new Set<string>(), limited = new Set<string>();
    const hide = (...values: (string | undefined)[]) => {
      for (const value of values) if (value?.trim()) terms.add(normalizeSecretText(value));
    };
    const safe = (...values: (string | undefined)[]) => !values.some(v => v && containsSecretText(terms, v));
    const publicScope = scope === 'public';
    for (const s of graph.world?.spans.values() ?? []) {
      const p = s.perception;
      if (isRestrictedSpan(s) || p.audience !== 'scene' || p.recipients || p.excluded?.length
        || graph.world?.suppressedSpanIds.has(s.id) || graph.world?.erasedSourceIds.has(s.sourceId)) {
        limited.add(s.id);
      }
    }
    for (const edge of graph.edges.values()) if (EPISTEMIC_GAP_KINDS.has(edge.kind) && publicScope) {
      hidden.add(edge.toId);
      hide(edge.label, edge.detail);
    }
    for (const a of graph.world?.assertions.values() ?? []) {
      if (graph.world?.erasedSourceIds.has(a.acquiredAt.sourceId) || publicScope && a.evidence.some(id => limited.has(id))) hidden.add(a.claim);
    }
    if (publicScope) {
      for (const span of graph.spans.values()) if (limited.has(span.id)) span.eventIds.forEach(id => hidden.add(id));
      for (const e of graph.events.values()) if (e.modality !== 'FACT') hidden.add(e.id);
    }
    const view = filterByPerspective(graph, perspective, { entities: [...graph.entities.values()],
      events: [...graph.events.values()], edges: [...graph.edges.values()], chapters: [...chapters] },
      publicScope ? { excludedClaims: hidden, excludedSpans: limited } : {});
    for (const id of limited) if (publicScope || !view.visibleSpanIds?.has(id)) hide(graph.world?.spans.get(id)?.text);
    for (const term of view.secretTerms) terms.add(term);
    if (publicScope) {
      for (const id of hidden) {
        const event = graph.events.get(id);
        hide(event?.atom, event?.causalNotes, event?.openLoop?.description, event?.openLoop?.triggerCondition, ...event?.verbatimQuotes ?? []);
      }
      for (const e of graph.events.values()) {
        if (e.causalNotes && !e.atom.includes(e.causalNotes)) hide(e.causalNotes);
      }
      for (const record of covenants) {
        hide(record.title, record.signal, record.meaning, record.expectedResponse, record.originQuote,
          record.pendingOffer?.signalText, ...record.history.map(h => h.signalBefore));
      }
      covenants = [];
    }
    const events = new Map(view.events!.filter(e =>
      !hidden.has(e.id) && (!publicScope || e.modality === 'FACT')
      && safe(e.atom, e.openLoop?.description, e.openLoop?.triggerCondition)).map(e => [e.id, e]));
    const identities = publicScope && !graph.world ? view.entities!.map(e => ({ ...e, name: e.id })) : view.entities!;
    const entities = new Map(identities.filter(e => !hidden.has(e.id) && safe(e.name))
      .map(e => [e.id, { ...e, aliases: e.aliases.filter(a => safe(a)), summary: safe(e.summary) ? e.summary : '' }]));
    const known = (id: string) => entities.has(id) || events.has(id);
    const edges = new Map(view.edges!.filter(edge =>
      (!publicScope || edge.kind === 'STATE' && !!graph.world) && !EPISTEMIC_GAP_KINDS.has(edge.kind) && !hidden.has(graph.world?.assertionHistory.get(edge.id)?.claim ?? '')
      && known(edge.fromId) && known(edge.toId) && safe(edge.label, edge.detail)).map(edge => [edge.id, edge]));
    // 后续秘密结案不能改变已授权的待履行状态。
    graph = { ...graph, world: undefined, timeline: publicScope ? undefined : view.timeline, entities, events, edges };
    chapters = view.chapters!.filter(c => c.status === 'ok' && (!publicScope || !!source.world && c.perspectiveScope === 'shared')
      && c.milestoneEventIds.every(id => events.has(id)) && c.keyEntityIds.every(id => entities.has(id))
      && !c.sourceAssertionIds?.some(id => hidden.has(source.world?.assertions.get(id)?.claim ?? ''))
      && safe(c.title, c.summary, c.storyTimeSpan, ...c.netStateChanges));
    const canSeeEvent = (id: string) => events.has(id);
    covenants = covenants.flatMap(record => {
      if (!audience.every(id => record.participants.some(person => person.entityId === id
        && (person.status === 'originator' || person.status === 'learned') && (!person.sourceEventId || canSeeEvent(person.sourceEventId))))
        || !record.sourceEventIds.every(canSeeEvent) || record.requiredStateEdgeIds?.some(id => !edges.has(id))
        || record.history.some(entry => entry.outcome !== 'modified' && entry.evidenceEventId && !canSeeEvent(entry.evidenceEventId))) return [];
      const signal = visibleCovenantSignal(record, audience, canSeeEvent);
      if (!signal || !safe(record.title, signal, record.meaning, record.triggerContext, record.expectedResponse)) return [];
      return [{ ...record, signal, sceneCues: record.sceneCues.filter(cue => safe(cue) && (signal === record.signal || !cue.includes(record.signal))) }];
    });
  }
  const actorName = scope === 'actor' ? audience.map(id => graph.entities.get(id)?.name ?? id).join('、') : '';
  const name = scope === 'actor' ? actorName : options.characterName;
  return { graph, scope, name, perspective: scope === 'actor' ? perspective : undefined,
    text: sections(graph, chapters), entities: rankEntitiesByFrequency(graph).slice(0, 40), covenants };
}

function covenantText(record: CovenantRecord, graph: ProjectedGraph, perspective?: RecallPerspective) {
  const informed = record.participants.filter(person => person.status === 'originator' || (person.status === 'learned'
    && (perspective?.mode !== 'character' || perspective.entityIds?.includes(person.entityId))));
  const names = (eligible: typeof informed) => eligible.map(person => graph.entities.get(person.entityId)?.name).filter(Boolean).join('、');
  const initiators = names(informed.filter(person => record.initiatorIds.includes(person.entityId)));
  const participants = names(informed);
  return [`「${record.title}」`, `暗号：${record.signal}`, `含义：${record.meaning}`,
    record.expectedResponse && `约定回应：${record.expectedResponse}`, record.triggerContext && `适用情境：${record.triggerContext}`,
    initiators && `发起者：${initiators}`, participants && `知情者：${participants}`].filter(Boolean).join('；');
}

export function buildSeasonHandoverMarkdown(source: ProjectedGraph, chapters: readonly ChapterSummaryNode[], options: SeasonExportOptions = {}): string {
  const { graph, text, entities, covenants, scope, name, perspective } = seasonView(source, chapters, options);
  const title = scope === 'director' ? '新季作者全知归档' : scope === 'actor' ? '新季角色视角资料' : '新季公开世界资料';
  return [`# ChronoWeave ${title}${name ? ` · ${name}` : ''}`, ...(scope === 'director' ? [warning] : []), text.overview,
    `## 核心角色与实体当前状态\n\n${entities.length ? entities.map(entity => `### ${entity.name}\n\n${entityContent(graph, entity)}`).join('\n\n') : '无。'}`,
    text.gaps, text.loops, ...(covenants.length ? [`## 私人默契与专属约定\n\n${covenants.map(record => `- ${covenantText(record, graph, perspective)}`).join('\n')}`] : [])].join('\n\n');
}

export function buildSeasonWorldInfoJson(source: ProjectedGraph, chapters: readonly ChapterSummaryNode[], options: SeasonExportOptions = {}): string {
  const { graph, text, entities, covenants, scope, name, perspective } = seasonView(source, chapters, options);
  const entries: Record<string, { uid: number; key: string[]; keysecondary: string[]; comment: string; content: string; constant: boolean; selective: boolean; disable: boolean; order: number; position: number }> = {};
  const director = scope === 'director', prefix = director ? archivePrefix : '';
  const comment = director ? '[作者全知归档 · 默认停用] ChronoWeave 前季总览与未决伏笔'
    : scope === 'actor' ? `ChronoWeave 前季角色视角总览 · ${name}` : 'ChronoWeave 前季公开总览与公共伏笔';
  entries['0'] = { uid: 0, key: [], keysecondary: [], comment,
    content: [director ? warning : '', name ? `角色：${name}` : '', text.overview, text.gaps, text.loops].filter(Boolean).join('\n\n'),
    constant: !director, selective: false, disable: director, order: 100, position: 0 };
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
    entries[String(uid)] = { uid, key: [...new Set([entity.name, ...entity.aliases].map(name => name.trim()).filter(Boolean))], keysecondary: [], comment: prefix + entity.name,
      content: [`实体：${entity.name}\n${entityContent(graph, entity)}`, `未决伏笔：${relatedLoops.length ? `\n${relatedLoops.map(event => `- ${loopText(event)}`).join('\n')}` : '无'}`,
        `认知差与秘密：${relatedGaps.length ? `\n${relatedGaps.map(edge => `- ${gapText(graph, edge)}`).join('\n')}` : '无'}`].join('\n\n'),
      constant: false, selective: true, disable: director, order: 100 + uid, position: 0 };
  });
  covenants.forEach((record, index) => {
    const uid = entities.length + index + 1;
    entries[String(uid)] = { uid, key: [...new Set([record.title, record.signal, ...record.sceneCues].filter(Boolean))], keysecondary: [],
      comment: prefix + `私人默契与专属约定 · ${record.title}`, content: covenantText(record, graph, perspective),
      constant: false, selective: true, disable: director, order: 100 + uid, position: 0 };
  });
  return JSON.stringify({ entries }, null, 2);
}

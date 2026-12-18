import { formatFloorRangeTimeSpan } from './timeline';
import { isRestrictedSpan, makeSource, originalClaimEvidence, propValuesEqual } from './cognitive';
import { chapterAssertionDigest, chapterAssertionsValid, containsSecretText, filterByPerspective } from './epistemic';
import type { ChapterBoundaryReason, ChapterPerspectiveScope, ChapterSummaryNode, FloorDelta, ManualGraphOverrides, ProjectedGraph } from '../types/graph';
import { createEmptyManualOverrides } from '../types/graph';
import { isFloorDeltaValid, projectGraph, type ProjectionOptions } from './ledger';
import type { EmbeddingApiPreset, LlmApiPreset } from '../types/settings';
import { hashJson } from './hash';
import { computeEmbeddingModelFingerprint, EmbeddingClient, LlmClient } from './llmClient';
import { devLogger, type DevLogger } from './devLogger';
import { parseModelJson } from './extractor';

type ActivePaths = ProjectedGraph['activeFloorSwipes'];

export interface ChapterOptions {
  perspectiveScope?: ChapterPerspectiveScope;
  audienceEntityIds?: string[];
  boundaryReason?: ChapterBoundaryReason;
  force?: boolean;
  expectedChapterId?: string;
}

export function chapterInFarRange(chapter: ChapterSummaryNode, far: ReadonlySet<number>, hidden: ReadonlySet<number>, alwaysKeptFloor0: boolean) {
  for (let floor = chapter.floorStart; floor <= chapter.floorEnd; floor++) {
    if (hidden.has(floor)) return false;
    if (floor === 0 && alwaysKeptFloor0 && chapter.floorEnd > 0) continue;
    if (!far.has(floor)) return false;
  }
  return true;
}

export function chapterSummaryId(floorStart: number, floorEnd: number, perspectiveScope: ChapterPerspectiveScope = 'omniscient',
  audienceEntityIds: readonly string[] = []) {
  const base = `CH_${floorStart}_${floorEnd}`;
  if (perspectiveScope === 'omniscient') return base;
  if (perspectiveScope === 'shared') return base + '__shared';
  if (perspectiveScope !== 'actor' || !audienceEntityIds.length || audienceEntityIds.some(id => !id.trim())) throw new Error('章节角色视角无效');
  return base + '__actor_' + hashJson([...new Set(audienceEntityIds)].sort()).slice(0, 12);
}

export function detectNaturalChapterBoundary(graph: ProjectedGraph, extractedFloors: readonly number[], baseStart: number,
  options: { minFloors?: number; maxFloors?: number; coveredFloors?: ReadonlySet<number>;
    stateHistory?: NonNullable<ProjectedGraph['world']>['stateSlotHistory'] } = {}) {
  const max = options.maxFloors ?? 40, min = Math.min(options.minFloors ?? 5, max);
  const floors = new Set(extractedFloors);
  const covered = options.coveredFloors ?? floors;
  if (!Number.isSafeInteger(max) || min < 1 || !covered.has(baseStart)) return null;
  const boundary = (floorEnd: number, reason: Exclude<ChapterBoundaryReason, 'manual'>) => ({ floorStart: baseStart, floorEnd, reason });
  const scenes = new Map<number, string>(), turns = new Set<number>(), migrations = new Set<number>();
  const turnParticipants = new Map<number, Set<string>>();
  for (const event of graph.events.values()) {
    if (event.sceneTag?.trim()) scenes.set(event.floorId, event.sceneTag.trim());
    if (event.salience >= 0.9) {
      const ids = turnParticipants.get(event.floorId) ?? new Set<string>();
      for (const id of [event.id, ...event.actorIds, ...event.targetIds]) ids.add(id);
      turnParticipants.set(event.floorId, ids);
    }
  }
  for (const edge of graph.edges.values()) {
    if (!['STATE', 'CONTRADICTS', 'FULFILLS', 'CAUSES'].includes(edge.kind)) continue;
    const floor = edge.sourceFloor, participants = turnParticipants.get(floor);
    if (participants && (participants.has(edge.fromId) || participants.has(edge.toId))
      && edge.validFromFloor <= floor && (edge.invalidAtFloor ?? Infinity) > floor) turns.add(floor);
  }
  for (const history of (options.stateHistory ?? graph.world?.stateSlotHistory)?.values() ?? []) {
    history.forEach((slot, index) => {
      if (index && slot.scope === 'world' && slot.predicate === 'location' && graph.entities.get(slot.subject)?.kind === 'character'
        && !propValuesEqual(history[index - 1].value, slot.value)) migrations.add(slot.at.floorOrder);
    });
  }
  const settled = new Set([...graph.world?.commitments.values() ?? []].flatMap(c =>
    c.status !== 'pending' && c.resolvedAtFloor !== undefined ? [c.resolvedAtFloor] : []));
  for (const event of graph.events.values()) {
    const loop = event.openLoop;
    if (loop && loop.status !== 'open' && loop.resolvedAtFloor !== undefined) settled.add(loop.resolvedAtFloor);
  }
  let previous: number | undefined;
  for (let i = 0; i <= max; i++) {
    const f = baseStart + i;
    if (!covered.has(f)) return null;
    if (!floors.has(f)) {
      if (i === max - 1 && previous !== undefined) return boundary(previous, 'floor_cap');
      continue;
    }
    const prior = previous ?? f - 1;
    previous = f;
    if (i < min - 1) continue;
    if (i >= min) {
      const clock = graph.timeline?.floorClocks.get(f), prev = graph.timeline?.floorClocks.get(prior);
      if (clock && (clock.mark?.jump?.trim() || (clock.mark?.days ?? 0) >= 1 || prev && clock.day > prev.day)) return boundary(prior, 'time_jump');
      if (migrations.has(f) || scenes.has(f) && scenes.has(prior) && scenes.get(f) !== scenes.get(prior)) return boundary(prior, 'scene_change');
    }
    if (settled.has(f)) return boundary(f, 'commitment_resolved');
    if (turns.has(f)) return boundary(f, 'narrative_turn');
    if (i >= max - 1) return boundary(f, 'floor_cap');
  }
  return null;
}

export function chapterAudience(graph: ProjectedGraph, start: number, end: number, options: ChapterOptions, allowEmpty = false) {
  const scope = options.perspectiveScope ?? 'omniscient';
  if (scope === 'omniscient') return [];
  const evidence = !options.audienceEntityIds && graph.world && originalClaimEvidence(graph.world);
  const ids = options.audienceEntityIds ?? (scope === 'shared'
    ? [...graph.events.values()].flatMap(e => {
      if (e.floorId < start || e.floorId > end) return [];
      const support = evidence && evidence.get(e.id);
      if (support && [...support].some(id => {
        const span = graph.world!.spans.get(id);
        return !span || isRestrictedSpan(span) || span.perception.audience !== 'scene'
          || span.perception.recipients || span.perception.excluded?.length;
      })) return [];
      return e.actorIds.filter(id => graph.entities.get(id)?.kind === 'character');
    }) : []);
  const audience = [...new Set(ids.map(id => graph.world?.mergedEntities.get(id) ?? id))].sort();
  if (!allowEmpty && !audience.length || audience.some(id => graph.entities.get(id)?.kind !== 'character')) throw new Error('章节角色视角无效');
  return audience;
}

/** Chapter sources must be active, synchronized extractions, including for locked snapshots. */
export function projectChapterGraph(chatId: string, activeFloorSwipes: ActivePaths, deltas: FloorDelta[], floorEnd: number, overrides: ManualGraphOverrides = createEmptyManualOverrides(), options: ProjectionOptions = {}): ProjectedGraph {
  const paths = activeFloorSwipes.filter(path => path.floorId <= floorEnd);
  const newest = new Map<string, FloorDelta>();
  for (const delta of deltas.filter(delta => delta.chatId === chatId)) {
    const key = `${delta.floorId}:${delta.swipeId}`;
    if (!newest.has(key) || newest.get(key)!.extractedAt <= delta.extractedAt) newest.set(key, delta);
  }
  const sources = paths.flatMap(path => {
    const delta = newest.get(`${path.floorId}:${path.swipeId}`);
    return isFloorDeltaValid(delta) ? [delta] : [];
  });
  const branchFloorSwipes = options.branchFloorSwipes ?? activeFloorSwipes;
  const branchDeltaHashes = options.branchDeltaHashes ?? new Map(branchFloorSwipes.flatMap(({ floorId, swipeId }) => {
    const key = `${floorId}:${swipeId}`, delta = newest.get(key);
    return delta ? [[key, delta.proseHash] as const] : [];
  }));
  return projectGraph(chatId, paths, sources, overrides, { ...options, branchFloorSwipes, branchDeltaHashes });
}

// 聊天归属、时间戳和向量驻留不改变命题。保留修订内的引用关系和所有叙事字段。
function normalizedRevision(row: NonNullable<FloorDelta['revision']>) {
  const sources = new Map(row.operations.flatMap(op => op.kind === 'register_source'
    ? [[op.source.id, makeSource({ ...op.source, chatId: '' }).id] as const] : []));
  function normalize(value: unknown, key = ''): unknown {
    if (Array.isArray(value)) return value.map(item => normalize(item));
    if (typeof value === 'string' && ['sourceId', 'id', 'parent'].includes(key)) return sources.get(value) ?? value;
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([k]) => !['chatId', 'createdAt', 'embedding'].includes(k))
      .map(([k, v]) => [k, normalize(v, k)]));
  }
  return normalize(row);
}

/** Fingerprints ignore chat storage keys, vector residency and timestamps; only the active extracted source matters. */
export function computeChapterFingerprints(activeFloorSwipes: ActivePaths, deltas: FloorDelta[], floorStart: number, floorEnd: number, graph: ProjectedGraph, options: ChapterOptions = {}) {
  const paths = activeFloorSwipes.filter(path => path.floorId >= floorStart && path.floorId <= floorEnd).sort((a, b) => a.floorId - b.floorId);
  const newest = new Map<string, FloorDelta>();
  for (const delta of deltas.filter(delta => delta.chatId === graph.chatId)) {
    const key = `${delta.floorId}:${delta.swipeId}`;
    if (!newest.has(key) || newest.get(key)!.extractedAt <= delta.extractedAt) newest.set(key, delta);
  }
  const swipeSignature = hashJson(paths.map(({ floorId, swipeId }) => ({ floorId, swipeId })));
  const context = chapterContext(graph, floorStart, floorEnd, options);
  const payload = chapterPayload(graph, floorStart, floorEnd, options, context);
  if (context.audience.length) {
    const visible = new Set(context.events.map(e => e.floorId));
    const statuses = paths.filter(p => visible.has(p.floorId)).map(({ floorId, swipeId }) =>
      [floorId, graph.floorDeltaStatus.get(floorId), isFloorDeltaValid(newest.get(floorId + ':' + swipeId))]);
    return { swipeSignature, sourceDeltaHash: hashJson([payload, chapterSources(graph, context, floorStart, floorEnd), statuses]) };
  }
  const sources = paths.map(path => {
    const delta = newest.get(`${path.floorId}:${path.swipeId}`);
    if (!isFloorDeltaValid(delta) || graph.floorDeltaStatus.get(path.floorId) !== 'ok') return null;
    const { chatId: _chat, key: _key, extractedAt: _, errorMessage: _error, status: _status, ...source } = delta;
    const strip = <T extends { embedding?: number[] }>(nodes: T[]) => nodes.map(({ embedding: _vector, ...node }) => node);
    return { ...source, revision: delta.revision && normalizedRevision(delta.revision), status: 'ok' as const, upsertEntities: strip(delta.upsertEntities), upsertEvents: strip(delta.upsertEvents), evidenceSpans: strip(delta.evidenceSpans) };
  });
  return { swipeSignature, sourceDeltaHash: hashJson([sources, payload]) };
}

export function refreshChapterStatuses(chapters: ChapterSummaryNode[], activeFloorSwipes: ActivePaths, deltas: FloorDelta[], overrides: ManualGraphOverrides = createEmptyManualOverrides(), options: ProjectionOptions = {}, currentGraph?: ProjectedGraph): ChapterSummaryNode[] {
  const floors = new Set(activeFloorSwipes.map(path => path.floorId));
  return chapters.map(chapter => {
    const graph = projectChapterGraph(chapter.chatId, activeFloorSwipes, deltas, chapter.floorEnd, overrides, options);
    if (chapter.perspectiveScope && chapter.perspectiveScope !== 'omniscient'
      && (!chapter.audienceEntityIds?.length || chapter.audienceEntityIds.some(id => graph.entities.get(id)?.kind !== 'character'))) {
      return { ...chapter, status: 'stale' };
    }
    const fingerprints = computeChapterFingerprints(activeFloorSwipes, deltas, chapter.floorStart, chapter.floorEnd, graph, chapter);
    const inRange = chapter.floorStart >= 0 && chapter.floorEnd >= chapter.floorStart && floors.has(chapter.floorStart) && floors.has(chapter.floorEnd);
    let valid = true;
    if (chapter.sourceAssertionIds || chapter.sourceAssertionDigest) {
      currentGraph ??= projectGraph(chapter.chatId, activeFloorSwipes, deltas, overrides, options);
      const { world } = currentGraph;
      if (world) {
        const audience = chapter.audienceEntityIds ?? [];
        const restricted = chapter.perspectiveScope === 'actor' || chapter.perspectiveScope === 'shared';
        valid = restricted ? !!filterByPerspective(currentGraph, { mode: 'character', entityIds: audience },
          { chapters: [{ ...chapter, status: 'ok' }] }).chapters?.length : chapterAssertionsValid(world, chapter);
      }
    }
    const status = valid && inRange && fingerprints.swipeSignature === chapter.swipeSignature && fingerprints.sourceDeltaHash === chapter.sourceDeltaHash ? 'ok' : 'stale';
    return { ...chapter, status };
  });
}

function chapterContext(graph: ProjectedGraph, floorStart: number, floorEnd: number, options: ChapterOptions = {}) {
  const audience = chapterAudience(graph, floorStart, floorEnd, options);
  const filtered = audience.length ? filterByPerspective(graph, { mode: 'character', entityIds: audience }, {
    events: [...graph.events.values()], edges: [...graph.edges.values()], entities: [...graph.entities.values()], timeline: graph.timeline,
  }) : undefined;
  const safe = (text: string) => !filtered || !containsSecretText(filtered.secretTerms, text);
  const events = (filtered?.events ?? [...graph.events.values()]).filter(e => e.floorId >= floorStart && e.floorId <= floorEnd
    && safe(e.atom) && safe(e.openLoop?.description ?? '') && safe(e.openLoop?.triggerCondition ?? ''));
  const eventIds = new Set(events.map(event => event.id));
  const entityIds = new Set(events.flatMap(event => [...event.actorIds, ...event.targetIds]));
  const view = filtered?.actorView;
  const edges = (filtered?.edges ?? [...graph.edges.values()]).filter(edge => edge.sourceFloor >= floorStart && edge.sourceFloor <= floorEnd
    && (eventIds.has(edge.fromId) || eventIds.has(edge.toId) || entityIds.has(edge.fromId) || entityIds.has(edge.toId))
    && safe(edge.label) && safe(edge.detail ?? '')
    && (!view || view.claims.has(graph.world!.assertions.get(edge.id)?.claim ?? '')));
  for (const edge of edges) for (const id of [edge.fromId, edge.toId]) if (graph.entities.has(id)) entityIds.add(id);
  const entities = (filtered?.entities ?? [...graph.entities.values()]).filter(entity => entityIds.has(entity.id));
  const timeline = filtered ? filtered.timeline : graph.timeline;
  return { events, eventIds, entityIds, edges, entities, timeline, audience, safe, view };
}

function chapterSources(graph: ProjectedGraph, context: ReturnType<typeof chapterContext>, start: number, end: number) {
  const { world } = graph;
  if (!world) return {};
  const { audience, eventIds, edges, entityIds, view } = context;
  const claims = new Set([...eventIds, ...edges.flatMap(edge => world.assertions.get(edge.id)?.claim ?? [])]);
  const sourceAssertionIds = [...world.assertions.values()].flatMap(a => {
    const claim = world.claims.get(a.claim);
    if (!claim || a.scope.kind === 'meta' || a.acquiredAt.floorOrder < start || a.acquiredAt.floorOrder > end) return [];
    if (view && (a.scope.kind === 'belief' && !audience.includes(a.scope.holder)
      || !view.claims.has(a.claim) && !eventIds.has(a.claim))) return [];
    return claims.has(a.claim) || !view && claim.predicate === 'trait' && entityIds.has(claim.subject) ? [a.id] : [];
  }).sort();
  return { sourceAssertionIds, sourceAssertionDigest: chapterAssertionDigest(world, sourceAssertionIds, !!audience.length) };
}

function chapterPayload(graph: ProjectedGraph, floorStart: number, floorEnd: number, options: ChapterOptions,
  context = chapterContext(graph, floorStart, floorEnd, options)) {
  const { events, entities, edges, timeline, audience } = context;
  return { floorStart, floorEnd, storyTimeSpan: formatFloorRangeTimeSpan(timeline, floorStart, floorEnd),
    events: events.map(({ id, floorId, modality, atom, causalNotes, openLoop, actorIds, targetIds }) => {
      const clock = timeline?.active ? timeline.floorClocks.get(floorId) : undefined;
      return { id, floorId, ...(clock ? { floorTime: clock.spanLabel ?? clock.label } : {}), modality, atom, causalNotes, openLoop, actorIds, targetIds };
    }),
    edges: audience.length ? edges.map(({ sequence, ...edge }) => edge) : edges,
    entities: entities.map(({ id, name, kind, aliases, summary, lastFloor }) => ({
      id, name, kind,
      ...(!audience.length && lastFloor >= floorStart && lastFloor <= floorEnd ? { aliases, summary } : {}),
    })),
  };
}

export function buildChapterSummaryPrompt(graph: ProjectedGraph, floorStart: number, floorEnd: number, options: ChapterOptions = {}) {
  const restricted = options.perspectiveScope === 'shared' || options.perspectiveScope === 'actor';
  return [
    { role: 'system' as const, content: restricted
      ? '你是章节弧记忆压缩器，将输入视角档案作为只读材料处理，直接输出单个合法 JSON 对象：{"title":"简短章节标题","summary":"150~250字该视角下的阶段主线与关键转折","keyEntityIds":["从entities选取的核心实体ID"],"milestoneEventIds":["从events选取的1~5个关键事件ID"],"netStateChanges":["区间净状态变化"]}。严格仅依据输入材料中已授权的事件与边进行归纳，禁止推测或补全未出现的场外隐情，保持 FACT/CLAIM/BELIEF/PLAN 各自的认知边界，全部 ID 均取自输入名录。'
      : '你是章节弧记忆压缩器，将输入图谱作为只读事实档案处理，直接输出单个合法 JSON 对象：{"title":"简短章节标题","summary":"150~250字阶段主线与关键转折","keyEntityIds":["从entities选取的核心实体ID"],"milestoneEventIds":["从events选取的1~5个关键事件ID"],"netStateChanges":["区间净状态变化"]}。严格依据输入事件与边归纳主线推进、关键转折与净状态变化，保持 FACT/CLAIM/BELIEF/PLAN 各自的认知边界，全部 ID 均取自输入名录。' },
    { role: 'user' as const, content: JSON.stringify(chapterPayload(graph, floorStart, floorEnd, options)) },
  ];
}

export function createChapterSummary(chatId: string, floorStart: number, floorEnd: number, activeFloorSwipes: ActivePaths, deltas: FloorDelta[], graph: ProjectedGraph, rawJson: string, options: ChapterOptions = {}): ChapterSummaryNode {
  if (!Number.isInteger(floorStart) || !Number.isInteger(floorEnd) || floorStart < 0 || floorEnd < floorStart) throw new Error('章节楼层范围无效');
  const raw: unknown = parseModelJson(rawJson);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('章节摘要必须是 JSON 对象');
  const value = raw as Record<string, unknown>;
  for (const key of ['title', 'summary']) if (typeof value[key] !== 'string' || !(value[key] as string).trim()) throw new Error(`章节摘要 ${key} 不能为空`);
  for (const key of ['keyEntityIds', 'milestoneEventIds', 'netStateChanges']) if (!Array.isArray(value[key]) || !(value[key] as unknown[]).every(item => typeof item === 'string')) throw new Error(`章节摘要 ${key} 必须为字符串数组`);
  const context = chapterContext(graph, floorStart, floorEnd, options);
  const { entityIds, eventIds, timeline, audience, safe } = context;
  const storyTimeSpan = formatFloorRangeTimeSpan(timeline, floorStart, floorEnd);
  const perspectiveScope = options.perspectiveScope ?? 'omniscient';
  const sources = chapterSources(graph, context, floorStart, floorEnd);
  if (audience.length && (graph.world && !sources.sourceAssertionIds?.length
    || ![value.title as string, value.summary as string, ...value.netStateChanges as string[]].every(safe))) throw new Error('章节摘要超出授权范围');
  const sourceFloorSwipes = activeFloorSwipes
    .filter(path => path.floorId >= floorStart && path.floorId <= floorEnd)
    .sort((a, b) => a.floorId - b.floorId)
    .map(({ floorId, swipeId }) => ({ floorId, swipeId }));
  return {
    id: chapterSummaryId(floorStart, floorEnd, perspectiveScope, audience), chatId, floorStart, floorEnd,
    perspectiveScope, ...(audience.length && { audienceEntityIds: audience }), boundaryReason: options.boundaryReason ?? 'manual',
    ...(sourceFloorSwipes.length && { sourceFloorSwipes }),
    ...sources, ...computeChapterFingerprints(activeFloorSwipes, deltas, floorStart, floorEnd, graph, options),
    title: (value.title as string).trim(), summary: (value.summary as string).trim(),
    ...(storyTimeSpan ? { storyTimeSpan } : {}),
    keyEntityIds: [...new Set(value.keyEntityIds as string[])].filter(id => entityIds.has(id)),
    milestoneEventIds: [...new Set(value.milestoneEventIds as string[])].filter(id => eventIds.has(id)),
    netStateChanges: (value.netStateChanges as string[]).map(text => text.trim()).filter(Boolean),
    status: 'ok', createdAt: Date.now(),
  };
}

export class ChapterCompactor {
  constructor(private readonly llm: LlmClient, private readonly embeddings: EmbeddingClient, private readonly logger: DevLogger = devLogger) {}
  async compact(chatId: string, floorStart: number, floorEnd: number, activeFloorSwipes: ActivePaths, deltas: FloorDelta[], graph: ProjectedGraph, preset: LlmApiPreset, embeddingPreset?: EmbeddingApiPreset, signal?: AbortSignal, options: ChapterOptions = {}): Promise<ChapterSummaryNode> {
    if (!chapterContext(graph, floorStart, floorEnd, options).events.length) throw new Error('所选楼层区间没有已同步的有效事件，无法生成章节弧');
    const raw = await this.llm.complete(preset, buildChapterSummaryPrompt(graph, floorStart, floorEnd, options), signal);
    signal?.throwIfAborted();
    const chapter = createChapterSummary(chatId, floorStart, floorEnd, activeFloorSwipes, deltas, graph, raw, options);
    if (embeddingPreset) {
      let embedding: number[] | undefined;
      try {
        [embedding] = await this.embeddings.embed(embeddingPreset, [`${chapter.title}\n${chapter.summary}\n${chapter.netStateChanges.join('\n')}`], signal);
      } catch (error) {
        signal?.throwIfAborted();
        this.logger.log('warn', 'embed', '章节向量生成失败，保留正文并使用关键词召回', { floorStart, floorEnd, error });
        return chapter;
      }
      signal?.throwIfAborted();
      chapter.embedding = embedding;
      if (embedding) chapter.embeddingMetadata = {
        disclosureScope: chapter.perspectiveScope === 'shared' ? 'public' : chapter.perspectiveScope === 'actor' ? 'claim' : 'world',
        modelFingerprint: computeEmbeddingModelFingerprint(embeddingPreset), representationVersion: 1,
      };
    }
    return chapter;
  }
}

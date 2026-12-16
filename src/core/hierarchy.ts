import { isPendingLoop, type ChapterSummaryNode, type EventNode, type EvidenceSpan, type ProjectedTimeline } from '../types/graph';
import type { HierarchyPlan, RecallIntent, SceneGroup } from '../types/recall';

export type { HierarchyPlan, SceneGroup } from '../types/recall';

/** Stable groups over the effective event view; never assigns persisted chapter ownership. */
export function buildSceneGroups(events: readonly EventNode[], timeline?: ProjectedTimeline): SceneGroup[] {
  const ordered = [...new Map(events.map(event => [event.id, event])).values()]
    .sort((a, b) => a.floorId - b.floorId || a.swipeId - b.swipeId || a.id.localeCompare(b.id));
  const groups: SceneGroup[] = [];
  let previous: EventNode | undefined;
  const clockAt = (floor: number) => timeline?.active ? timeline.floorClocks.get(floor) : undefined;
  for (const event of ordered) {
    const participants = [...new Set([...event.actorIds, ...event.targetIds])].sort();
    const clock = clockAt(event.floorId), before = previous && clockAt(previous.floorId);
    const sceneChanged = !!previous?.sceneTag && !!event.sceneTag && previous.sceneTag !== event.sceneTag;
    const timeChanged = !!clock && !!before && (clock.phase !== before.phase || clock.day !== before.day
      || clock.slot !== before.slot || clock.anchor !== before.anchor);
    const participantChanged = !!previous && participants.length > 0
      && previous.actorIds.length + previous.targetIds.length > 0
      && !participants.some(id => previous!.actorIds.includes(id) || previous!.targetIds.includes(id));
    if (!previous || event.floorId - previous.floorId > 2 || sceneChanged || timeChanged || participantChanged) {
      groups.push({ id: `scene:${event.floorId}:${event.id}`, floorStart: event.floorId, floorEnd: event.floorId,
        eventIds: [], entityIds: [], ...(event.sceneTag ? { sceneTag: event.sceneTag } : {}),
        ...(clock ? { storyClock: clock.spanLabel ?? clock.label } : {}) });
    }
    const group = groups.at(-1)!;
    group.floorEnd = event.floorId;
    group.eventIds.push(event.id);
    group.entityIds = [...new Set([...group.entityIds, ...participants])].sort();
    previous = event;
  }
  return groups;
}

export function coordinateHierarchy(input: {
  intent: RecallIntent;
  events: readonly EventNode[];
  chapters: readonly ChapterSummaryNode[];
  timeline?: ProjectedTimeline;
  spans?: readonly EvidenceSpan[];
  candidateScores?: ReadonlyMap<string, number>;
  directEventIds?: ReadonlySet<string>;
  protectedEventIds?: ReadonlySet<string>;
  epistemicEventIds?: ReadonlySet<string>;
}): HierarchyPlan {
  const sceneGroups = buildSceneGroups(input.events, input.timeline);
  const eventSceneIds = new Map(sceneGroups.flatMap(scene => scene.eventIds.map(id => [id, scene.id] as const)));
  const eventChapterIds = new Map<string, string[]>(), chapterEventIds = new Map<string, string[]>();
  const scoreMultipliers = new Map<string, number>();
  const exemptEventIds = new Set<string>([...input.protectedEventIds ?? [], ...input.directEventIds ?? [], ...input.epistemicEventIds ?? []]);
  for (const event of input.events) {
    if (event.salience >= 0.75 || isPendingLoop(event.openLoop) || event.mvuDiscrepancy) exemptEventIds.add(event.id);
  }
  const chapters = input.chapters.filter(chapter => chapter.status === 'ok');
  const relevantChapters = chapters.filter(chapter => (input.candidateScores?.get(chapter.id) ?? 1) > 0);
  for (const chapter of relevantChapters) {
    const covered = input.events.filter(event => event.floorId >= chapter.floorStart && event.floorId <= chapter.floorEnd);
    chapterEventIds.set(chapter.id, covered.map(event => event.id));
    for (const event of covered) {
      const ids = eventChapterIds.get(event.id) ?? [];
      ids.push(chapter.id); eventChapterIds.set(event.id, ids);
    }
  }
  const overview = input.intent.primary === 'overview'
    || (relevantChapters.length > 0 && ['low_info', 'unknown'].includes(input.intent.primary));
  for (const event of input.events) scoreMultipliers.set(event.id,
    overview && eventChapterIds.has(event.id) && !exemptEventIds.has(event.id) ? 0.3 : 1);
  for (const chapter of relevantChapters) scoreMultipliers.set(chapter.id, overview ? 1.5 : 0.25);
  for (const span of input.spans ?? []) scoreMultipliers.set(span.id, overview ? 0.7 : 1.2);
  return { intent: input.intent.primary, sceneGroups, eventSceneIds, eventChapterIds, chapterEventIds,
    scoreMultipliers, exemptEventIds, preferredGranularity: overview ? 'chapter' : 'evidence' };
}

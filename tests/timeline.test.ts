import { describe, expect, it } from 'vitest';
import { formatClock, formatFloorRangeTimeSpan, normalizeFloorTimeMark, parseFloorTimeMark } from '../src/core/timeline';
import { projectGraph } from '../src/core/ledger';
import { createEmptyManualOverrides, type FloorDelta, type FloorTimeMark } from '../src/types/graph';
import { buildChapterSummaryPrompt, createChapterSummary, refreshChapterStatuses } from '../src/core/chapterCompactor';
import { encodeWire } from '../src/core/wireEncoder';

const delta = (floorId: number, timeMark?: FloorTimeMark, swipeId = 0): FloorDelta => ({ key: `chat::${floorId}::${swipeId}`, chatId: 'chat', floorId, swipeId, timeMark, inputHash: 'x', proseHash: 'x', mvuHash: 'x', extractedAt: 1, status: 'ok', upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [], invalidateEdgeIds: [], resolveLoopIds: [] });
const paths = (deltas: FloorDelta[]) => deltas.map(({ floorId, swipeId }) => ({ floorId, swipeId }));
const project = (deltas: FloorDelta[]) => projectGraph('chat', paths(deltas), deltas);

describe('floor timeline replay', () => {
  it('normalizes only supported values with jump taking priority over days', () => {
    expect(normalizeFloorTimeMark({ days: 2, slot: '夜', jump: ' 数年后 ', anchor: ' 建元年 ' })).toEqual({ slot: '夜', jump: '数年后', anchor: '建元年' });
    expect(normalizeFloorTimeMark({ days: -1, slot: '14:00', jump: ' ', anchor: '' })).toBeUndefined();
    expect(parseFloorTimeMark(null)).toBeUndefined();
    expect(parseFloorTimeMark({})).toBeUndefined();
    expect(parseFloorTimeMark({ jump: ' ', anchor: ' ' })).toBeUndefined();
    expect(() => parseFloorTimeMark(new Date())).toThrow('普通对象');
    expect(formatClock(2, 1, '暮')).toBe('P2·D1·暮');
  });

  it.each([
    ['D3=崇祯七年七月初六日', '崇祯七年七月初六日'],
    ['D6=D3=崇祯七年七月初六日', '崇祯七年七月初六日'],
    [' P2·D6 = P1·D3 = 崇祯七年七月初六日 ', '崇祯七年七月初六日'],
    ['D3=', undefined],
  ])('strips clock prefixes from calendar anchors %j', (anchor, expected) => {
    expect(normalizeFloorTimeMark({ anchor })).toEqual(expected ? { anchor: expected } : undefined);
  });

  it.each([
    [{ days: 0, slot: '午' }, { slot: '午' }],
    [{ days: 0 }, undefined],
  ])('normalizes same-day model marks %j', (mark, expected) => {
    expect(parseFloorTimeMark(mark)).toEqual(expected);
  });

  it.each([-1, 1.5, '0', '2', NaN, Infinity])('rejects invalid model day increments %j', days => {
    expect(() => parseFloorTimeMark({ days })).toThrow('抽取 timeMark.days 必须为非负整数');
  });

  it.each(['D3=七月初六', 'D6=D3=七月初六', ' P2·D6 = D3 = 七月初六 '])('rejects stale prefixed anchors across days: %s', anchor => {
    const prior = [delta(0, { days: 2, slot: '晨', anchor: '七月初六' })];
    const raw = { days: 3, anchor };
    expect(parseFloorTimeMark(raw, project(prior).timeline)).toEqual({ days: 3 });
    const timeline = project([...prior, delta(1, raw)]).timeline!;
    expect(timeline.currentClock).toBe('D6');
    expect(timeline.currentAnchor).toBe('D3=七月初六');
    expect(timeline.floorClocks.get(1)?.mark).toEqual({ days: 3 });
  });

  it('drops unprefixed model echoes while preserving manual calendar annotations', () => {
    const prior = [delta(0, { days: 2, slot: '晨', anchor: '七月初六' })];
    const mark = parseFloorTimeMark({ days: 3, anchor: '七月初六' }, project(prior).timeline);
    expect(mark).toEqual({ days: 3 });
    expect(project([...prior, delta(1, mark)]).timeline?.currentAnchor).toBe('D3=七月初六');
    const deltas = [...prior, delta(1, { days: 3, anchor: '七月初六' })];
    const timeline = project(deltas).timeline!;
    expect(timeline.currentClock).toBe('D6');
    expect(timeline.currentAnchor).toBe('D3=七月初六');
    expect(timeline.floorClocks.get(1)?.mark).toEqual({ days: 3 });

    const overrides = createEmptyManualOverrides();
    overrides.floorTimeMarks = { '1:0': { days: 3, anchor: '七月初六' } };
    const manualTimeline = projectGraph('chat', paths(deltas), deltas, overrides).timeline!;
    expect(manualTimeline.currentClock).toBe('D6');
    expect(manualTimeline.currentAnchor).toBe('D6=七月初六');
    expect(manualTimeline.floorClocks.get(1)?.mark).toEqual({ days: 3, anchor: '七月初六' });
    expect(manualTimeline.floorClocks.get(1)?.overridden).toBe(true);
  });

  it.each(['D6=七月初九', '七月初九'])('accepts a new calendar date across days: %s', anchor => {
    const prior = [delta(0, { days: 2, slot: '晨', anchor: '七月初六' })];
    const mark = parseFloorTimeMark({ days: 3, anchor }, project(prior).timeline);
    expect(mark).toEqual({ days: 3, anchor: '七月初九' });
    expect(project([...prior, delta(1, mark)]).timeline?.currentAnchor).toBe('D6=七月初九');
    expect(project([...prior, delta(1, { days: 3, anchor })]).timeline?.currentAnchor).toBe('D6=七月初九');
  });

  it('accepts the first calendar annotation for the current day', () => {
    const prior = [delta(0, { anchor: '七月初四' }), delta(1, { days: 2, slot: '晨' })];
    const mark = parseFloorTimeMark({ slot: '午', anchor: 'D3=七月初六' }, project(prior).timeline);
    expect(mark).toEqual({ slot: '午', anchor: '七月初六' });
    expect(project([...prior, delta(2, mark)]).timeline?.currentAnchor).toBe('D3=七月初六');
  });

  it('does not activate or add milestones for stale anchor-only deltas', () => {
    expect(project([delta(0, { anchor: 'D3=七月初六' })]).timeline).toEqual({ active: false, floorClocks: new Map(), milestones: [] });
    const timeline = project([delta(0, { days: 2, anchor: '七月初六' }), delta(1, { anchor: 'D3=七月初六' })]).timeline!;
    expect(timeline.currentAnchor).toBe('D3=七月初六');
    expect(timeline.milestones).toHaveLength(1);
    expect(timeline.floorClocks.get(1)?.mark).toBeUndefined();
  });

  it('validates phase prefixes against the jump destination', () => {
    const timeline = project([delta(0, { slot: '晨' })]).timeline!;
    expect(parseFloorTimeMark({ jump: '数年后', anchor: ' P2·D1 = 承平元年 ' }, timeline)).toEqual({ jump: '数年后', anchor: '承平元年' });
    expect(parseFloorTimeMark({ jump: '数年后', anchor: 'P2·D1=D1=承平元年' }, timeline)).toEqual({ jump: '数年后' });
  });

  it('keeps same-day advancement on D3 and adds only one calendar prefix during replay', () => {
    const timeline = project([
      delta(0, { days: 2, slot: '晨' }),
      delta(1, parseFloorTimeMark({ days: 0, slot: '午', anchor: 'D6=D3=崇祯七年七月初六日' })),
    ]).timeline!;
    expect(timeline.currentClock).toBe('D3·午');
    expect(timeline.floorClocks.get(1)?.spanLabel).toBe('D3·晨→D3·午');
    expect(timeline.currentAnchor).toBe('D3=崇祯七年七月初六日');
  });

  it('stays silent without marks and backfills only projected floors after activation', () => {
    const deltas = [delta(0), delta(1), delta(2)];
    expect(project(deltas).timeline).toEqual({ active: false, floorClocks: new Map(), milestones: [] });
    expect(formatFloorRangeTimeSpan(project(deltas).timeline, 0, 2)).toBeUndefined();
    deltas[2].timeMark = { slot: '晨' };
    const timeline = project(deltas).timeline!;
    expect([...timeline.floorClocks.values()].map(clock => clock.label)).toEqual(['D1', 'D1', 'D1·晨']);
    expect(timeline.milestones[0].spanLabel).toBeUndefined();
  });

  it('replays net day advancement and within-day slots without inventing time', () => {
    const deltas = [delta(0, { slot: '晨' }), delta(1, { days: 1, slot: '晨' }), delta(2), delta(3, { slot: '夜' }), delta(4, { days: 2 })];
    const timeline = project([...deltas].reverse()).timeline!;
    expect(timeline.floorClocks.get(1)?.spanLabel).toBe('D1·晨→D2·晨');
    expect(timeline.floorClocks.get(2)).toMatchObject({ label: 'D2·晨' });
    expect(timeline.floorClocks.get(2)?.spanLabel).toBeUndefined();
    expect(timeline.floorClocks.get(3)?.spanLabel).toBe('D2·晨→D2·夜');
    expect(timeline.currentClock).toBe('D4');
    expect(formatFloorRangeTimeSpan(timeline, 1, 3)).toBe('D1·晨 ~ D2·夜');
    expect(formatFloorRangeTimeSpan(timeline, 2, 2)).toBe('D2·晨');
    expect(formatFloorRangeTimeSpan(timeline, 8, 9)).toBeUndefined();
  });

  it.each([
    [{ days: 3, slot: '午' }, 'D4·午', 'D1→D4·午'],
    [{ jump: '数年后', anchor: '承平元年' }, 'P2·D1', 'D1→P2·D1(数年后)'],
  ] as const)('handles the first advancing mark %j', (mark, current, spanLabel) => {
    const timeline = project([delta(0), delta(1, mark)]).timeline!;
    expect(timeline.floorClocks.get(0)?.label).toBe('D1');
    expect(timeline.currentClock).toBe(current);
    expect(timeline.milestones[0].spanLabel).toBe(spanLabel);
  });

  it('keeps calendar annotations verbatim across phases and ignores invalid sources', () => {
    const deltas = [delta(0, { slot: '夜', anchor: '1926年秋' }), delta(1, { jump: '数年后', slot: '晨', anchor: '承平元年' }), delta(2, { days: 2 }), delta(3, { days: 10 }), delta(4, { days: 20 }), delta(5, { days: 30 })];
    deltas[3].proseHash = ''; deltas[5].status = 'error';
    const graph = projectGraph('chat', paths(deltas), deltas, undefined, { entityOnlyFloors: new Set([4]) });
    expect(graph.timeline?.currentClock).toBe('P2·D3');
    expect(graph.timeline?.floorClocks.get(1)?.spanLabel).toBe('D1·夜→P2·D1·晨(数年后)');
    expect(graph.timeline?.currentAnchor).toBe('P2·D1=承平元年');
    expect(graph.timeline?.currentAnchorLabel).toBe('承平元年');
    expect([...graph.timeline!.floorClocks.keys()]).toEqual([0, 1, 2]);
  });

  it('isolates manual clears by swipe and replays all later clocks after corrections', () => {
    const deltas = [delta(0, { slot: '晨' }), delta(1, { days: 2 }), delta(2, { days: 1 })];
    const overrides = createEmptyManualOverrides();
    overrides.floorTimeMarks = { '1:0': { days: 5, slot: '夜' }, '2:1': { jump: '数年后' } };
    expect(projectGraph('chat', paths(deltas), deltas, overrides).timeline?.currentClock).toBe('D7');
    overrides.floorTimeMarks['1:0'] = null;
    const timeline = projectGraph('chat', paths(deltas), deltas, overrides).timeline!;
    expect(timeline.currentClock).toBe('D2');
    expect(timeline.floorClocks.get(1)).toMatchObject({ label: 'D1·晨', overridden: true });
    delete overrides.floorTimeMarks['1:0'];
    expect(projectGraph('chat', paths(deltas), deltas, overrides).timeline?.currentClock).toBe('D4');
  });

  it('serializes jump spans and the current anchor to Wire', () => {
    const timeline = project([delta(0, { slot: '夜' }), delta(1, { jump: '数年后', anchor: '承平元年' })]).timeline;
    const event = { id: 'ev', floorId: 1, swipeId: 0, modality: 'FACT' as const, actorIds: [], targetIds: [], atom: '归来', verbatimQuotes: [], salience: 1 };
    const wire = encodeWire({ timeline, sentFloorIds: [2], truncatedFloorIds: [1], entities: [], bridgeEvents: [], recalledEvents: [event], edges: [], verbatimQuotes: [], budget: { totalTokens: 2000, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } });
    expect(wire.wireText).toContain('Now: f2 P2·D1 (P2·D1=承平元年) (sent f2).');
    expect(wire.wireText).toContain('ev f1/s0 t="D1·夜→P2·D1(数年后)" FACT');
  });

  it('computes chapter spans and fingerprints from projected clocks rather than model text', () => {
    const deltas = [delta(0, { slot: '晨' }), delta(1, { days: 1, slot: '晨' })];
    deltas[1].upsertEvents = [{ id: 'ev', floorId: 1, swipeId: 0, modality: 'FACT', actorIds: [], targetIds: [], atom: '归来', verbatimQuotes: [], salience: 1 }];
    const graph = project(deltas), active = paths(deltas);
    const raw = JSON.stringify({ title: '章节', summary: '摘要', storyTimeSpan: 7, keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] });
    const chapter = createChapterSummary('chat', 1, 1, active, deltas, graph, raw);
    expect(chapter.storyTimeSpan).toBe('D1·晨 ~ D2·晨');
    const payload = JSON.parse(buildChapterSummaryPrompt(graph, 1, 1)[1].content);
    expect(payload.storyTimeSpan).toBe(chapter.storyTimeSpan);
    expect(payload.events[0].floorTime).toBe('D1·晨→D2·晨');
    expect(payload.events[0]).not.toHaveProperty('storyTime');
    expect(buildChapterSummaryPrompt(graph, 1, 1)[0].content).not.toContain('storyTimeSpan');
    const overrides = createEmptyManualOverrides(); overrides.floorTimeMarks = { '0:0': { days: 4 } };
    expect(refreshChapterStatuses([chapter], active, deltas, overrides)[0].status).toBe('stale');
  });
});

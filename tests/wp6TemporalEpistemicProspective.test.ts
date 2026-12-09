import { describe, expect, it } from 'vitest';
import { DevLogger } from '../src/core/devLogger';
import { assessActorKnowledge, filterByPerspective } from '../src/core/epistemic';
import { buildEventRedaction, captureLockedSnapshot, collectDeletedEventFloors, collectRedactedEventIds, projectGraph } from '../src/core/ledger';
import { buildProspectiveIndex, scoreProspectiveTriggers } from '../src/core/prospective';
import { prepareRecallCandidates, recall, selectRerankCandidates } from '../src/core/recall';
import { selectDecisionCandidates } from '../src/core/recallDecider';
import { buildStateSlotIndex, describeEventTemporalMeta, projectGraphAsOfFloor, sliceProjectedGraphAsOfFloor } from '../src/core/temporal';
import { encodeWire, estimateTokens } from '../src/core/wireEncoder';
import { createEmptyManualOverrides, type ChapterSummaryNode, type EntityNode, type EventNode, type FloorDelta, type GraphEdge, type ProjectedGraph } from '../src/types/graph';
import type { RecallIntent, RecallRequest, WireEncodeInput } from '../src/types/recall';
import { runMemoGraphBench } from './bench/runner';
import { TASK_CATEGORIES, type BenchMetrics } from './bench/types';

const logger = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 5 });
const entity = (id: string, extra: Partial<EntityNode> = {}): EntityNode => ({
  id, name: id, kind: 'character', firstFloor: 0, lastFloor: 0, aliases: [], summary: '', ...extra,
});
const event = (id: string, floorId: number, extra: Partial<EventNode> = {}): EventNode => ({
  id, floorId, swipeId: 0, actorIds: [], targetIds: [], modality: 'FACT', atom: id, salience: 0.8, verbatimQuotes: [], ...extra,
});
const edge = (id: string, kind: GraphEdge['kind'], fromId: string, toId: string, extra: Partial<GraphEdge> = {}): GraphEdge => ({
  id, kind, fromId, toId, label: kind, sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1, ...extra,
});
const delta = (floorId: number, extra: Partial<FloorDelta> = {}): FloorDelta => ({
  chatId: 'wp6', key: `wp6::${floorId}::${extra.swipeId ?? 0}`, floorId, swipeId: 0, inputHash: 'hash', proseHash: 'prose',
  mvuHash: '', extractedAt: 1000 + floorId, status: 'ok', upsertEntities: [], upsertEvents: [], upsertEdges: [],
  invalidateEdgeIds: [], resolveLoopIds: [], evidenceSpans: [], ...extra,
});
const paths = (end: number) => Array.from({ length: end + 1 }, (_, floorId) => ({ floorId, swipeId: 0 }));
function graph(events: EventNode[], edges: GraphEdge[] = [], entities = [entity('viewer'), entity('keeper')]): ProjectedGraph {
  return { chatId: 'wp6', activeFloorSwipes: paths(Math.max(0, ...events.map(event => event.floorId), ...edges.map(edge => edge.sourceFloor))),
    entities: new Map(entities.map(entity => [entity.id, entity])), events: new Map(events.map(event => [event.id, event])),
    edges: new Map(edges.map(edge => [edge.id, edge])), spans: new Map(), manualOverrides: createEmptyManualOverrides(), floorDeltaStatus: new Map() };
}
const intent = (primary: RecallIntent['primary'], extra: Partial<RecallIntent> = {}): RecallIntent => ({
  primary, kinds: [primary], activeEntityIds: [], explicitEntityIds: [], confidence: 1, ...extra,
});
function request(queryText: string, end: number, extra: Partial<RecallRequest> = {}): RecallRequest {
  const floors = Array.from({ length: end }, (_, i) => i + 1);
  return { queryText, recentTexts: [], truncationPlan: { totalFloors: end + 2, sentFloorIds: [0, end + 1],
    truncatedFloorIds: floors, farTruncatedFloorIds: floors, bridgeFloorIds: [], hiddenFloorIds: [], alwaysKeptFloor0: true },
  budget: { totalTokens: 12000, bridgeRatio: 0.1, graphRatio: 0.7, quoteRatio: 0.2, bridgeMaxFloors: 0 }, ...extra };
}
function chapter(extra: Partial<ChapterSummaryNode> = {}): ChapterSummaryNode {
  return { id: 'chapter', chatId: 'wp6', floorStart: 1, floorEnd: 4, swipeSignature: '', sourceDeltaHash: '', title: '往事',
    summary: '秘密与公开事件', keyEntityIds: ['viewer'], milestoneEventIds: ['secret'], netStateChanges: [], status: 'ok', createdAt: 1, ...extra };
}

describe('round 8 deletion scope and perspective regressions', () => {
  it('uses current hashes for shifted messages without deltas and ignores invalid or superseded deleted delta provenance', () => {
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = ['legacy'];
    overrides.lockedSnapshots!.events.legacy = { ...event('legacy', 1), locked: true };
    const invalid = delta(1, { proseHash: '', upsertEvents: [event('legacy', 1)] });
    const stale = delta(2, { proseHash: 'old', upsertEvents: [event('legacy', 2)] });
    const currentProseHashes = new Map([[0, 'shifted'], [1, 'new'], [2, 'new']]);
    const g = projectGraph('wp6', paths(2), [invalid, stale], overrides, { currentProseHashes });
    expect([...collectDeletedEventFloors(g, [invalid, stale])]).toEqual([]);
    g.manualOverrides.deletedEventRedactions = [{ proseHash: 'shifted', atom: '秘密' }];
    expect([...collectDeletedEventFloors(g, [invalid, stale])]).toEqual([0]);
  });

  it.each([
    { mode: 'projected', edited: false }, { mode: 'projected', edited: true },
    { mode: 'detached', edited: false }, { mode: 'detached', edited: true },
  ] as const)('matches anchored punctuated atoms and merged actor/target sets only on the recorded floor ($mode, edited=$edited)', ({ mode, edited }) => {
    const deleted = event('old', 1, { atom: ' “好。” ', actorIds: ['old-viewer', 'viewer'], targetIds: ['old-box'] });
    const overrides = createEmptyManualOverrides();
    overrides.mergedEntities = { 'old-viewer': 'viewer', 'old-box': 'box' };
    overrides.deletedEventRedactions = [buildEventRedaction(deleted, 'before-edit')];
    const ds = [1, 2].map(floorId => delta(floorId, { proseHash: edited ? 'after-edit' : 'before-edit',
      upsertEntities: [entity('viewer'), entity('keeper'), entity('box', { kind: 'item' }), entity('other', { kind: 'item' })],
      upsertEvents: [
        event(`same-${floorId}`, floorId, { atom: '好', actorIds: ['viewer'], targetIds: ['box'] }),
        event(`actor-${floorId}`, floorId, { atom: '好。', actorIds: ['keeper'], targetIds: ['box'] }),
        event(`target-${floorId}`, floorId, { atom: '好。', actorIds: ['viewer'], targetIds: ['other'] }),
      ] }));
    const g = mode === 'projected' ? projectGraph('wp6', paths(2), ds, overrides)
      : structuredClone(projectGraph('wp6', paths(2), ds));
    if (mode === 'detached') g.manualOverrides = overrides;
    const sliced = sliceProjectedGraphAsOfFloor(g, 2, { preserveDeletions: true });
    expect([...sliced.events.keys()]).toEqual(['actor-1', 'target-1', 'same-2', 'actor-2', 'target-2']);
    expect([...collectDeletedEventFloors(sliced, ds)]).toEqual([1]);
  });

  it('matches floorProseHashes strictly on cloned projected graphs and falls back to deletedEventPaths only when hashless', () => {
    const ds = [delta(1, { proseHash: 'prose', upsertEvents: [event('new-id', 1, { atom: '秘密。' })] })];
    const cloned = structuredClone(projectGraph('wp6', paths(2), ds));
    cloned.manualOverrides.deletedEventPaths = ['1:0'];
    cloned.manualOverrides.deletedEventRedactions = [{ proseHash: 'old-hash', atom: '秘密' }];
    expect(sliceProjectedGraphAsOfFloor(cloned, 1, { preserveDeletions: true }).events.has('new-id')).toBe(true);
    cloned.manualOverrides.deletedEventRedactions = [{ proseHash: 'prose', atom: '秘密' }];
    expect(sliceProjectedGraphAsOfFloor(cloned, 1, { preserveDeletions: true }).events.has('new-id')).toBe(false);
    const manual = structuredClone(cloned);
    delete manual.floorProseHashes;
    manual.manualOverrides.deletedEventRedactions = [{ proseHash: 'old-hash', atom: '秘密' }];
    expect(sliceProjectedGraphAsOfFloor(manual, 1, { preserveDeletions: true }).events.has('new-id')).toBe(false);
  });

  it.each(['delta', 'snapshot', 'anchored', 'unanchored', 'detached'] as const)('filters every deleted secret field and later copies while keeping earlier independent atoms (%s)', mode => {
    const deleted = event('deleted', 1, { actorIds: ['keeper'], atom: '密约摘要', causalNotes: '秘密因果', sceneTag: '密室场景',
      verbatimQuotes: ['秘密原话'], openLoop: { id: 'loop', description: '秘密约定', triggerCondition: '秘密触发', status: 'open' },
      mvuDiffNotes: ['秘密变量'], mvuDiscrepancy: '秘密差异' });
    const fields = ['秘密因果', '密室场景', '秘密原话', '秘密约定', '秘密变量', '秘密差异', '秘密触发', '密约摘要'];
    const earlier = [event('earlier-atom', 0, { atom: '密约摘要', actorIds: ['viewer'] }),
      event('earlier-trigger', 0, { atom: '秘密触发', actorIds: ['viewer'] })];
    const copies = fields.map((atom, index) => event(`copy-${index}`, 2, { atom: `复述${atom}`, actorIds: ['viewer'] }));
    const details = fields.map((detail, index) => edge(`detail-${index}`, 'STATE', 'viewer', 'box', { sourceFloor: 0, validFromFloor: 0, detail }));
    const ds = [delta(0, { upsertEntities: [entity('viewer'), entity('keeper'), entity('box', { kind: 'item' })], upsertEvents: earlier }),
      delta(1, { proseHash: 'secret-prose', upsertEvents: mode === 'delta' ? [{ ...deleted, causalNotes: '未修正因果' }] : [] }),
      delta(2, { upsertEvents: [...copies, event('safe', 2, { actorIds: ['viewer'], atom: '公开送信' })], upsertEdges: details.map(edge => ({ ...edge, sourceFloor: 2 })) })];
    const overrides = createEmptyManualOverrides();
    if (mode === 'delta' || mode === 'snapshot') overrides.deletedEventIds = [deleted.id];
    if (mode === 'delta') overrides.eventPatches[deleted.id] = { causalNotes: '秘密因果' };
    if (mode === 'snapshot') overrides.lockedSnapshots!.events[deleted.id] = { ...deleted, locked: true };
    if (mode === 'anchored' || mode === 'unanchored' || mode === 'detached') {
      const redaction = buildEventRedaction(deleted, 'secret-prose');
      if (mode === 'unanchored') { delete redaction.floorId; delete redaction.swipeId; }
      overrides.deletedEventRedactions = [redaction];
    }
    const projected = projectGraph('wp6', paths(2), ds, overrides);
    const g = mode === 'detached' ? structuredClone(projected) : projected;
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [...g.events.values()], edges: [...g.edges.values()] });
    expect(view.events!.map(event => event.id)).toEqual(['earlier-atom', 'earlier-trigger', 'safe']);
    expect(view.edges).toEqual([]);
  });

  it.each(['anchored', 'unanchored', 'current-hash'] as const)('does not apply future deletion secrets to earlier restricted recall (%s)', mode => {
    const early = event('earlier', 0, { actorIds: ['viewer'], atom: '密约摘要', causalNotes: '未来秘密' });
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventRedactions = [{ atom: '密约摘要', secretTexts: ['未来秘密'],
      ...(mode === 'anchored' ? { floorId: 2, swipeId: 0 } : { proseHash: 'future' }) }];
    const ds = [delta(0, { proseHash: 'early', upsertEntities: [entity('viewer')], upsertEvents: [early] }),
      ...(mode === 'current-hash' ? [] : [delta(2, { proseHash: 'future' })])];
    const g = projectGraph('wp6', paths(2), ds, overrides, { currentProseHashes: new Map([[0, 'early'], [2, 'future']]) });
    const perspective = { mode: 'character' as const, entityIds: ['viewer'] };
    expect(filterByPerspective(g, perspective, { events: [early], asOfFloor: 0 }).events).toEqual([early]);
    const sliced = sliceProjectedGraphAsOfFloor(g, 0, { preserveDeletions: true });
    if (mode === 'anchored') expect(sliced.manualOverrides.deletedEventRedactions).toEqual([]);
    expect(filterByPerspective(sliced, perspective, { events: [...sliced.events.values()] }).events!.map(event => event.id)).toEqual(['earlier']);
  });

  it('keeps cognitive evidence and cached actor knowledge separate for IDs containing U+0000', () => {
    const firstActor = 'a\0b', secondActor = 'a', firstTarget = 'c', secondTarget = 'b\0c';
    const g = graph([event(firstTarget, 1, { actorIds: ['keeper'] }), event(secondTarget, 1, { actorIds: ['keeper'] })],
      [edge('knows-first', 'KNOWS', firstActor, firstTarget), edge('hide-second', 'CONCEALS', 'keeper', secondTarget)],
      [entity(firstActor), entity(secondActor), entity('keeper')]);
    const highlights = filterByPerspective(g, { mode: 'omniscient', entityIds: [firstActor, secondActor] }, {}).epistemicHighlights;
    expect(highlights).toContainEqual({ actorId: firstActor, targetId: firstTarget, status: 'KNOWN' });
    expect(highlights.some(item => item.actorId === secondActor && item.targetId === secondTarget)).toBe(false);
    expect(filterByPerspective(g, { mode: 'character', entityIds: [secondActor] }, { events: [...g.events.values()] }).events).toEqual([]);
  });
});

describe('round 9 redaction provenance, floorProseHashes and actor-scoped perspective regressions', () => {
  it('B5: preserves floorProseHashes across structuredClone to block shifted STATE.detail and isolate future redactions', () => {
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventRedactions = [{ proseHash: 'shifted-hash', atom: '移位密约', secretTexts: ['移位密文'] }];
    const stale = delta(0, { proseHash: '', status: 'stale_edit' });
    const later = delta(2, {
      proseHash: 'later-hash',
      upsertEntities: [entity('viewer'), entity('box', { kind: 'item' })],
      upsertEvents: [event('pub', 2, { actorIds: ['viewer'], atom: '公开送信' })],
      upsertEdges: [edge('leaked-state', 'STATE', 'viewer', 'box', { sourceFloor: 2, validFromFloor: 2, detail: '移位密文' })],
    });
    const projected = projectGraph('wp6', paths(2), [stale, later], overrides, { currentProseHashes: new Map([[0, 'shifted-hash'], [2, 'later-hash']]) });
    const cloned = structuredClone(projected);
    expect(cloned.floorProseHashes?.get(0)).toBe('shifted-hash');
    expect([...collectDeletedEventFloors(cloned, [])]).toEqual([0]);
    const view = filterByPerspective(cloned, { mode: 'character', entityIds: ['viewer'] }, {
      events: [...cloned.events.values()], edges: [...cloned.edges.values()],
    });
    expect(view.edges).toEqual([]);
    expect(view.events!.map(item => item.id)).toEqual(['pub']);

    // Reverse direction: future hashed redaction never leaks onto an earlier unrelated deleted floor after structuredClone
    const earlyOverrides = createEmptyManualOverrides();
    earlyOverrides.deletedEventPaths = ['0:0'];
    earlyOverrides.deletedEventRedactions = [{ proseHash: 'future-hash', atom: '独立事件', secretTexts: ['未来秘密'] }];
    const earlyEvent = event('early-ev', 0, { actorIds: ['viewer'], atom: '独立事件', causalNotes: '未来秘密' });
    const g2 = structuredClone(projectGraph('wp6', paths(2), [
      delta(0, { proseHash: 'early-hash', upsertEntities: [entity('viewer')], upsertEvents: [earlyEvent] }),
      delta(2, { proseHash: 'future-hash' }),
    ], earlyOverrides));
    const sliced = sliceProjectedGraphAsOfFloor(g2, 0, { historical: true, preserveDeletions: true });
    expect([...sliced.floorProseHashes!.keys()]).toEqual([0]);
    expect(sliced.events.has('early-ev')).toBe(true);
    expect(filterByPerspective(sliced, { mode: 'character', entityIds: ['viewer'] }, { events: [...sliced.events.values()] }).events!.map(item => item.id)).toEqual(['early-ev']);
  });

  it('B6 & H1: filters secrets from complete v1 eventPatches and gives lockedSnapshots precedence over delta atoms', () => {
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = ['v1-secret', 'h1-ev'];
    overrides.eventPatches['v1-secret'] = {
      id: 'v1-secret', floorId: 1, swipeId: 0, atom: '旧锁密约', causalNotes: '旧锁秘密原因', locked: true,
    };
    overrides.lockedSnapshots!.events['h1-ev'] = {
      ...event('h1-ev', 1, { actorIds: ['keeper'], atom: '锁定密约B', causalNotes: '锁定原因B' }),
      locked: true,
    };
    const ds = [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper'), entity('box', { kind: 'item' })] }),
      delta(1, { proseHash: 'p1', upsertEvents: [event('h1-ev', 1, { actorIds: ['keeper'], atom: '旧Delta摘要A', causalNotes: '旧原因A' })] }),
      delta(2, {
        upsertEvents: [
          event('copy-v1', 2, { actorIds: ['viewer'], atom: '提及旧锁秘密原因' }),
          event('copy-h1-b', 2, { actorIds: ['viewer'], atom: '提及锁定原因B' }),
          event('safe-h1-a', 2, { actorIds: ['viewer'], atom: '旧原因A不该误拦' }),
        ],
        upsertEdges: [edge('state-v1', 'STATE', 'viewer', 'box', { sourceFloor: 2, validFromFloor: 2, detail: '旧锁密约' })],
      }),
    ];
    const g = projectGraph('wp6', paths(2), ds, overrides);
    for (const target of [g, structuredClone(g)]) {
      const view = filterByPerspective(target, { mode: 'character', entityIds: ['viewer'] }, {
        events: [...target.events.values()], edges: [...target.edges.values()],
      });
      expect(view.events!.map(item => item.id)).toEqual(['safe-h1-a']);
      expect(view.edges).toEqual([]);
    }
  });

  it('H3: empty-string proseHash never matches or falls back to deletedFloors while undefined proseHash remains compatible', () => {
    const g = graph([event('ev1', 1, { actorIds: ['viewer'], atom: '公开事件' })]);
    g.manualOverrides.deletedEventPaths = ['1:0'];
    g.manualOverrides.deletedEventRedactions = [{ proseHash: '', atom: '公开事件', secretTexts: ['公开事件'] }];
    expect([...collectRedactedEventIds(g, [], new Set([1]))]).toEqual([]);
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [...g.events.values()] }).events!.map(item => item.id)).toEqual(['ev1']);
    g.manualOverrides.deletedEventRedactions = [{ atom: '公开事件' }];
    expect([...collectRedactedEventIds(g, [], new Set([1]))]).toEqual(['ev1']);
  });

  it('H4: matches redacted events across merged and deleted entities in historical slices while keeping scoped mergedEntities empty', () => {
    const overrides = createEmptyManualOverrides();
    overrides.mergedEntities = { 'old-actor': 'canon-actor', 'old-target': 'canon-target', 'old-gone': 'gone' };
    overrides.deletedEntityIds = ['gone'];
    overrides.deletedEventRedactions = [
      buildEventRedaction(event('orig', 1, { atom: '密约', actorIds: ['old-actor', 'old-gone'], targetIds: ['old-target'] }), 'p1'),
    ];
    const ds = [
      delta(1, {
        proseHash: 'p1',
        upsertEntities: [entity('old-actor'), entity('canon-actor'), entity('old-gone'), entity('gone'), entity('old-target', { kind: 'item' }), entity('canon-target', { kind: 'item' })],
        upsertEvents: [
          event('reextracted', 1, { atom: '密约', actorIds: ['canon-actor'], targetIds: ['canon-target'] }),
          event('unrelated', 1, { atom: '密约', actorIds: ['keeper'], targetIds: ['canon-target'] }),
        ],
      }),
      delta(2, { proseHash: 'p2', upsertEntities: [entity('keeper')] }),
    ];
    const projected = projectGraph('wp6', paths(2), ds, overrides);
    expect([...projected.events.keys()]).toEqual(['unrelated']);

    const historical = projectGraphAsOfFloor('wp6', paths(2), ds, 1, overrides, { historical: true, preserveDeletions: true });
    expect(historical.manualOverrides.mergedEntities).toEqual({});
    expect([...historical.events.keys()]).toEqual(['unrelated']);

    const detached = structuredClone(projectGraph('wp6', paths(2), ds));
    detached.manualOverrides = structuredClone(overrides);
    const detachedSlice = sliceProjectedGraphAsOfFloor(detached, 1, { historical: true, preserveDeletions: true });
    expect(detachedSlice.manualOverrides.mergedEntities).toEqual({});
    expect([...detachedSlice.events.keys()]).toEqual(['unrelated']);
  });

  it('H5: allows independent exact-atom events by a different actor while blocking restatements, causalNotes, same-actor repeats and STATE.detail', () => {
    const overrides = createEmptyManualOverrides();
    overrides.mergedEntities = { 'old-viewer': 'viewer' };
    overrides.deletedEventRedactions = [
      buildEventRedaction(event('del-keeper', 1, { actorIds: ['keeper'], atom: '好。' }), 'p1'),
      buildEventRedaction(event('del-viewer', 1, { actorIds: ['old-viewer'], atom: '暗号。' }), 'p1'),
    ];
    const ds = [
      delta(1, {
        proseHash: 'p1',
        upsertEntities: [entity('viewer'), entity('old-viewer'), entity('keeper'), entity('box', { kind: 'item' })],
        upsertEvents: [
          event('viewer-ok-f1', 1, { actorIds: ['viewer'], atom: '好。', verbatimQuotes: ['同楼原话应清空'] }),
        ],
      }),
      delta(2, {
        proseHash: 'p2',
        upsertEvents: [
          event('viewer-ok-f2', 2, { actorIds: ['viewer'], atom: '好。' }),
          event('viewer-ok-f2-punct', 2, { actorIds: ['viewer'], atom: '“好”' }),
          event('viewer-restate', 2, { actorIds: ['viewer'], atom: '听说好。的约定' }),
          event('viewer-causal', 2, { actorIds: ['viewer'], atom: '普通话', causalNotes: '好。' }),
          event('viewer-same-actor', 2, { actorIds: ['viewer'], atom: '暗号。' }),
        ],
        upsertEdges: [
          edge('state-detail', 'STATE', 'viewer', 'box', { sourceFloor: 2, validFromFloor: 2, detail: '好。' }),
        ],
      }),
    ];
    const g = projectGraph('wp6', paths(2), ds, overrides);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, {
      events: [...g.events.values()], edges: [...g.edges.values()],
    });
    expect(view.events!.map(item => item.id)).toEqual(['viewer-ok-f1', 'viewer-ok-f2', 'viewer-ok-f2-punct']);
    expect(view.events![0].verbatimQuotes).toEqual([]);
    expect(view.edges).toEqual([]);
  });
});

describe('mixed evidence and normalized secret boundaries', () => {
  it('redacts quotes on visible events sharing a secret floor before Rerank without mutating the source', () => {
    const publicEvent = event('public', 1, { actorIds: ['viewer'], atom: '林辞公开送信', verbatimQuotes: ['第二辆马车北上'] });
    const otherEvent = event('other-public', 2, { actorIds: ['viewer'], atom: '林辞公开回程', verbatimQuotes: ['明日回程'] });
    const g = graph([publicEvent, otherEvent, event('secret', 1, { actorIds: ['keeper'], atom: '另队沿北线离城' })]);
    const perspective = { mode: 'character' as const, entityIds: ['viewer'] };
    const view = filterByPerspective(g, perspective, {
      events: [publicEvent, otherEvent], bridgeEvents: [publicEvent], recalledEvents: [publicEvent],
    });
    expect(view.events![0]).toMatchObject({ id: 'public', verbatimQuotes: [] });
    expect(view.events![0]).not.toBe(publicEvent);
    expect(view.events![1].verbatimQuotes).toEqual(['明日回程']);
    expect(view.bridgeEvents![0].verbatimQuotes).toEqual([]);
    expect(view.recalledEvents![0].verbatimQuotes).toEqual([]);
    const req = request('林辞公开送信', 2, { nextOptions: { perspective } });
    const prepared = prepareRecallCandidates(g, req);
    const documents = selectRerankCandidates(g, req, prepared);
    expect(documents.map(document => document.id)).toContain('public');
    expect(JSON.stringify(documents)).not.toContain('第二辆马车北上');
    expect(recall(g, req, logger, prepared).wireText).not.toContain('第二辆马车北上');
    expect(publicEvent.verbatimQuotes).toEqual(['第二辆马车北上']);
  });

  it.each(['Weiß', 'weiß', 'WEISS', 'WEIẞ', 'ＷＥＩＳＳ'])('folds Unicode hidden aliases consistently in events, spans, quotes and chapters: %s', secret => {
    const g = graph([event('public', 1, { actorIds: ['viewer'], atom: '公开送信' }),
      event('copy', 2, { actorIds: ['viewer'], atom: `记录${secret}` })],
    [edge('hide', 'CONCEALS', 'keeper', 'hidden-item')],
    [entity('viewer'), entity('keeper'), entity('hidden-item', { kind: 'item', name: '密印', aliases: ['Weiß'] })]);
    g.spans.set('copy', { id: 'copy', floorId: 1, swipeId: 0, role: 'assistant', speaker: secret,
      text: '公开送信', entityIds: [], eventIds: ['public'] });
    const req = request('公开送信', 2, { chapters: [chapter({ summary: `公开送信${secret}`, milestoneEventIds: [] })],
      nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.events.keys()]).toEqual(['public']);
    expect(prepared.spans.size).toBe(0);
    expect(prepared.chapters).toEqual([]);
    for (const text of [JSON.stringify(selectRerankCandidates(g, req, prepared)), recall(g, req, logger, prepared).wireText]) {
      expect(text).not.toContain(secret);
    }
    expect(filterByPerspective(g, req.nextOptions!.perspective, {
      verbatimQuotes: [{ floorId: 1, speaker: secret, text: '公开送信' }],
    }).verbatimQuotes).toEqual([]);
  });

  it('folds Greek final sigma in hidden names followed by possessive letters across Rerank and Wire', () => {
    const g = graph([event('public', 1, { actorIds: ['viewer'], atom: '公开送信' }),
      event('copy', 2, { actorIds: ['viewer'], atom: 'Found Νίκος’s letter' })],
    [edge('hide', 'CONCEALS', 'keeper', 'hidden-item')],
    [entity('viewer'), entity('keeper'), entity('hidden-item', { kind: 'item', name: 'Νίκος' })]);
    const req = request('公开送信 letter', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.events.keys()]).toEqual(['public']);
    expect(JSON.stringify(selectRerankCandidates(g, req, prepared))).not.toContain('Νίκος');
    expect(recall(g, req, logger, prepared).wireText).not.toContain('Νίκος');
  });

  it('keeps a deleted secret floor clock and STATE detail out of restricted Wire', () => {
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = ['legacy-date'];
    overrides.floorTimeMarks = { '1:0': { anchor: '冬历十八日' } };
    const d = delta(1, { proseHash: 'mixed-floor', upsertEntities: [entity('viewer'), entity('keeper'), entity('box', { kind: 'item' })],
      upsertEvents: [event('public', 1, { actorIds: ['viewer'], atom: '林辞公开送信' }),
        event('legacy-date', 1, { actorIds: ['keeper'], atom: '密约日期' })],
      upsertEdges: [edge('dated-state', 'STATE', 'viewer', 'box', { label: '保管', detail: '冬历十八日' })] });
    const g = projectGraph('wp6', paths(3), [d], overrides);
    expect(g.timeline!.currentAnchor).toBe('D1=冬历十八日');
    expect(g.edges.has('dated-state')).toBe(true);
    const req = request('公开送信 保管', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.filtered.edges.keys()]).not.toContain('dated-state');
    const snapshot = recall(g, req, logger, prepared);
    expect(snapshot.wireText).toContain('林辞公开送信');
    expect(snapshot.wireText).not.toMatch(/冬历十八日|dated-state/);
    const view = filterByPerspective(g, req.nextOptions!.perspective, { events: [...g.events.values()], edges: [...g.edges.values()], timeline: g.timeline });
    expect(view.timeline!.currentAnchor).toBeUndefined();
    expect(view.timeline!.floorClocks.get(1)!.mark!.anchor).toBeUndefined();
  });

  it('scopes redactions by active prose hash and normalized atom while preserving direct historical replay', () => {
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = ['legacy-date'];
    overrides.deletedEventRedactions = [{ proseHash: 'same-prose', atom: '  Secret　DATE ' }];
    const early = delta(1, { proseHash: 'same-prose', upsertEntities: [entity('viewer')],
      upsertEvents: [event('new-id', 1, { atom: 'secret date', actorIds: ['viewer'] }), event('public', 1, { atom: '公开送信', actorIds: ['viewer'] })],
      evidenceSpans: [{ id: 'mixed-span', floorId: 1, swipeId: 0, role: 'assistant', speaker: '', text: 'secret date 公开送信', entityIds: ['viewer'], eventIds: ['public'] }] });
    const g = projectGraph('wp6', paths(3), [early], overrides);
    expect([...g.events.keys()]).toEqual(['public']);
    expect(g.spans.size).toBe(0);
    const sliced = sliceProjectedGraphAsOfFloor(g, 1, { historical: true, preserveDeletions: true });
    expect([...sliced.events.keys()]).toEqual(['public']);
    expect(sliced.manualOverrides.deletedEventRedactions).toEqual(overrides.deletedEventRedactions);
    const replayed = sliceProjectedGraphAsOfFloor(g, 1);
    expect(replayed.events.has('new-id')).toBe(true);
    expect(replayed.manualOverrides).not.toHaveProperty('deletedEventRedactions');
    const other = projectGraph('wp6', paths(3), [{ ...early, proseHash: 'different-prose' }], overrides);
    expect(other.events.has('new-id')).toBe(true);
    expect(other.spans.size).toBe(1);
    const detached = structuredClone(other);
    detached.manualOverrides.deletedEventPaths = ['1:0'];
    detached.manualOverrides.deletedEventRedactions = [{ atom: 'SECRET DATE' }];
    expect(sliceProjectedGraphAsOfFloor(detached, 1, { preserveDeletions: true }).events.has('new-id')).toBe(false);
  });

  it.each(['source', 'detached', 'detached-deleted'] as const)('preserves manual deletions during historical recall (%s)', mode => {
    const deletedId = 'EV_1_0_deleted';
    const early = delta(1, { upsertEntities: [entity('viewer'), entity('removed')],
      upsertEvents: [event('public', 1, { actorIds: ['viewer'], atom: '林辞公开送信' }), event(deletedId, 1, { atom: '第二辆马车北上' })],
      upsertEdges: [edge('removed-edge', 'STATE', 'viewer', 'public')],
      evidenceSpans: [{ id: 'SP_1_0_0', floorId: 1, swipeId: 0, role: 'assistant', speaker: '',
        text: '林辞公开送信。第二辆马车北上。', entityIds: ['viewer'], eventIds: ['public'] }],
    });
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = [deletedId]; overrides.deletedEntityIds = ['removed']; overrides.deletedEdgeIds = ['removed-edge'];
    const g = mode !== 'source' ? structuredClone(projectGraph('wp6', paths(3), [early, delta(3)]))
      : projectGraph('wp6', paths(3), [early, delta(3)], overrides);
    if (mode !== 'source') g.manualOverrides = overrides;
    if (mode === 'detached-deleted') g.events.delete(deletedId);
    const sliced = sliceProjectedGraphAsOfFloor(g, 1, { historical: true, preserveDeletions: true });
    expect(sliced.events.has(deletedId)).toBe(false);
    expect(sliced.entities.has('removed')).toBe(false);
    expect(sliced.edges.has('removed-edge')).toBe(false);
    expect(sliced.spans.size).toBe(0);
    const req = request('截至第1楼回忆林辞公开送信', 2);
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.events.keys()]).toEqual(['public']);
    expect(prepared.spans.size).toBe(0);
    expect(JSON.stringify(selectRerankCandidates(g, req, prepared))).not.toContain('第二辆马车北上');
    const snapshot = recall(g, req, logger, prepared);
    expect(snapshot.wireText).toContain('林辞公开送信');
    expect(snapshot.wireText).not.toContain('第二辆马车北上');
  });

  it.each(['delta', 'event-id', 'recorded-path'] as const)('redacts all floor quotes and spans for current and historical recall using %s provenance', source => {
    const deletedId = source === 'event-id' ? 'EV_1_0_deleted' : 'legacy-north';
    const publicEvent = event('public', 1, { actorIds: ['viewer'], atom: '林辞公开送信', verbatimQuotes: ['第二辆马车北上'] });
    const early = delta(1, { upsertEntities: [entity('viewer')],
      upsertEvents: [publicEvent, ...(source === 'delta' ? [event(deletedId, 1, { atom: '第二辆马车北上' })] : [])],
      evidenceSpans: [{ id: 'SP_1_0_0', floorId: 1, swipeId: 0, role: 'assistant', speaker: '',
        text: '林辞公开送信，第二辆马车北上', entityIds: ['viewer'], eventIds: ['public'] }],
    });
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = [deletedId];
    if (source === 'recorded-path') overrides.deletedEventPaths = ['1:0', '3:0'];
    const g = projectGraph('wp6', paths(3), [early, delta(3)], overrides);
    expect(g.spans.size).toBe(0);
    expect(g.events.get('public')!.verbatimQuotes).toEqual([]);
    for (const projected of [g, structuredClone(g)]) {
      for (const historical of [false, true]) {
        const sliced = sliceProjectedGraphAsOfFloor(projected, 1, { historical, preserveDeletions: true });
        expect(sliced.spans.size).toBe(0);
        expect(sliced.events.get('public')!.verbatimQuotes).toEqual([]);
        if (source === 'recorded-path') expect(sliced.manualOverrides.deletedEventPaths).toEqual(['1:0']);
      }
      for (const perspective of [undefined, { mode: 'character' as const, entityIds: ['viewer'] }]) {
        const req = request('截至第1楼回忆林辞公开送信', 2, { nextOptions: { perspective } });
        const prepared = prepareRecallCandidates(projected, req);
        expect(JSON.stringify(selectRerankCandidates(projected, req, prepared))).not.toContain('第二辆马车北上');
        const snapshot = recall(projected, req, logger, prepared);
        expect(snapshot.wireText).toContain('林辞公开送信');
        expect(snapshot.wireText).not.toContain('第二辆马车北上');
      }
    }
    expect(publicEvent.verbatimQuotes).toEqual(['第二辆马车北上']);
    const replayed = sliceProjectedGraphAsOfFloor(g, 1);
    expect(replayed.events.get('public')!.verbatimQuotes).toEqual(['第二辆马车北上']);
    expect(replayed.spans.size).toBe(1);
    expect(replayed.manualOverrides).not.toHaveProperty('deletedEventPaths');
    const otherSwipe = projectGraph('wp6', [{ floorId: 1, swipeId: 1 }], [{ ...early, key: 'wp6::1::1', swipeId: 1,
      upsertEvents: [{ ...publicEvent, swipeId: 1 }], evidenceSpans: [{ ...early.evidenceSpans[0], swipeId: 1 }] }], overrides);
    expect(otherSwipe.events.get('public')!.verbatimQuotes).toEqual(['第二辆马车北上']);
    expect(otherSwipe.spans.size).toBe(1);
  });

  it('preserves transitive merged-source deletions in historical recall while keeping direct replay semantics', () => {
    const early = delta(1, { upsertEntities: [entity('linci', { name: '林辞' }), entity('nanzhi', { name: '南枝' }), entity('alias', { name: '南枝旧名' })],
      upsertEvents: [event('public', 1, { atom: '公开送信' })] });
    const overrides = createEmptyManualOverrides();
    overrides.mergedEntities = { alias: 'nanzhi', nanzhi: 'linci' };
    overrides.deletedEntityIds = ['linci'];
    const g = projectGraph('wp6', paths(3), [early, delta(3)], overrides);
    for (const projected of [g, structuredClone(g)]) {
      const sliced = sliceProjectedGraphAsOfFloor(projected, 1, { historical: true, preserveDeletions: true });
      expect([...sliced.entities.keys()]).toEqual([]);
      expect(sliced.manualOverrides.deletedEntityIds).toEqual(['linci', 'alias', 'nanzhi']);
      expect(sliced.manualOverrides.mergedEntities).toEqual({});
      const req = request('截至第1楼回忆公开送信', 2);
      expect([...prepareRecallCandidates(projected, req).entities.values()]).toEqual([]);
      expect(recall(projected, req, logger).wireText).not.toContain('南枝');
    }
    const replayed = sliceProjectedGraphAsOfFloor(g, 1);
    expect([...replayed.entities.values()].map(node => node.name)).toEqual(['林辞', '南枝', '南枝旧名']);
    expect(overrides.deletedEntityIds).toEqual(['linci']);
  });

  it('rejects a floor-2 span referencing a floor-1 event for an exact floor-2 range before every recall output', () => {
    const g = graph([
      event('event-1', 1, { actorIds: ['viewer'], atom: '旧口令松柏' }),
      event('event-2', 2, { actorIds: ['viewer'], atom: '公开踏青' }),
    ]);
    for (const [id, text, eventIds] of [
      ['mixed', '公开踏青，旧口令松柏', ['event-1', 'event-2']],
      ['inside', '公开踏青原文', ['event-2']],
    ] as const) g.spans.set(id, { id, floorId: 2, swipeId: 0, role: 'assistant', speaker: '', text, entityIds: ['viewer'], eventIds: [...eventIds] });
    const req = request('第2楼到第2楼回忆公开踏青', 2);
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.events.keys()]).toEqual(['event-2']);
    expect([...prepared.spans.keys()]).toEqual(['inside']);
    expect(prepared.excludedItems).toContainEqual({ id: 'mixed', nodeType: 'span', reason: 'before fromFloor 2' });
    expect(JSON.stringify(selectRerankCandidates(g, req, prepared))).not.toContain('旧口令');
    expect(selectDecisionCandidates(g, req, prepared).events.map(event => event.id)).toEqual(['event-2']);
    const snapshot = recall(g, req, logger, prepared);
    expect(snapshot.wireText).toContain('公开踏青');
    expect(snapshot.wireText).not.toContain('旧口令');
    expect(snapshot.activatedSpanIds).not.toContain('mixed');
  });

  it.each(['nightingale', 'NIGHTINGALE', 'ＮＩＧＨＴＩＮＧＡＬＥ'])('normalizes hidden aliases, triggers, and speaker text: %s', secret => {
    const g = graph([
      event('public', 1, { actorIds: ['viewer'], atom: '公开踏青' }),
      event('secret', 2, { actorIds: ['keeper'], atom: '另队沿北线离城',
        openLoop: { id: 'hidden-loop', description: '秘密任务', triggerCondition: 'Nightingale', status: 'open' } }),
      event('copied-trigger', 3, { actorIds: ['viewer'], atom: `记录${secret}` }),
    ], [edge('hide', 'CONCEALS', 'keeper', 'hidden-item')],
    [entity('viewer'), entity('keeper'), entity('hidden-item', { kind: 'item', name: '密印', aliases: ['Nightingale'] })]);
    const spans = [
      { id: 'text-copy', floorId: 4, swipeId: 0, role: 'assistant' as const, speaker: '', text: `旁注${secret}`, entityIds: [], eventIds: ['public'] },
      { id: 'speaker-copy', floorId: 4, swipeId: 0, role: 'assistant' as const, speaker: secret, text: '普通话语', entityIds: [], eventIds: ['public'] },
    ];
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, {
      events: [...g.events.values()], spans, verbatimQuotes: [{ floorId: 4, speaker: secret, text: '普通话语' }],
    });
    expect(view.events!.map(event => event.id)).toEqual(['public']);
    expect(view.spans).toEqual([]);
    expect(view.verbatimQuotes).toEqual([]);
    g.edges.delete('hide');
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [...g.events.values()] })
      .events!.map(event => event.id)).toEqual(['public']);
  });
});

describe('WP6 temporal projection and exclusive state slots', () => {
  function transfers() {
    const people = ['A', 'B', 'C', 'D', 'E', 'F'].map(id => entity(id));
    const deltas = [delta(0, { upsertEntities: [...people, entity('relic', { kind: 'item', name: '玉玺' })] })];
    for (let floor = 1; floor <= 6; floor++) deltas.push(delta(floor, {
      upsertEvents: [event(`handover${floor}`, floor, { atom: `玉玺转手给${people[floor - 1].id}`, actorIds: [people[floor - 1].id], targetIds: ['relic'] })],
      upsertEdges: [edge(`owner${floor}`, 'STATE', 'relic', people[floor - 1].id, { label: '归属', sourceFloor: floor, validFromFloor: floor })],
      invalidateEdgeIds: floor > 1 ? [{ edgeId: `owner${floor - 1}`, invalidAtFloor: floor }] : [],
    }));
    return { deltas, projected: projectGraph('wp6', paths(6), deltas) };
  }
  it('returns current ownership and the complete ordered [from,until) A→B→C→D→E→F chain', () => {
    const { projected } = transfers();
    const index = buildStateSlotIndex(projected);
    expect(index.getCurrentStates('relic', 'holder').map(state => state.valueId)).toEqual(['F']);
    expect(index.getStatesAtFloor('relic', 2).map(state => state.valueId)).toEqual(['B']);
    expect(index.getStateHistory('relic').map(state => [state.valueId, state.validFromFloor, state.invalidAtFloor])).toEqual([
      ['A', 1, 2], ['B', 2, 3], ['C', 3, 4], ['D', 4, 5], ['E', 5, 6], ['F', 6, undefined],
    ]);
    const past = sliceProjectedGraphAsOfFloor(projected, 2);
    expect(buildStateSlotIndex(past).getCurrentStates('relic').map(state => state.valueId)).toEqual(['B']);
    expect(past.edges.get('owner2')!.invalidAtFloor).toBeUndefined();
    expect(past.events.has('handover3')).toBe(false);
  });
  it('infers exclusive evolution in the derived index without rewriting facts; protects multi-value relations and scopes', () => {
    const g = graph([], [
      edge('h1', 'STATE', 'A', 'relic', { label: '持有', validFromFloor: 1 }),
      edge('h2', 'STATE', 'B', 'relic', { label: '持有', validFromFloor: 2 }),
      edge('skill1', 'STATE', 'A', 'B', { label: '掌握技能' }),
      edge('skill2', 'STATE', 'A', 'C', { label: '掌握技能' }),
      edge('identity1', 'STATE', 'A', 'B', { label: '身份' }),
      edge('identity2', 'STATE', 'A', 'C', { label: '身份' }),
      edge('left', 'STATE', 'A', 'B', { label: '健康(scope: left)' }),
      edge('right', 'STATE', 'A', 'C', { label: '健康(scope: right)' }),
    ], ['A', 'B', 'C'].map(id => entity(id)).concat(entity('relic', { kind: 'item' })));
    const index = buildStateSlotIndex(g);
    expect(index.getStateHistory('relic').map(state => state.valueId)).toEqual(['A', 'B']);
    expect(index.getStateHistory('relic')[0].invalidAtFloor).toBe(2);
    expect(g.edges.get('h1')!.invalidAtFloor).toBeUndefined();
    expect(index.getStateHistory('A').map(state => state.scope).sort()).toEqual(['left', 'right']);
    expect(index.getCurrentStates('A', 'health')).toHaveLength(2);
    expect(index.getStateHistory('A').some(state => state.edge.id.startsWith('skill'))).toBe(false);
  });
  it('keeps all historical STATE edges for history, retaining the 3-edge cap for ordinary queries and the ablation', () => {
    const { projected } = transfers();
    const base = request('玉玺归属转手历史', 6, { activeEntityAnchors: [{ entityId: 'relic', weight: 1 }] });
    for (const historical of [true, false]) {
      const req = { ...base, nextOptions: { intent: intent(historical ? 'history' : 'state') } };
      const prepared = prepareRecallCandidates(projected, req);
      expect(prepared.edgesByNode.get('relic')!.filter(edge => edge.invalidAtFloor !== undefined)).toHaveLength(historical ? 5 : 3);
      if (historical) expect(recall(projected, req, logger, prepared).activatedEdgeIds).toEqual(expect.arrayContaining(Array.from({ length: 6 }, (_, i) => `owner${i + 1}`)));
    }
    expect(prepareRecallCandidates(projected, { ...base, nextOptions: { intent: intent('history'), useTemporal: false } }).edgesByNode.get('relic')!.filter(edge => edge.invalidAtFloor !== undefined)).toHaveLength(3);
  });
  it('does not carry future aliases, summaries, deletions, merges, patches, lock snapshots or timeline marks into a prefix', () => {
    const early = delta(1, { upsertEntities: [entity('old', { name: '旧名', firstFloor: 1, lastFloor: 1, summary: '旧摘要' }), entity('other', { firstFloor: 1, lastFloor: 1 })],
      upsertEvents: [event('past', 1), event('loop', 1, { openLoop: { id: 'loop-id', description: '约定', triggerCondition: '返回', status: 'open' } })],
      upsertEdges: [edge('state', 'STATE', 'old', 'past')] });
    const future = delta(5, { upsertEntities: [entity('old', { name: '新名', firstFloor: 1, lastFloor: 5, aliases: ['未来别名'], summary: '未来摘要' })],
      timeMark: { anchor: '未来庆典', days: 20 }, invalidateEdgeIds: [{ edgeId: 'state', invalidAtFloor: 5 }],
      resolveLoopIds: [{ eventId: 'loop', status: 'resolved', resolvedAtFloor: 5 }] });
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = ['past']; overrides.deletedEntityIds = ['other']; overrides.deletedEdgeIds = ['state'];
    overrides.mergedEntities.other = 'old';
    overrides.entityPatches.old = { aliases: ['人工未来别名'], summary: '人工未来摘要', lastFloor: 5 };
    overrides.eventPatches.past = { atom: '未来补丁', floorId: 5 };
    overrides.edgePatches.state = { sourceFloor: 5, label: '未来状态' };
    overrides.floorTimeMarks = { '5:0': { anchor: '人工未来时间' } };
    overrides.lockedSnapshots!.entities.old = { ...future.upsertEntities[0], locked: true };
    const projected = projectGraphAsOfFloor('wp6', paths(5), [early, future], 2, overrides);
    expect(projected.entities.get('old')).toMatchObject({ name: '旧名', aliases: [], summary: '旧摘要' });
    expect(projected.entities.has('other')).toBe(true);
    expect(projected.events.get('past')!.atom).toBe('past');
    expect(projected.edges.get('state')!.invalidAtFloor).toBeUndefined();
    expect(projected.events.get('loop')!.openLoop!.status).toBe('open');
    expect(projected.timeline!.active).toBe(false);
    expect(JSON.stringify([...projected.entities.values()])).not.toContain('未来');
    const full = projectGraph('wp6', paths(5), [early, future], overrides);
    expect(sliceProjectedGraphAsOfFloor(full, 2).events.has('past')).toBe(true);
    expect(sliceProjectedGraphAsOfFloor(sliceProjectedGraphAsOfFloor(full, 4), 2).entities.get('old')!.name).toBe('旧名');
  });
  it('conservatively slices a detached projection, rolling back invalidations, loops and current timeline anchors', () => {
    const deltas = [
      delta(1, { upsertEntities: [entity('viewer', { lastFloor: 1 })], timeMark: { anchor: '旧时', slot: '晨' },
        upsertEvents: [event('promise', 1, { openLoop: { id: 'p', description: '承诺', triggerCondition: '到场', status: 'open' } })],
        upsertEdges: [edge('e', 'STATE', 'viewer', 'promise')] }),
      delta(4, { upsertEntities: [entity('viewer', { lastFloor: 4, aliases: ['secret alias'], summary: 'future summary' })],
        timeMark: { days: 2, anchor: '未来' }, upsertEvents: [event('future', 4)],
        invalidateEdgeIds: [{ edgeId: 'e', invalidAtFloor: 4 }], resolveLoopIds: [{ eventId: 'promise', status: 'broken', resolvedAtFloor: 4 }] }),
    ];
    const detached = structuredClone(projectGraph('wp6', paths(4), deltas));
    const past = sliceProjectedGraphAsOfFloor(detached, 2);
    expect(past.entities.get('viewer')).toMatchObject({ aliases: [], summary: '', lastFloor: 2 });
    expect(past.edges.get('e')!.invalidAtFloor).toBeUndefined();
    expect(past.events.get('promise')!.openLoop).toMatchObject({ status: 'open' });
    expect(past.timeline!.currentAnchor).toBe('D1=旧时');
    expect(past.timeline!.currentClock).toBe('D1·晨');
    expect(past.timeline!.milestones.map(clock => clock.floorId)).toEqual([1]);
    expect(past.events.has('future')).toBe(false);
    expect(() => sliceProjectedGraphAsOfFloor(detached, -1)).toThrow(RangeError);
    const blocked = projectGraph('wp6', paths(3), [delta(1, { timeMark: { slot: '晨' } }), delta(2, { proseHash: '' }), delta(3)]);
    expect(sliceProjectedGraphAsOfFloor(structuredClone(blocked), 2).timeline!.floorClocks.has(2)).toBe(false);
  });
  it('respects active swipes, stale text, entity-only floors and floor-scoped manual corrections', () => {
    const old = delta(1, { upsertEntities: [entity('viewer', { lastFloor: 1 })], upsertEvents: [event('swipe0', 1)] });
    const alternate = delta(1, { swipeId: 1, upsertEntities: [entity('viewer', { lastFloor: 1 })], upsertEvents: [event('swipe1', 1, { swipeId: 1 })] });
    const overrides = createEmptyManualOverrides();
    overrides.eventPatches.swipe1 = { floorId: 1, swipeId: 1, atom: '人工修正' };
    const active = [{ floorId: 1, swipeId: 1 }, { floorId: 3, swipeId: 0 }];
    const deltas = [old, alternate, delta(3)];
    const g = projectGraphAsOfFloor('wp6', active, deltas, 2, overrides);
    expect([...g.events.keys()]).toEqual(['swipe1']);
    expect(g.events.get('swipe1')!.atom).toBe('人工修正');
    overrides.lockedSnapshots!.events.swipe0 = captureLockedSnapshot('events', old.upsertEvents[0], [{ floorId: 1, swipeId: 0 }], deltas);
    expect(projectGraphAsOfFloor('wp6', active, deltas, 2, overrides).events.has('swipe0')).toBe(false);
    expect(projectGraphAsOfFloor('wp6', active, deltas, 2, overrides, { currentProseHashes: new Map([[1, 'changed']]) }).events.size).toBe(0);
    expect(projectGraphAsOfFloor('wp6', active, deltas, 2, overrides, { entityOnlyFloors: new Set([1]) }).events.size).toBe(0);
  });
  it('redacts unscoped manual text when detached projections have no earlier version to restore', () => {
    const overrides = createEmptyManualOverrides();
    overrides.entityPatches.viewer = { aliases: ['未来别名'], summary: '未来摘要' };
    overrides.eventPatches.earlier = { atom: '未来改写的事件' };
    overrides.edgePatches.state = { label: '未来改写的状态' };
    const projected = projectGraph('wp6', paths(5), [
      delta(1, { upsertEntities: [entity('viewer'), entity('keeper')], upsertEvents: [event('earlier', 1)],
        upsertEdges: [edge('state', 'STATE', 'viewer', 'keeper')] }), delta(5),
    ], overrides);
    const past = sliceProjectedGraphAsOfFloor(structuredClone(projected), 2);
    expect(past.entities.get('viewer')).toMatchObject({ aliases: [], summary: '' });
    expect(past.events.has('earlier')).toBe(false);
    expect(past.edges.has('state')).toBe(false);
    expect(sliceProjectedGraphAsOfFloor(projected, 2).events.get('earlier')!.atom).toBe('earlier');
  });
  it('separates flashback story time, narration floor, knowledge acquisition and technical extraction time', () => {
    const deltas = [
      delta(1, { timeMark: { anchor: '现在', days: 4 }, upsertEntities: [entity('viewer')] }),
      delta(5, { timeMark: { jump: '十年前的倒叙', anchor: '往事', slot: '夜' }, upsertEvents: [event('flashback', 5)], extractedAt: 987654321 }),
      delta(8, { upsertEdges: [edge('learn', 'KNOWS', 'viewer', 'flashback', { sourceFloor: 8, validFromFloor: 8 })] }),
    ];
    const projected = projectGraph('wp6', paths(8), deltas);
    const meta = describeEventTemporalMeta(projected.events.get('flashback')!, projected, projected.edges.values(), deltas);
    expect(meta.recordedAtFloor).toBe(5);
    expect(meta.extractedAt).toBe(987654321);
    expect(meta.storyTime).toMatchObject({ phase: 2, day: 1, slot: '夜', anchor: '往事' });
    expect(meta.knowledgeAcquisitions).toEqual([{ actorId: 'viewer', acquiredAtFloor: 8, evidenceEdgeId: 'learn' }]);
    expect(assessActorKnowledge(projected, 'viewer', 'flashback', { asOfFloor: 7 }).status).toBe('UNKNOWN');
  });
  it('applies explicit and intent cutoffs before retrieval and records time exclusions', () => {
    const deltas = [delta(1, { upsertEntities: [entity('viewer')], upsertEvents: [event('past', 1, { atom: '旧事' })] }),
      delta(5, { upsertEvents: [event('future', 5, { atom: '未来密码', actorIds: ['viewer'] })] })];
    const g = projectGraph('wp6', paths(5), deltas);
    for (const options of [{ asOfFloor: 2 }, { intent: intent('history', { timeConstraint: { asOfFloor: 2, historical: true } }) }]) {
      const req = request('未来密码与旧事', 5, { nextOptions: options, chapters: [chapter({ floorEnd: 5 })] });
      const prepared = prepareRecallCandidates(g, req);
      expect(prepared.events.has('future')).toBe(false);
      expect(selectRerankCandidates(g, req, prepared).some(item => item.id === 'future')).toBe(false);
      const snap = recall(g, req, logger, prepared);
      expect(snap.wireText).not.toContain('未来密码');
      expect(snap.excludedItems).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'future', nodeType: 'event' }), expect.objectContaining({ id: 'chapter', nodeType: 'chapter' })]));
    }
  });
  it('enforces both floor-range bounds before retrieval, keeps entity dependencies and records every excluded node type', () => {
    const g = graph([event('before', 1, { actorIds: ['viewer'] }), event('inside', 2, { actorIds: ['viewer'] }),
      event('later', 4, { actorIds: ['viewer'] })], [edge('before-edge', 'STATE', 'viewer', 'keeper')]);
    g.spans.set('before-span', { id: 'before-span', floorId: 1, swipeId: 0, role: 'assistant', speaker: '', text: '早期切片', eventIds: ['before'], entityIds: ['viewer'] });
    const chapters = [chapter({ id: 'before-chapter', floorStart: 1, floorEnd: 1 }), chapter({ id: 'inside-chapter', floorStart: 2, floorEnd: 2, milestoneEventIds: ['inside'] })];
    const req = request('第2楼到第3楼', 4, { chapters });
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.events.keys()]).toEqual(['inside']);
    expect(prepared.entities.has('viewer')).toBe(true);
    expect(prepared.chapters.map(c => c.id)).toEqual(['inside-chapter']);
    expect(prepared.excludedItems).toEqual(expect.arrayContaining([
      ...[['before', 'event'], ['before-edge', 'edge'], ['before-span', 'span'], ['before-chapter', 'chapter']].map(([id, nodeType]) =>
        expect.objectContaining({ id, nodeType, reason: 'before fromFloor 2' })),
      expect.objectContaining({ id: 'later', reason: 'after asOfFloor 3' }),
    ]));
    expect(selectRerankCandidates(g, req, prepared).every(row => row.id === 'inside')).toBe(true);
    const snap = recall(g, { ...req, decisionResult: { selectedEventIds: ['before', 'inside', 'later'], selectedChapterIds: [],
      triggeredLoopIds: [], skipFarRecall: false, rationale: '', latencyMs: 0 } }, logger);
    expect(snap.activatedEventIds).toEqual(['inside']);
    expect(prepareRecallCandidates(g, { ...req, nextOptions: { useTemporal: false } }).events.size).toBe(3);
    expect(prepareRecallCandidates(g, { ...req, nextOptions: { asOfFloor: 1 } }).events.has('before')).toBe(true);
    for (const fromFloor of [-1, 1.5]) expect(prepareRecallCandidates(g, { ...req, nextOptions: {
      intent: intent('history', { timeConstraint: { fromFloor, toFloor: 3 } }),
    } }).events.has('before')).toBe(true);
    const empty = prepareRecallCandidates(g, { ...req, nextOptions: { intent: intent('history', { timeConstraint: { fromFloor: 3, toFloor: 2 } }) } });
    expect(empty.events.size).toBe(0);
    expect(empty.chapters).toHaveLength(0);
    const firstTwo = prepareRecallCandidates(g, request('第1楼到第2楼', 4));
    expect([...firstTwo.events.keys()]).toEqual(['before', 'inside']);
  });
  it.each([3, 4])('keeps sent-floor entity updates out of history when the authority ends at f%i', (end) => {
    const deltas = [delta(1, { upsertEntities: [entity('viewer', { name: '旧身份', summary: '旧摘要', lastFloor: 1 })],
      upsertEvents: [event('earlier', 1, { atom: '旧身份保管密函', actorIds: ['viewer'] })] }),
    delta(3, { upsertEntities: [entity('viewer', { name: '新身份', summary: '新摘要', aliases: ['新别名'], lastFloor: 3 })] })];
    const overrides = createEmptyManualOverrides();
    overrides.entityPatches.viewer = { summary: '未标楼层的修订' };
    const authorityGraph = projectGraph('wp6', paths(end), deltas, overrides);
    const candidates = projectGraph('wp6', paths(2), deltas, overrides);
    const req = request('截至第3楼旧身份密函', 2, { nextOptions: { authorityGraph, asOfFloor: 3 } });
    const prepared = prepareRecallCandidates(candidates, req);
    expect(prepared.entities.get('viewer')!.name).toBe('旧身份');
    expect(prepared.entities.get('viewer')!.aliases).toEqual([]);
    const expectedSummary = end === 3 ? '未标楼层的修订' : '旧摘要';
    expect(prepared.entities.get('viewer')!.summary).toBe(expectedSummary);
    expect(prepared.perspectiveGraph.entities.get('viewer')!.summary).toBe(end === 3 ? '未标楼层的修订' : '新摘要');
    expect(prepared.perspectiveGraph.entities.get('viewer')!.name).toBe('新身份');
    expect(prepared.temporalGraph.timeline).toBe(prepared.perspectiveGraph.timeline);
    const snap = recall(candidates, req, logger, prepared);
    expect(snap.wireText).toContain('旧身份');
    expect(snap.wireText).not.toContain('新身份');
    expect(snap.wireText).not.toContain('新别名');
  });
  it('scopes an explicit historical override to one projection so a later earlier cutoff re-evaluates it', () => {
    const overrides = createEmptyManualOverrides();
    overrides.entityPatches.viewer = { summary: '无时间的人工摘要' };
    const deltas = [delta(1, { upsertEntities: [entity('viewer', { summary: '旧摘要', lastFloor: 1 })] }), delta(3)];
    const latest = projectGraphAsOfFloor('wp6', paths(3), deltas, 3, overrides, { historical: false });
    expect(latest.entities.get('viewer')!.summary).toBe('无时间的人工摘要');
    expect(sliceProjectedGraphAsOfFloor(latest, 1).entities.get('viewer')!.summary).toBe('旧摘要');
    const detached = structuredClone(projectGraph('wp6', paths(1), deltas, overrides));
    expect(sliceProjectedGraphAsOfFloor(detached, 1, { historical: true }).entities.get('viewer')!.summary).toBe('');
  });
});

describe('WP6 actor knowledge and perspective isolation', () => {
  it('rejects orphan raw spans and missing event references before rerank and verbatim injection', () => {
    const g = graph([event('public', 1, { actorIds: ['viewer'] })]);
    const base = { floorId: 1, swipeId: 0, role: 'assistant' as const, speaker: '', entityIds: [], text: '私密原文青灯口令' };
    const spans = [
      { ...base, id: 'safe', text: '公开原文', eventIds: [] },
      { ...base, id: 'orphan', floorId: 2, eventIds: [] },
      { ...base, id: 'missing', eventIds: ['nonexistent'] },
      { ...base, id: 'mixed', eventIds: ['public', 'nonexistent'] },
    ];
    g.spans = new Map(spans.map(span => [span.id, span]));
    const req = request('私密原文青灯口令', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.spans.keys()]).toEqual([]);
    expect(prepared.excludedItems.filter(item => item.nodeType === 'span').map(item => item.id).sort()).toEqual(['missing', 'mixed', 'orphan', 'safe']);
    expect(selectRerankCandidates(g, req, prepared).some(row => spans.some(span => span.id === row.id))).toBe(false);
    expect(recall(g, req, logger, prepared).wireText).not.toContain('私密原文青灯口令');
    expect(filterByPerspective(g, { mode: 'omniscient' }, { spans }).spans).toHaveLength(4);
  });
  it('drops spans orphaned by deletedEventIds on the actual projection path before rerank and @VERBATIM', () => {
    const base = { floorId: 1, swipeId: 0, role: 'assistant' as const, speaker: '', entityIds: [] };
    const spans = [
      { ...base, id: 'removed-span', text: '已删秘密原文青灯口令', eventIds: ['removed'] },
      { ...base, id: 'public-span', text: '公开踏青原文', eventIds: ['public'] },
      { ...base, id: 'partial-span', text: '公开踏青，守门人收藏银笺', eventIds: ['public', 'removed'] },
      { ...base, id: 'unbound', text: '无见证秘密', eventIds: [] },
    ];
    const overrides = createEmptyManualOverrides(); overrides.deletedEventIds = ['removed'];
    const g = projectGraph('wp6', paths(2), [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper')] }),
      delta(1, { upsertEvents: [event('public', 1, { actorIds: ['viewer'], atom: '公开踏青' }),
        event('removed', 1, { actorIds: ['keeper'], atom: '收藏银笺' })], evidenceSpans: spans }),
      delta(2, { upsertEvents: [event('public-later', 2, { actorIds: ['viewer'], atom: '公开踏青续记' })],
        evidenceSpans: [{ ...base, id: 'safe-span', floorId: 2, text: '异楼公开踏青原文', eventIds: ['public-later'] }] }),
    ], overrides);
    expect(g.spans.has('removed-span')).toBe(false);
    expect(g.spans.has('partial-span')).toBe(false);
    expect(g.spans.has('unbound')).toBe(false);
    expect(g.spans.has('public-span')).toBe(false);
    expect(g.events.has('public')).toBe(true);
    const req = request('公开踏青 青灯口令', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.spans.keys()]).toEqual(['safe-span']);
    const rerank = JSON.stringify(selectRerankCandidates(g, req, prepared));
    const snap = recall(g, req, logger, prepared);
    expect(snap.wireText).toContain('@VERBATIM');
    expect(snap.wireText).toContain('异楼公开踏青原文');
    for (const output of [rerank, snap.wireText]) {
      expect(output).not.toContain('青灯口令');
      expect(output).not.toContain('收藏银笺');
      expect(output).not.toContain('partial-span');
      expect(output).not.toContain('无见证秘密');
    }
  });
  it.each([false, true])('drops whole temporal spans when any referenced event lies beyond the requested floor (detached=%s)', detached => {
    const base = { floorId: 1, swipeId: 0, role: 'assistant' as const, speaker: '', entityIds: [], text: '公开踏青，守门人收藏银笺' };
    const projected = projectGraph('wp6', paths(3), [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper')] }),
      delta(1, { upsertEvents: [event('past', 1, { actorIds: ['viewer'], atom: '公开踏青' })],
        evidenceSpans: [{ ...base, id: 'orphan', eventIds: ['future'] }, { ...base, id: 'partial', eventIds: ['past', 'future'] },
          { ...base, id: 'unbound', text: '无关联原文', eventIds: [] },
          { ...base, id: 'safe', text: '公开踏青原文', eventIds: ['past'] }] }),
      delta(3, { upsertEvents: [event('future', 3, { actorIds: ['keeper'], atom: '收藏银笺' })] }),
    ]);
    const g = detached ? structuredClone(projected) : projected;
    const sliced = sliceProjectedGraphAsOfFloor(g, 2);
    expect([...sliced.spans.keys()]).toEqual(['unbound', 'safe']);
    expect(g.spans.get('orphan')!.eventIds).toEqual(['future']);
    expect(g.spans.get('partial')!.eventIds).toEqual(['past', 'future']);
    const req = request('公开踏青 收藏银笺', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    for (const output of [JSON.stringify(selectRerankCandidates(sliced, req)), recall(sliced, req, logger).wireText]) {
      expect(output).toContain('公开踏青');
      expect(output).not.toContain('收藏银笺');
      expect(output).not.toContain('partial');
    }
  });
  it.each(['current', 'history', 'merged history'] as const)('blocks hidden entity names and aliases repeated without IDs using %s', variant => {
    const overrides = createEmptyManualOverrides();
    if (variant === 'merged history') {
      overrides.mergedEntities = { old: 'middle', middle: 'secret' };
      overrides.entityPatches.old = { aliases: [] };
    }
    if (variant !== 'current') overrides.entityPatches.secret = { aliases: [] };
    const g = projectGraph('wp6', paths(3), [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper'),
        entity(variant === 'merged history' ? 'old' : 'secret', { kind: 'item', name: '紫砂令', aliases: ['南枝'] })] }),
      delta(1, { upsertEntities: variant === 'current' ? [] : [
        ...(variant === 'merged history' ? [entity('old', { kind: 'item', name: '合并来源现名', lastFloor: 1 })] : []),
        entity('secret', { kind: 'item', name: '无名令牌', lastFloor: 1 })],
        upsertEdges: [edge('conceals', 'CONCEALS', 'keeper', 'secret')] }),
      delta(2, { upsertEvents: [event('safe', 2, { actorIds: ['viewer'], atom: '公开踏青' }),
        event('name-copy', 2, { actorIds: ['viewer'], atom: '公开笔记提到紫砂令' }),
        event('alias-copy', 2, { actorIds: ['viewer'], atom: '公开笔记提到南枝' })] }),
      delta(3),
    ], overrides);
    expect(g.entities.get('secret')!.name).toBe(variant === 'current' ? '紫砂令' : '无名令牌');
    if (variant !== 'current') {
      expect(g.entities.get('secret')!.aliases).not.toContain('紫砂令');
      expect(g.entities.get('secret')!.aliases).not.toContain('南枝');
    }
    const req = request('公开踏青', 3, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect([...prepared.events.keys()]).toEqual(['safe']);
    expect(selectDecisionCandidates(g, req, prepared).events.map(event => event.id)).toEqual(['safe']);
    for (const output of [JSON.stringify(selectRerankCandidates(g, req, prepared)), recall(g, req, logger, prepared).wireText]) {
      expect(output).toContain('公开踏青');
      expect(output).not.toContain('紫砂令');
      expect(output).not.toContain('南枝');
    }
  });
  it('rejects secret anchors in evidence and quote speakers before Wire encoding', () => {
    const g = projectGraph('wp6', paths(2), [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper')] }),
      delta(1, { upsertEvents: [event('public', 1, { actorIds: ['viewer'], atom: '公开踏青' })],
        evidenceSpans: [{ id: 'speaker-secret', floorId: 1, swipeId: 0, role: 'assistant', speaker: '夜航代号',
          text: '公开踏青原文', eventIds: ['public'], entityIds: [] }] }),
      delta(2, { timeMark: { anchor: '夜航代号' }, upsertEvents: [event('hidden', 2, { actorIds: ['keeper'], atom: '隐秘行动' })] }),
    ]);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, {
      spans: [...g.spans.values()], verbatimQuotes: [{ floorId: 1, speaker: '夜航代号', text: '普通引语' },
        { floorId: 1, speaker: '公开讲述人', text: '公开原文' }],
    });
    expect(view.spans).toEqual([]);
    expect(view.verbatimQuotes).toEqual([{ floorId: 1, speaker: '公开讲述人', text: '公开原文' }]);
    const req = request('公开踏青', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    expect(selectRerankCandidates(g, req).some(row => row.id === 'speaker-secret')).toBe(false);
    expect(recall(g, req, logger).wireText).not.toContain('夜航代号');
    const wire = encodeWire({ sentFloorIds: [], truncatedFloorIds: [1], entities: [], bridgeEvents: [], recalledEvents: [],
      edges: [], verbatimQuotes: view.verbatimQuotes!, budget: req.budget }).wireText;
    expect(wire).toContain('公开原文');
    expect(wire).not.toContain('夜航代号');
  });
  it.each(['history', 'merged history', 'no history', 'detached'] as const)('redacts entity names last updated on hidden floors with %s', variant => {
    const overrides = createEmptyManualOverrides();
    if (variant === 'merged history') overrides.mergedEntities = { oldBox: 'middleBox', middleBox: 'box' };
    const deltas = [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper')] }),
      delta(1, { upsertEntities: variant === 'no history' ? [] : [entity(variant === 'merged history' ? 'oldBox' : 'box', { name: '木匣', kind: 'item', firstFloor: 1, lastFloor: 1 })],
        upsertEvents: [event('public', 1, { actorIds: ['viewer'], targetIds: ['box'], atom: '查看木匣' })] }),
      delta(2, { upsertEntities: [entity('box', { name: '乌木黑匣', kind: 'item', firstFloor: 1, lastFloor: 2, aliases: ['黑匣'], summary: '秘密身份' })],
        upsertEvents: [event('hidden', 2, { actorIds: ['keeper'], atom: '独自改装' })] }),
    ];
    const projected = projectGraph('wp6', paths(2), deltas, overrides);
    const g = variant === 'detached' ? structuredClone(projected) : projected;
    const req = request('查看木匣', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect(prepared.entities.get('box')).toMatchObject({ name: ['history', 'merged history'].includes(variant) ? '木匣' : 'box', summary: '', aliases: [] });
    expect(recall(g, req, logger, prepared).wireText).not.toContain('乌木黑匣');
    expect(g.entities.get('box')!.name).toBe('乌木黑匣');
  });
  it.each(['empty hash', 'prose mismatch', 'paired mismatch'])('restores the latest safe active historical name, excluding future, blocked (%s), error and inactive writes', blocked => {
    const deltas = [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper'), entity('box', { name: '旧木匣', kind: 'item' })] }),
      delta(1, { upsertEntities: [entity('box', { name: '木匣', kind: 'item', lastFloor: 1 })] }),
      delta(1, { swipeId: 1, extractedAt: 9999, upsertEntities: [entity('box', { name: '旧分支' })] }),
      delta(2, { proseHash: blocked === 'empty hash' ? '' : 'prose', pairedUserProseHash: blocked === 'paired mismatch' ? 'old' : undefined,
        upsertEntities: [entity('box', { name: '失效正文名称' })] }),
      delta(3, { status: 'error', upsertEntities: [entity('box', { name: '错误名称' })] }),
      delta(4, { upsertEntities: [entity('box', { name: '秘密代号', kind: 'item', lastFloor: 1 })],
        upsertEvents: [event('hidden', 4, { actorIds: ['keeper'], atom: '秘密代号' })] }),
      delta(5, { upsertEntities: [entity('box', { name: '未来安全名称', kind: 'item', lastFloor: 5 })] }),
    ];
    const g = projectGraph('wp6', paths(5), deltas, createEmptyManualOverrides(), {
      ...(blocked === 'prose mismatch' ? { currentProseHashes: new Map([[2, 'changed']]) } : {}),
      ...(blocked === 'paired mismatch' ? { currentPairedUserProseHashes: new Map([[2, 'new']]) } : {}),
    });
    const box = { ...g.entities.get('box')!, name: '秘密代号', lastFloor: 1 };
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { entities: [box], asOfFloor: 4 });
    expect(view.entities![0].name).toBe('木匣');
  });
  it.each([
    { sceneTag: '密码松柏九七' },
    { mvuDiffNotes: ['密码松柏九七'] },
    { mvuDiscrepancy: '密码松柏九七' },
    { openLoop: { id: 'hidden-loop', description: '隐蔽计划', triggerCondition: '密码松柏九七', status: 'open' as const } },
  ])('propagates hidden metadata secrets through copied scene tags and further visible events: %j', (metadata) => {
    const hidden = event('hidden', 2, { actorIds: ['keeper'], atom: '独占私事', ...metadata });
    const copy = event('copy', 3, { actorIds: ['viewer'], atom: '复制事件的独立内容', sceneTag: '密码松柏九七' });
    const chain = event('chain', 4, { actorIds: ['viewer'], atom: '二次传播', causalNotes: copy.atom });
    const g = graph([chain, copy, hidden]);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [chain, copy, hidden] });
    expect(view.events).toEqual([]);
    const req = request('密码松柏九七', 4, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    expect(selectRerankCandidates(g, req)).toEqual([]);
    expect(recall(g, req, logger).wireText).not.toContain('密码松柏九七');
  });
  it.each([
    { sceneTag: '集市约定' }, { causalNotes: '集市约定' }, { verbatimQuotes: ['集市约定'] },
    { openLoop: { id: 'copy', description: '集市约定', triggerCondition: '公开条件', status: 'open' as const } },
    { openLoop: { id: 'copy', description: '公开描述', triggerCondition: '集市约定', status: 'open' as const } },
    { mvuDiffNotes: ['集市约定'] }, { mvuDiscrepancy: '集市约定' },
  ])('scans trigger secrets in non-atom fields even on earlier floors: %j', (metadata) => {
    const hidden = event('hidden', 2, { actorIds: ['keeper'], openLoop: { id: 'secret', description: '保密计划', triggerCondition: '集市约定', status: 'open' } });
    const publicEvent = event('public', 1, { actorIds: ['viewer'], atom: '公开早期事件' });
    const copy = event('copy', 1, { actorIds: ['viewer'], atom: '早期记录', ...metadata });
    const later = event('later', 3, { actorIds: ['viewer'], atom: '后续集市约定' });
    const g = graph([publicEvent, copy, hidden, later]);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [publicEvent, copy, later] });
    expect(view.events!.map(event => event.id)).toEqual(['public']);
  });
  it('scans trigger secrets in edges, raw evidence, quotes and every chapter field', () => {
    const hidden = event('hidden', 2, { actorIds: ['keeper'], openLoop: { id: 'secret', description: '保密计划', triggerCondition: '松柏九七', status: 'open' } });
    const g = graph([event('public', 1, { actorIds: ['viewer'] }), hidden]);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, {
      edges: [edge('label', 'STATE', 'viewer', 'keeper', { label: '松柏九七' }), edge('detail', 'STATE', 'viewer', 'keeper', { detail: '松柏九七' })],
      spans: [{ id: 'span', floorId: 1, swipeId: 0, role: 'assistant', speaker: '', text: '松柏九七', eventIds: ['public'], entityIds: [] }],
      verbatimQuotes: [{ floorId: 1, text: '松柏九七' }],
      chapters: [{ title: '松柏九七' }, { storyTimeSpan: '松柏九七' }, { summary: '松柏九七' }, { netStateChanges: ['松柏九七'] }]
        .map((metadata, i) => chapter({ id: `chapter-${i}`, floorStart: 1, floorEnd: 1, milestoneEventIds: ['public'], ...metadata })),
    });
    expect(view.edges).toEqual([]);
    expect(view.spans).toEqual([]);
    expect(view.verbatimQuotes).toEqual([]);
    expect(view.chapters).toEqual([]);
  });
  it.each([false, true])('redacts manual secret timeline anchors and copied jumps while retaining safe clocks (safe anchor=%s)', (safeAnchor) => {
    const overrides = createEmptyManualOverrides();
    overrides.floorTimeMarks = { '1:0': { anchor: '密库位于井底' } };
    const g = projectGraph('wp6', paths(3), [
      delta(0, { timeMark: safeAnchor ? { anchor: '启程' } : undefined, upsertEntities: [entity('viewer'), entity('keeper')] }),
      delta(1, { upsertEvents: [event('secret', 1, { actorIds: ['keeper'], atom: '密码松柏九七' })] }),
      delta(2, { timeMark: { jump: '密码松柏九七', anchor: '密码松柏九七' }, upsertEvents: [event('public', 2, { actorIds: ['viewer'], atom: '公开行程' })] }),
      delta(3),
    ], overrides);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { timeline: g.timeline });
    expect(view.timeline!.currentAnchor).toBe(safeAnchor ? 'D1=启程' : undefined);
    expect(view.timeline!.currentAnchorLabel).toBe(safeAnchor ? '启程' : undefined);
    expect(view.timeline!.floorClocks.get(1)!.anchor).toBeUndefined();
    expect(view.timeline!.floorClocks.get(1)!.mark!.anchor).toBeUndefined();
    expect(view.timeline!.floorClocks.get(2)).toMatchObject({ label: 'P2·D1', spanLabel: undefined, anchor: undefined, mark: { jump: undefined } });
    const req = request('公开行程', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect(prepared.temporalGraph.timeline!.floorClocks.get(2)!.spanLabel).toBeUndefined();
    const candidates = selectDecisionCandidates(g, req, prepared);
    expect(candidates.events.find(event => event.id === 'public')!.storyTime).toBe('P2·D1');
    expect(JSON.stringify(candidates)).not.toContain('密码松柏九七');
    const snap = recall(g, req, logger);
    expect(snap.wireText).toContain('P2·D1');
    expect(snap.wireText).not.toContain('密库位于井底');
    expect(snap.wireText).not.toContain('密码松柏九七');
    expect(snap.humanReadableSummary).not.toContain('密码松柏九七');
    expect(g.timeline!.currentAnchor).toContain('密码松柏九七');
  });
  it('keeps secret historical names redacted when injection filters an already sanitized timeline again', () => {
    const overrides = createEmptyManualOverrides(); overrides.floorTimeMarks = { '2:0': { anchor: '密库井底' } };
    const g = projectGraph('wp6', paths(2), [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper')] }),
      delta(1, { upsertEntities: [entity('box', { name: '密库井底', kind: 'item', firstFloor: 1, lastFloor: 1 })],
        upsertEvents: [event('public', 1, { actorIds: ['viewer'], targetIds: ['box'], atom: '查看箱子' })] }),
      delta(2, { upsertEntities: [entity('box', { name: '乌木黑匣', kind: 'item', firstFloor: 1, lastFloor: 2 })],
        upsertEvents: [event('hidden', 2, { actorIds: ['keeper'], atom: '改装箱子' })] }),
    ], overrides);
    const req = request('查看箱子', 2, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const prepared = prepareRecallCandidates(g, req);
    expect(prepared.entities.get('box')!.name).toBe('box');
    expect(prepared.temporalGraph.timeline!.floorClocks.get(2)!.anchor).toBeUndefined();
    const snap = recall(g, req, logger, prepared);
    expect(snap.wireText).toContain('box="box"');
    expect(snap.wireText).not.toContain('密库井底');
    expect(snap.wireText).not.toContain('乌木黑匣');
  });
  it.each(['anchor', 'jump'] as const)('propagates secret manual %s text and newly hidden floor clocks across every output', field => {
    const overrides = createEmptyManualOverrides();
    overrides.floorTimeMarks = { '1:0': { [field]: '密库井底' }, '3:0': { anchor: '第二秘密锚点' } };
    const g = projectGraph('wp6', paths(5), [
      delta(0, { upsertEntities: [entity('viewer'), entity('keeper')], timeMark: { anchor: '启程' } }),
      delta(1, { upsertEvents: [event('hidden', 1, { actorIds: ['keeper'], atom: '保密行动' })] }),
      delta(2, { timeMark: { jump: '密库井底', anchor: '密库井底' }, upsertEvents: [event('public', 2, { actorIds: ['viewer'], atom: '公开行程' })] }),
      delta(3, { upsertEvents: [event('copy', 3, { actorIds: ['viewer'], atom: '前往密库井底' })] }),
      delta(4, { upsertEvents: [event('chain', 4, { actorIds: ['viewer'], atom: '重述第二秘密锚点' })] }),
      delta(5),
    ], overrides);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, {
      events: [...g.events.values()], entities: [...g.entities.values()],
      edges: [edge('copy-edge', 'STATE', 'viewer', 'keeper', { label: '密库井底' })],
      spans: [{ id: 'copy-span', floorId: 2, swipeId: 0, role: 'assistant', speaker: '', text: '密库井底', entityIds: [], eventIds: ['public'] }],
      chapters: [chapter({ floorStart: 2, floorEnd: 2, milestoneEventIds: ['public'], summary: '第二秘密锚点' })],
    });
    expect(view.events!.map(event => event.id)).toEqual(['public']);
    expect(view.edges).toEqual([]); expect(view.spans).toEqual([]); expect(view.chapters).toEqual([]);
    const req = request('公开行程', 4, { nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } } });
    const snap = recall(g, req, logger);
    for (const output of [JSON.stringify([...view.timeline!.floorClocks.values()]), snap.wireText, snap.humanReadableSummary,
      JSON.stringify(selectDecisionCandidates(g, req))]) {
      expect(output).not.toContain('密库井底');
      expect(output).not.toContain('第二秘密锚点');
    }
    expect(g.timeline!.milestones.some(clock => clock.anchor === '第二秘密锚点')).toBe(true);
  });
  it('keeps sent-floor epistemic invalidations and emits current KNOWS beside historical UNAWARE_OF', () => {
    const deltas = [delta(1, { upsertEntities: [entity('viewer'), entity('keeper')],
      upsertEvents: [event('secret', 1, { actorIds: ['keeper'], atom: '密函藏于井底' })],
      upsertEdges: [edge('unaware', 'UNAWARE_OF', 'viewer', 'secret')] }),
    delta(2, { invalidateEdgeIds: [{ edgeId: 'unaware', invalidAtFloor: 2 }],
      upsertEdges: [edge('learn', 'KNOWS', 'viewer', 'secret', { sourceFloor: 2, validFromFloor: 2 })] })];
    const authorityGraph = projectGraph('wp6', paths(2), deltas);
    const candidates = projectGraph('wp6', paths(1), deltas);
    const req = request('密函井底', 1, { nextOptions: { authorityGraph, perspective: { mode: 'omniscient' } } });
    const snap = recall(candidates, req, logger);
    expect(snap.wireText).toContain('viewer-UNAWARE_OF->secret "UNAWARE_OF" [f1,f2)');
    expect(snap.wireText).toContain('viewer perspective KNOWN -> secret');
    expect(snap.wireText).not.toContain('[f1,now)');
  });
  it.each(['KNOWN', 'UNAWARE', 'MISBELIEVED', 'CONFLICTED'] as const)('does not suppress %s Wire highlights with inactive or mismatched cognitive edges', (status) => {
    const target = event('target', 1, { actorIds: ['viewer'] });
    const matching = status === 'KNOWN' ? 'KNOWS' : status === 'UNAWARE' ? 'UNAWARE_OF' : 'MISBELIEVES';
    const old = edge('old', matching, 'viewer', 'target', { invalidAtFloor: 2 });
    const other = edge('other', matching === 'KNOWS' ? 'UNAWARE_OF' : 'KNOWS', 'viewer', 'target');
    const input: WireEncodeInput = { entities: [entity('viewer')], bridgeEvents: [], recalledEvents: [target],
      edges: [old, other], verbatimQuotes: [], sentFloorIds: [2], truncatedFloorIds: [1],
      budget: request('', 1).budget, perspective: { mode: 'omniscient' }, epistemicHighlights: [{ actorId: 'viewer', targetId: 'target', status }] };
    expect(encodeWire(input).wireText).toContain(`viewer perspective ${status} -> target`);
    const active = encodeWire({ ...input, edges: [{ ...old, invalidAtFloor: undefined }] });
    expect(active.wireText.includes(`viewer perspective ${status} -> target`)).toBe(status === 'CONFLICTED');
  });
  it.each([
    ['KNOWN', ['KNOWS']], ['MISBELIEVED', ['MISBELIEVES']], ['UNAWARE', ['UNAWARE_OF']], ['UNKNOWN', []],
    ['CONFLICTED', ['KNOWS', 'UNAWARE_OF']], ['CONFLICTED', ['KNOWS', 'MISBELIEVES']],
  ] as const)('reads %s only from effective evidence', (status, kinds) => {
    const g = graph([event('target', 1)], kinds.map((kind, i) => edge(`e${i}`, kind, 'viewer', 'target')));
    const knowledge = assessActorKnowledge(g, 'viewer', 'target');
    expect(knowledge.status).toBe(status);
    expect(knowledge.evidenceEdgeIds).toHaveLength(kinds.length);
    expect(knowledge.rationale.length).toBeGreaterThan(0);
    if (kinds.length) expect(knowledge.evidenceEventIds).toEqual(['target']);
  });
  it('distinguishes personal BELIEF, direct FACT execution, targets, claims, co-location, missing evidence and CONCEALS', () => {
    const events = [event('belief', 1, { modality: 'BELIEF', actorIds: ['viewer'] }),
      event('fact', 1, { actorIds: ['viewer'] }), event('targeted', 1, { targetIds: ['viewer'] }),
      event('claim', 1, { modality: 'CLAIM', actorIds: ['viewer'] }), event('room', 1, { actorIds: ['keeper'], sceneTag: '共享房间' }),
      event('secret', 1, { actorIds: ['keeper'] })];
    const g = graph(events, [edge('hide', 'CONCEALS', 'keeper', 'secret')]);
    expect(assessActorKnowledge(g, 'viewer', 'belief').status).toBe('BELIEVED');
    expect(assessActorKnowledge(g, 'viewer', 'fact')).toMatchObject({ status: 'KNOWN', acquiredAtFloor: 1 });
    for (const id of ['targeted', 'claim', 'room', 'secret', 'absent']) expect(assessActorKnowledge(g, 'viewer', id).status).toBe('UNKNOWN');
    expect(assessActorKnowledge(g, 'keeper', 'secret').status).toBe('UNKNOWN');
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['keeper'] }, { events: [events.at(-1)!] }).events).toHaveLength(1);
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [events.at(-1)!] }).events).toHaveLength(0);
  });
  it('uses [from,until), source floors and explicit override evidence without propagating participation', () => {
    const g = graph([event('target', 1, { actorIds: ['viewer'] })], [
      edge('unaware', 'UNAWARE_OF', 'viewer', 'target', { invalidAtFloor: 3 }),
      edge('learned', 'KNOWS', 'viewer', 'target', { sourceFloor: 3, validFromFloor: 3 }),
      edge('future-source', 'MISBELIEVES', 'viewer', 'target', { sourceFloor: 6, validFromFloor: 1 }),
    ]);
    expect(assessActorKnowledge(g, 'viewer', 'target', { asOfFloor: 2 }).status).toBe('UNAWARE');
    expect(assessActorKnowledge(g, 'viewer', 'target', { asOfFloor: 3 })).toMatchObject({ status: 'KNOWN', acquiredAtFloor: 3 });
    expect(assessActorKnowledge(g, 'viewer', 'target', { asOfFloor: 6 }).status).toBe('CONFLICTED');
    expect(assessActorKnowledge(g, 'keeper', 'target').status).toBe('UNKNOWN');
  });
  it('does not grant knowledge of targets or valid-from metadata outside the recorded slice', () => {
    const g = graph([event('later', 5), event('earlier', 1)], [
      edge('future-target', 'KNOWS', 'viewer', 'later'),
      edge('future-validity', 'KNOWS', 'viewer', 'earlier', { validFromFloor: 8 }),
    ]);
    expect(assessActorKnowledge(g, 'viewer', 'later', { asOfFloor: 2 }).status).toBe('UNKNOWN');
    expect(assessActorKnowledge(g, 'viewer', 'earlier').status).toBe('UNKNOWN');
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [g.events.get('earlier')!] });
    expect(view.events).toHaveLength(0);
    expect(view.excludedItems[0].reason).toContain('UNKNOWN');
  });
  function secrets() {
    const secret = event('secret', 2, { atom: '秘密密码是紫砂', actorIds: ['keeper'], verbatimQuotes: ['紫砂口令不可外传'] });
    const publicEvent = event('public', 1, { atom: '公开的集市约定', actorIds: ['viewer'] });
    const g = graph([publicEvent, secret], [edge('unaware', 'UNAWARE_OF', 'viewer', 'secret', { sourceFloor: 2 }),
      edge('conceal', 'CONCEALS', 'keeper', 'secret', { sourceFloor: 2 }),
      edge('causal', 'CAUSES', 'public', 'secret', { sourceFloor: 2 }),
      edge('secret-state', 'STATE', 'keeper', 'viewer', { label: '紫砂口令', sourceFloor: 2 })],
    [entity('viewer', { summary: '秘密密码是紫砂', aliases: ['紫砂同谋'] }), entity('keeper')]);
    const span = { id: 'span', floorId: 2, swipeId: 0, role: 'assistant' as const, speaker: '旁白', text: secret.atom, eventIds: ['secret'], entityIds: ['keeper'] };
    g.spans.set(span.id, span);
    return { g, secret, publicEvent, span };
  }
  it('filters every injection surface and protected items, while omniscient retains truth and cognitive differences', () => {
    const { g, secret, publicEvent, span } = secrets();
    const input = { events: [publicEvent, secret], bridgeEvents: [secret], recalledEvents: [secret], edges: [...g.edges.values()],
      protectedEvents: new Set(['secret']), protectedEdges: [...g.edges.values()], spans: [span, { ...span, id: 'raw', eventIds: [] }],
      verbatimQuotes: [{ floorId: 2, text: secret.verbatimQuotes[0] }], chapters: [chapter()], entities: [...g.entities.values()] };
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, input);
    expect(view.events!.map(event => event.id)).toEqual(['public']);
    for (const key of ['bridgeEvents', 'recalledEvents', 'edges', 'spans', 'verbatimQuotes', 'chapters', 'protectedEdges'] as const) expect(view[key]).toHaveLength(0);
    expect(view.protectedEvents!.size).toBe(0);
    expect(view.entities![0]).toMatchObject({ summary: '', aliases: [] });
    expect(new Set(view.excludedItems.map(item => item.nodeType))).toEqual(new Set(['event', 'edge', 'span', 'chapter']));
    const omniscient = filterByPerspective(g, { mode: 'omniscient' }, input);
    expect(omniscient.events).toEqual(input.events);
    expect(omniscient.excludedItems).toEqual([]);
    expect(omniscient.epistemicHighlights).toContainEqual({ actorId: 'viewer', targetId: 'secret', status: 'UNAWARE' });
    expect(g.entities.get('viewer')!.summary).toBe('秘密密码是紫砂');
  });
  it('blocks concealed UNKNOWN, limits shared audiences and admits explicit KNOWS after an invalidated UNAWARE', () => {
    const { g, secret } = secrets();
    g.edges.delete('unaware');
    expect(assessActorKnowledge(g, 'viewer', secret.id).status).toBe('UNKNOWN');
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [secret] }).events).toHaveLength(0);
    expect(filterByPerspective(g, { mode: 'character', entityIds: [] }, { events: [secret] }).events).toHaveLength(0);
    g.edges.set('learn', edge('learn', 'KNOWS', 'viewer', 'secret', { sourceFloor: 3, validFromFloor: 3 }));
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [secret] }).events).toHaveLength(1);
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['viewer', 'stranger'] }, { events: [secret] }).events).toHaveLength(0);
    g.edges.set('unaware', edge('unaware', 'UNAWARE_OF', 'viewer', 'secret', { invalidAtFloor: 3 }));
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [secret], asOfFloor: 2 }).events).toHaveLength(0);
    expect(filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [secret], asOfFloor: 3 }).events).toHaveLength(1);
  });
  it('retains an actor’s own false BELIEF as a belief while preventing objective secret truth', () => {
    const belief = event('belief', 1, { modality: 'BELIEF', actorIds: ['viewer'], atom: '我以为钥匙还在家中' });
    const secret = event('secret', 2, { atom: '钥匙实际藏在井中', actorIds: ['keeper'] });
    const g = graph([belief, secret], [edge('wrong', 'MISBELIEVES', 'viewer', 'belief'), edge('hidden', 'UNAWARE_OF', 'viewer', 'secret')]);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, { events: [belief, secret] });
    expect(view.events!.map(event => event.id)).toEqual(['belief']);
    expect(view.events![0].modality).toBe('BELIEF');
  });
  it('prevents an accessible event, span, quote or chapter from laundering a copied secret', () => {
    const { g, secret } = secrets();
    const copy = event('copy', 3, { actorIds: ['viewer'], causalNotes: secret.atom });
    g.events.set(copy.id, copy);
    const view = filterByPerspective(g, { mode: 'character', entityIds: ['viewer'] }, {
      events: [copy], spans: [{ id: 'copy-span', floorId: 3, swipeId: 0, role: 'assistant', speaker: '', entityIds: [], eventIds: ['copy'], text: '间接记录' }],
      verbatimQuotes: [{ floorId: 3, text: '间接记录' }], chapters: [chapter({ floorStart: 3, floorEnd: 3, milestoneEventIds: ['copy'] })],
    });
    expect(view.events).toHaveLength(0);
    expect(view.spans).toHaveLength(0);
    expect(view.verbatimQuotes).toHaveLength(0);
    expect(view.chapters).toHaveLength(0);
  });
  it('enforces isolation before rerank and after Decision, graph closure, bridge, protected loop and quote selection', () => {
    const { g, secret } = secrets();
    secret.openLoop = { id: 'secret-loop', description: secret.atom, triggerCondition: '集市约定', status: 'open' };
    const req = request('集市约定 秘密密码 紫砂', 4, { chapters: [chapter()], activeEntityAnchors: [{ entityId: 'keeper', weight: 1 }],
      plannerLoopIds: ['secret'], nextOptions: { perspective: { mode: 'character', entityIds: ['viewer'] } },
      decisionResult: { selectedEventIds: ['public', 'secret'], selectedChapterIds: ['chapter'], triggeredLoopIds: ['secret'], skipFarRecall: false, rationale: '', latencyMs: 0 } });
    const prepared = prepareRecallCandidates(g, req);
    expect(selectRerankCandidates(g, req, prepared).some(item => item.id === 'secret')).toBe(false);
    const snap = recall(g, req, logger, prepared);
    expect(snap.activatedEventIds).toEqual(['public']);
    expect(snap.activatedSpanIds).toEqual([]);
    expect(snap.activatedChapterIds).toEqual([]);
    expect(snap.wireText).not.toContain('紫砂');
    expect(snap.wireText).not.toContain('secret');
    expect(snap.humanReadableSummary).not.toContain('紫砂');
    expect(snap.wireText).toContain('(restricted)');
    expect(snap.excludedItems!.length).toBeLessThanOrEqual(30);
    const bridgeReq = { ...req, truncationPlan: { ...req.truncationPlan, bridgeFloorIds: [2], farTruncatedFloorIds: [1, 3, 4] }, budget: { ...req.budget, bridgeMaxFloors: 1 } };
    expect(recall(g, bridgeReq, logger).wireText).not.toContain('紫砂');
  });
});

describe('WP6 prospective trigger recommendations and Wire compatibility', () => {
  const loop = (id: string, floor: number, trigger: string, status: 'open' | 'resolved' | 'broken' = 'open') => event(id, floor, {
    actorIds: ['viewer'], targetIds: ['relic'], atom: `承诺${id}`, openLoop: { id: `loop-${id}`, description: trigger, triggerCondition: trigger, status },
  });
  it('distinguishes two promises by the same actor, uses implicit cues and never reopens resolved/broken loops', () => {
    const g = graph([loop('medicine', 1, '雨夜带来解药'), loop('book', 2, '图书馆归还古籍'), loop('done', 3, '雨夜带来解药', 'resolved'),
      loop('broken', 4, '雨夜带来解药', 'broken')], [], [entity('viewer', { name: '旅人' }), entity('relic', { kind: 'item' })]);
    g.events.get('medicine')!.retrievalCues = { version: 1, implicitCues: ['解除中毒'] };
    const index = buildProspectiveIndex(g);
    expect(index.entries.map(entry => entry.eventId)).toEqual(['medicine', 'book']);
    const scores = scoreProspectiveTriggers(index, { queryText: '雨夜，旅人送来解药', activeEntityIds: ['viewer'] });
    expect([...scores.keys()][0]).toBe('medicine');
    expect(scores.get('medicine')!).toBeGreaterThan(scores.get('book') ?? 0);
    expect(scoreProspectiveTriggers(index, { queryText: '解除中毒' }).has('medicine')).toBe(true);
    expect([...scoreProspectiveTriggers(index, { queryText: '', loopIds: ['loop-book'] }).keys()]).toEqual(['book']);
    expect(scoreProspectiveTriggers(index, { queryText: '', activeEntityIds: ['viewer'] }).size).toBe(0);
    expect(g.events.get('medicine')!.openLoop!.status).toBe('open');
    expect(g.events.get('done')!.openLoop!.status).toBe('resolved');
  });
  it('matches time conditions using day, slot and anchor signals, with scenes and salience as separate signals', () => {
    const first = loop('appointment', 1, '明日夜在灯会见面');
    first.sceneTag = '石桥'; first.salience = 1;
    const deltas = [delta(1, { timeMark: { slot: '晨' }, upsertEntities: [entity('viewer'), entity('relic', { kind: 'item' })], upsertEvents: [first] }),
      delta(2, { timeMark: { days: 1, slot: '夜', anchor: '灯会' } })];
    const projected = projectGraph('wp6', paths(2), deltas);
    expect(scoreProspectiveTriggers(buildProspectiveIndex(projected), { queryText: '', sceneTag: '石桥' }).get('appointment')).toBeGreaterThan(1);
    expect(first.openLoop!.status).toBe('open');
  });
  it('augments the next open-loop channel in both RRF and compatibility fusion, with an independent off switch', () => {
    const appointment = loop('appointment', 1, '明日夜在灯会见面');
    const deltas = [delta(1, { timeMark: { slot: '晨' }, upsertEntities: [entity('viewer'), entity('relic', { kind: 'item' })], upsertEvents: [appointment] }),
      delta(2, { timeMark: { days: 1, slot: '夜', anchor: '灯会' } })];
    const projected = projectGraph('wp6', paths(2), deltas);
    for (const fusionMode of ['intent_rrf', 'legacy_linear'] as const) {
      for (const enabled of [true, false]) {
        const prepared = prepareRecallCandidates(projected, request('', 2, { nextOptions: {
          intent: intent('prospective'), fusionMode, useProspective: enabled, pprMode: 'none',
        } }));
        expect(prepared.seedScores.find(score => score.nodeId === appointment.id)!.lexicalScore > 0).toBe(enabled);
      }
    }
    expect(appointment.openLoop!.status).toBe('open');
  });
  it('rolls sent-floor resolution/invalidation back and applies asOfFloor to loop statuses', () => {
    const deltas = [delta(1, { upsertEntities: [entity('viewer'), entity('relic', { kind: 'item' })], upsertEvents: [loop('promise', 1, '返回集市')],
      upsertEdges: [edge('ownership', 'STATE', 'viewer', 'relic', { label: '持有' })] }),
    delta(4, { resolveLoopIds: [{ eventId: 'promise', status: 'resolved', resolvedAtFloor: 4 }], invalidateEdgeIds: [{ edgeId: 'ownership', invalidAtFloor: 4 }] })];
    const g = projectGraph('wp6', paths(4), deltas);
    expect(buildProspectiveIndex(g).entries).toHaveLength(0);
    expect(buildProspectiveIndex(g, { asOfFloor: 2 }).entries.map(entry => entry.eventId)).toEqual(['promise']);
    expect(buildProspectiveIndex(g, { sentFloorIds: [4] }).entries).toHaveLength(0);
    const req = request('返回集市', 3, { nextOptions: { perspective: { mode: 'omniscient' } } });
    const prepared = prepareRecallCandidates(g, req);
    expect(prepared.events.get('promise')!.openLoop!.status).toBe('open');
    expect(prepared.filtered.edges.get('ownership')!.invalidAtFloor).toBeUndefined();
    expect(recall(g, req, logger, prepared).wireText).toContain('promise open');
    expect(g.events.get('promise')!.openLoop!.status).toBe('resolved');
    expect(g.edges.get('ownership')!.invalidAtFloor).toBe(4);
  });
  it('leaves Wire v1 byte-identical without perspective, even if unused highlights are supplied', () => {
    const input: WireEncodeInput = { entities: [], bridgeEvents: [], recalledEvents: [event('e', 1)], edges: [],
      sentFloorIds: [], truncatedFloorIds: [1], verbatimQuotes: [], budget: { totalTokens: 1024, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } };
    const expected = 'MemoGraph Wire v1 | Historical memory; FACT/CLAIM/BELIEF/PLAN differ. STATE/EPISTEMIC [from,until) is historical.\n@RECALLED_CHAIN\ne f1/s0 FACT []->[] "e"\n';
    expect(encodeWire(input).wireText).toBe(expected);
    expect(encodeWire({ ...input, epistemicHighlights: [{ actorId: 'a', targetId: 'e', status: 'UNKNOWN' }] }).wireText).toBe(expected);
    expect(encodeWire({ ...input, perspective: { mode: 'character', entityIds: ['viewer'] } }).wireText).toContain('POV: "viewer" (restricted)');
  });
  it('places omniscient cognitive differences in @EPISTEMIC with complete references and enforces the total budget', () => {
    for (const totalTokens of [128, 512, 1024, 2048]) {
      const output = encodeWire({ perspective: { mode: 'omniscient' }, epistemicHighlights: [{ actorId: 'viewer', targetId: 'e', status: 'UNAWARE' }],
        entities: [entity('viewer')], recalledEvents: [event('e', 1)], bridgeEvents: [], edges: [], verbatimQuotes: [],
        sentFloorIds: [], truncatedFloorIds: [1], budget: { totalTokens, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } });
      expect(output.tokenUsage.totalUsed).toBeLessThanOrEqual(totalTokens);
      expect(estimateTokens(output.wireText)).toBeLessThanOrEqual(totalTokens);
      if (output.wireText) {
        expect(output.wireText).toContain('@EPISTEMIC\nviewer perspective UNAWARE -> e');
        expect(output.includedEntityIds).toContain('viewer');
        expect(output.includedRecalledEventIds).toContain('e');
      }
    }
  });
});

const fullBench = (globalThis as { process?: { env?: Record<string, string> } }).process?.env?.WP6_BENCH === '1';
describe.skipIf(!fullBench)('WP6 A8 full L1+L2 ablation (no vectors)', () => {
  it('compares WP4 switches-off vs WP6 at 1024/2048 and proves epistemic Forbid=0 and no budget overflow', () => {
    const reports = [false, true].map(enabled => runMemoGraphBench({
      label: enabled ? 'WP6' : 'WP4', budgets: [1024, 2048], useVector: false, bootstrapIterations: 0,
      recallFn: (g, req, context) => recall(g, { ...req, nextOptions: {
        ...(enabled ? { perspective: context.probe.perspective, asOfFloor: context.probe.asOfFloor } : {}),
        useTemporal: enabled, useEpistemic: enabled, useProspective: enabled, usePmi: false, usePrf: false,
      } }, logger),
    }));
    const pct = (number: number | null) => number === null ? 'N/A' : `${(number * 100).toFixed(2)}%`;
    const row = (budget: number, bucket: string, baseline: BenchMetrics, wp6: BenchMetrics) => `| ${budget} | ${bucket} | ${baseline.count} | ${pct(baseline.evidenceCoverage)}→${pct(wp6.evidenceCoverage)} | ${pct(baseline.groupHitRate)}→${pct(wp6.groupHitRate)} | ${pct(baseline.forbiddenRate)}→${pct(wp6.forbiddenRate)} | ${pct(baseline.budgetOverflowRate)}→${pct(wp6.budgetOverflowRate)} |`;
    const lines = [`A8: ${reports[0].probeCount} probes, ${reports[0].storyCount} stories; WP4→WP6; no vectors`,
      '| Budget | Bucket | N | EvidCov | GroupHit | Forbid | Ovfl |', '|---|---|---:|---|---|---|---|'];
    for (const budget of [1024, 2048]) {
      const [baseline, wp6] = reports.map(report => report.byBudget[budget]);
      lines.push(row(budget, 'ALL', baseline.overall, wp6.overall));
      for (const category of TASK_CATEGORIES) lines.push(row(budget, category, baseline.byCategory[category]!, wp6.byCategory[category]!));
    }
    console.log(lines.join('\n'));
    for (const budget of [1024, 2048]) {
      const wp6 = reports[1].byBudget[budget];
      expect(wp6.byCategory.epistemic_belief!.forbiddenRate).toBe(0);
      expect(wp6.overall.budgetOverflowRate).toBe(0);
    }
  }, 120000);
});

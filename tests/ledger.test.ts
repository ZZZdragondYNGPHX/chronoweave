import { describe, expect, it } from 'vitest';
import { captureLockedSnapshot, projectGraph } from '../src/core/ledger';
import { recall } from '../src/core/recall';
import { encodeWire } from '../src/core/wireEncoder';
import { createEmptyManualOverrides, type EntityNode, type EventNode, type FloorDelta, type GraphEdge } from '../src/types/graph';
const entity = (id: string, name = id): EntityNode => ({ id, name, kind: 'character', aliases: [], summary: name, firstFloor: 0, lastFloor: 0 });
const event: EventNode = { id: 'EV0', floorId: 0, swipeId: 0, modality: 'PLAN', atom: '承诺交钥匙', actorIds: ['E1'], targetIds: ['E2'], verbatimQuotes: [], salience: 1, openLoop: { id: 'L', description: '交钥匙', triggerCondition: '交接', status: 'open' } };
const edge: GraphEdge = { id: 'R', kind: 'STATE', fromId: 'E1', toId: 'E2', label: '钥匙归属', sourceFloor: 0, sourceSwipeId: 0, validFromFloor: 0, weight: 1 };
function delta(floorId: number, swipeId = 0, patch: Partial<FloorDelta> = {}): FloorDelta {
  return { key: `chat::${floorId}::${swipeId}`, chatId: 'chat', floorId, swipeId, inputHash: 'x', proseHash: 'x', mvuHash: 'x', extractedAt: 1, status: 'ok', upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [], invalidateEdgeIds: [], resolveLoopIds: [], ...patch };
}
const first = () => delta(0, 0, { upsertEntities: [entity('E1'), entity('E2')], upsertEvents: [event], upsertEdges: [edge] });
describe('manual event text projection', () => {
  const embedded: EventNode = { ...event, causalNotes: '等待交接', embedding: [1, 0] };
  it.each<Partial<EventNode>>([
    { atom: '归还钥匙' }, { causalNotes: '取消交接' }, { causalNotes: undefined },
  ])('invalidates stale embeddings for text patch %j', patch => {
    const overrides = createEmptyManualOverrides();
    overrides.eventPatches.EV0 = patch;
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [delta(0, 0, { upsertEvents: [embedded] })], overrides);
    expect(graph.events.get('EV0')).not.toHaveProperty('embedding');
    expect(embedded.embedding).toEqual([1, 0]);
    expect(overrides.eventPatches.EV0).toEqual(patch);
    expect(graph.manualOverrides.eventPatches.EV0).toEqual(patch);
  });
  it.each<Partial<EventNode>>([
    { verbatimQuotes: ['把钥匙给我'] }, { sceneTag: '书房' },
    { atom: embedded.atom, causalNotes: embedded.causalNotes },
    { atom: '归还钥匙', embedding: [0, 1] },
  ])('preserves unchanged or explicitly replaced embeddings for patch %j', patch => {
    const overrides = createEmptyManualOverrides();
    overrides.eventPatches.EV0 = patch;
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [delta(0, 0, { upsertEvents: [embedded] })], overrides);
    expect(graph.events.get('EV0')!.embedding).toEqual(patch.embedding ?? embedded.embedding);
  });
  it.each(['delta', 'patch', 'snapshot'] as const)('strips residual storyTime from %s without changing stored inputs', source => {
    const legacy = { storyTime: ' 黎明 ' };
    const input = delta(0, 0, { upsertEvents: [{ ...event, ...(source === 'delta' ? legacy : {}) }] });
    const overrides = createEmptyManualOverrides();
    if (source === 'patch') overrides.eventPatches.EV0 = { ...legacy, atom: event.atom };
    if (source === 'snapshot') overrides.lockedSnapshots!.events.EV0 = { ...event, ...legacy, locked: true };
    const saved = structuredClone({ input, overrides });
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [input], overrides);
    expect(graph.events.get('EV0')).not.toHaveProperty('storyTime');
    expect({ input, overrides }).toEqual(saved);
  });
});
describe('event-sourced projection', () => {
  it.each([0, 1])('scopes deleted event floor tombstones to the active Swipe after a replacement delta omits the event (Swipe %s)', swipeId => {
    const overrides = createEmptyManualOverrides();
    overrides.deletedEventIds = ['EV_0_0_removed'];
    const current = delta(0, swipeId, { upsertEvents: [{ ...event, id: 'public', swipeId }],
      evidenceSpans: [0, 1].map(index => ({ id: `SP_0_${swipeId}_${index}`, floorId: 0, swipeId,
        role: 'assistant', speaker: '', text: '公开送信及原始旁支正文', entityIds: [], eventIds: index === 0 ? ['public'] : [] })) });
    const later = delta(1, 0, { evidenceSpans: [{ id: 'SP_1_0_0', floorId: 1, swipeId: 0, role: 'assistant',
      speaker: '', text: '另一楼原文', entityIds: [], eventIds: [] }] });
    const graph = projectGraph('chat', [{ floorId: 0, swipeId }, { floorId: 1, swipeId: 0 }], [current, later], overrides);
    expect(graph.events.has('public')).toBe(true);
    expect([...graph.spans.keys()]).toEqual(swipeId === 0 ? ['SP_1_0_0'] : ['SP_0_1_0', 'SP_0_1_1', 'SP_1_0_0']);
    expect(current.evidenceSpans).toHaveLength(2);
  });

  it('orders floors, retains invalid edges and rolls back on swipe/deletion', () => {
    const later = delta(1, 0, { invalidateEdgeIds: [{ edgeId: 'R', invalidAtFloor: 1 }], resolveLoopIds: [{ eventId: 'EV0', status: 'resolved', resolvedAtFloor: 1 }] });
    const deltas = [later, first(), delta(1, 1)];
    const current = projectGraph('chat', [{ floorId: 1, swipeId: 0 }, { floorId: 0, swipeId: 0 }], deltas);
    expect(current.edges.size).toBe(1);
    expect(current.edges.get('R')!.invalidAtFloor).toBe(1);
    expect(current.events.get('EV0')!.openLoop!.status).toBe('resolved');
    for (const path of [[{ floorId: 0, swipeId: 0 }], [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 1 }]]) {
      const rolledBack = projectGraph('chat', path, deltas);
      expect(rolledBack.edges.get('R')!.invalidAtFloor).toBeUndefined();
      expect(rolledBack.events.get('EV0')!.openLoop!.status).toBe('open');
    }
    expect(deltas[0].invalidateEdgeIds).toHaveLength(1);
    expect(edge.invalidAtFloor).toBeUndefined();
  });
  it('replaces MVU retries idempotently and isolates chat IDs', () => {
    const retry = delta(0, 0, { extractedAt: 2, inputHash: 'new-mvu', upsertEntities: [entity('E1', '新状态')] });
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [first(), retry, { ...retry, chatId: 'other', extractedAt: 3 }]);
    expect(graph.entities.size).toBe(1);
    expect(graph.entities.get('E1')!.name).toBe('新状态');
    expect(graph.events.size).toBe(0);
  });
  it('applies transitive merges, patches, deletes and protects locked nodes', () => {
    const overrides = createEmptyManualOverrides();
    overrides.mergedEntities = { E2: 'E1', E3: 'E2' };
    overrides.entityPatches.E1 = { name: '手工名称', locked: true };
    overrides.lockedSnapshots!.events.EV0 = { ...event, locked: true };
    overrides.edgePatches.R = { label: '手工关系' };
    overrides.lockedSnapshots!.edges.R = { ...edge, label: '手工关系', locked: true };
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }], [first(), delta(1, 0, { upsertEntities: [entity('E1', '模型覆盖'), entity('E3')], upsertEvents: [{ ...event, atom: '模型覆盖' }], invalidateEdgeIds: [{ edgeId: 'R', invalidAtFloor: 1 }] })], overrides);
    expect(graph.entities.size).toBe(1);
    expect(graph.entities.get('E1')!.name).toBe('手工名称');
    expect(graph.entities.get('E1')!.aliases).toEqual(expect.arrayContaining(['E2', 'E3']));
    expect(graph.events.get('EV0')!.atom).toBe('承诺交钥匙');
    expect(graph.events.get('EV0')!.targetIds).toEqual(['E1']);
    expect(graph.edges.get('R')!.invalidAtFloor).toBeUndefined();
    expect(graph.edges.get('R')!.toId).toBe('E1');
    overrides.deletedEntityIds = ['E1'];
    const deleted = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [first()], overrides);
    expect(deleted.edges.size).toBe(0);
    expect(deleted.events.get('EV0')!.actorIds).toEqual([]);
  });
});

it('applies latest deltas, manual patches, then independent locked snapshots and releases on unlock', () => {
  const later = delta(1, 0, { upsertEntities: [entity('E1', '后续姓名')], upsertEvents: [{ ...event, atom: '后续事件' }], upsertEdges: [{ ...edge, label: '后续关系' }] });
  const path = [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }];
  const overrides = createEmptyManualOverrides(); overrides.entityPatches.E1 = { summary: '只改摘要' };
  const latest = projectGraph('chat', path, [first(), later], overrides);
  overrides.lockedSnapshots!.entities.E1 = { ...latest.entities.get('E1')!, locked: true };
  overrides.lockedSnapshots!.events.EV0 = { ...latest.events.get('EV0')!, locked: true };
  overrides.lockedSnapshots!.edges.R = { ...latest.edges.get('R')!, locked: true };
  const changed = { ...later, upsertEntities: [entity('E1', '更新姓名')], upsertEvents: [{ ...event, atom: '更新事件' }], upsertEdges: [{ ...edge, label: '更新关系' }] };
  const locked = projectGraph('chat', path, [first(), changed], overrides);
  expect(locked.entities.get('E1')).toMatchObject({ name: '后续姓名', summary: '只改摘要', locked: true });
  expect(locked.events.get('EV0')!.atom).toBe('后续事件'); expect(locked.edges.get('R')!.label).toBe('后续关系');
  overrides.lockedSnapshots = { entities: {}, events: {}, edges: {} };
  const unlocked = projectGraph('chat', path, [first(), changed], overrides);
  expect(unlocked.entities.get('E1')).toMatchObject({ name: '更新姓名', summary: '只改摘要' });
  expect(unlocked.events.get('EV0')!.atom).toBe('更新事件'); expect(unlocked.edges.get('R')!.label).toBe('更新关系');
  expect(overrides.entityPatches.E1).toEqual({ summary: '只改摘要' });
});

it('blocks shifted empty-hash deltas while keeping prose-edited and legacy stale deltas valid as ok', () => {
  const shifted = delta(0, 0, { proseHash: '', status: 'stale_edit', upsertEntities: [entity('E1'), entity('E2')], upsertEvents: [event], upsertEdges: [edge] });
  const legacyEdit = delta(1, 0, { status: 'stale_edit', proseHash: 'old', upsertEntities: [entity('E3')] });
  const legacyMvu = delta(2, 0, { status: 'stale_mvu', proseHash: 'old2', upsertEntities: [entity('E4')] });
  const overrides = createEmptyManualOverrides(); overrides.lockedSnapshots!.events.EV0 = { ...event, locked: true };
  const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }, { floorId: 2, swipeId: 0 }], [shifted, legacyEdit, legacyMvu], overrides, { currentProseHashes: new Map([[0, 'shifted'], [1, 'edited'], [2, 'edited2']]) });
  expect(graph.floorDeltaStatus.get(0)).toBe('stale_edit');
  expect(graph.floorDeltaStatus.get(1)).toBe('ok');
  expect(graph.floorDeltaStatus.get(2)).toBe('ok');
  expect([...graph.entities.keys()]).toEqual(['E3', 'E4']);
  expect(graph.events.size).toBe(0); expect(graph.edges.size).toBe(0); expect(graph.spans.size).toBe(0);
});

it('blocks locked snapshots from a shifted empty-hash update floor while preserving them across prose edits', () => {
  const later = delta(1, 0, { upsertEntities: [{ ...entity('E1'), summary: 'floor 1 summary', lastFloor: 1 }], resolveLoopIds: [{ eventId: event.id, status: 'resolved', resolvedAtFloor: 1 }], invalidateEdgeIds: [{ edgeId: edge.id, invalidAtFloor: 1 }] });
  const path = [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }], overrides = createEmptyManualOverrides(); const latest = projectGraph('chat', path, [first(), later]);
  overrides.lockedSnapshots!.entities.E1 = { ...latest.entities.get('E1')!, locked: true }; overrides.lockedSnapshots!.events.EV0 = { ...latest.events.get('EV0')!, locked: true }; overrides.lockedSnapshots!.edges.R = { ...latest.edges.get('R')!, locked: true };
  const edited = projectGraph('chat', path, [first(), later], overrides, { currentProseHashes: new Map([[0, 'x'], [1, 'edited']]) });
  expect(edited.entities.get('E1')!.summary).toBe('floor 1 summary'); expect(edited.events.get(event.id)!.openLoop!.status).toBe('resolved'); expect(edited.edges.get(edge.id)!.invalidAtFloor).toBe(1);
  const shifted = projectGraph('chat', path, [first(), { ...later, proseHash: '', status: 'stale_edit' }], overrides, { currentProseHashes: new Map([[0, 'x'], [1, 'shifted']]) });
  expect(shifted.entities.get('E1')!.summary).toBe('E1'); expect(shifted.events.get(event.id)!.openLoop!.status).toBe('open'); expect(shifted.edges.get(edge.id)!.invalidAtFloor).toBeUndefined();
});

it('validates every entity update swipe between firstFloor and lastFloor, including an unextracted middle swipe', () => {
  const middle = delta(1, 0, { upsertEntities: [{ ...entity('E1'), summary: 'middle', lastFloor: 1 }] });
  const last = delta(2, 0, { upsertEntities: [{ ...entity('E1'), summary: 'locked old summary', lastFloor: 2 }] });
  const path = [0, 1, 2].map(floorId => ({ floorId, swipeId: 0 })), deltas = [first(), middle, last];
  const overrides = createEmptyManualOverrides();
  overrides.lockedSnapshots!.entities.E1 = captureLockedSnapshot('entities', projectGraph('chat', path, deltas).entities.get('E1')!, path, deltas);
  const latest = { ...last, upsertEntities: [{ ...last.upsertEntities[0], summary: 'current delta summary' }] };
  expect(projectGraph('chat', path, [first(), middle, latest], overrides).entities.get('E1')!.summary).toBe('locked old summary');
  const swiped = path.map(entry => entry.floorId === 1 ? { ...entry, swipeId: 1 } : entry);
  const graph = projectGraph('chat', swiped, [first(), middle, latest], overrides);
  expect(graph.floorDeltaStatus.get(1)).toBe('unextracted'); expect(graph.entities.get('E1')!.summary).toBe('current delta summary');
  expect(graph.entities.get('E1')!.locked).toBeFalsy(); expect(graph.entities.get('E1')).not.toHaveProperty('lockPath');
});

it('blocks legacy snapshots when their update floor changes to an unextracted swipe', () => {
  const later = delta(2, 0, { upsertEntities: [{ ...entity('E1'), summary: 'SWIPE0_SUMMARY', lastFloor: 2 }], resolveLoopIds: [{ eventId: event.id, status: 'resolved', resolvedAtFloor: 2 }], invalidateEdgeIds: [{ edgeId: edge.id, invalidAtFloor: 2 }] });
  const paths = [{ floorId: 0, swipeId: 0 }, { floorId: 2, swipeId: 0 }];
  const before = projectGraph('chat', paths, [first(), later]), overrides = createEmptyManualOverrides();
  overrides.lockedSnapshots!.entities.E1 = { ...before.entities.get('E1')!, locked: true }; overrides.lockedSnapshots!.events.EV0 = { ...before.events.get('EV0')!, locked: true }; overrides.lockedSnapshots!.edges.R = { ...before.edges.get('R')!, locked: true };
  const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 2, swipeId: 1 }], [first(), later], overrides);
  expect(graph.entities.get('E1')!.summary).toBe('E1'); expect(graph.events.get('EV0')!.openLoop!.status).toBe('open'); expect(graph.edges.get('R')!.invalidAtFloor).toBeUndefined();
});

it('records direct and transitive merge sources in an entity lock path', () => {
  const paths = [0, 1, 2, 3].map(floorId => ({ floorId, swipeId: 0 }));
  const deltas = [delta(0, 0, { upsertEntities: [entity('A')] }),
    delta(1, 0, { upsertEntities: [{ ...entity('B'), firstFloor: 1, lastFloor: 1 }] }),
    delta(2, 0, { upsertEntities: [{ ...entity('C'), firstFloor: 2, lastFloor: 2 }] }),
    delta(3, 0, { upsertEntities: [{ ...entity('A'), lastFloor: 3 }] })];
  const overrides = createEmptyManualOverrides(); overrides.mergedEntities = { B: 'A', C: 'B' };
  const merged = projectGraph('chat', paths, deltas, overrides).entities.get('A')!;
  const snapshot = captureLockedSnapshot('entities', merged, paths, deltas, overrides.mergedEntities);
  expect(snapshot.lockPath).toEqual(paths);
  overrides.lockedSnapshots!.entities.A = snapshot;
  for (const floorId of [1, 2]) {
    const swiped = paths.map(path => path.floorId === floorId ? { ...path, swipeId: 1 } : path);
    const entity = projectGraph('chat', swiped, deltas, overrides).entities.get('A')!;
    expect(entity.locked).toBeFalsy(); expect(entity.aliases).not.toContain(floorId === 1 ? 'B' : 'C');
  }
});

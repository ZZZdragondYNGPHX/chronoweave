import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { GraphStorage } from '../src/core/storage';
import { canonicalJson, hashInput, hashJson, hashText } from '../src/core/hash';
import { createEmptyManualOverrides, type FloorDelta } from '../src/types/graph';
import { diffMvu, MvuObserver, readMvuSnapshot } from '../src/st/mvuObserver';
import { HostBridge } from '../src/st/hostBridge';
import { recall } from '../src/core/recall';
import { projectGraph } from '../src/core/ledger';
import { computeTruncationPlan } from '../src/st/truncator';
import { createDefaultSettings } from '../src/types/settings';
import { registerSecrets } from '../src/core/devLogger';
const delta = (chatId: string, floorId = 0): FloorDelta => ({ key: `${chatId}::${floorId}::0`, chatId, floorId, swipeId: 0, inputHash: 'in', proseHash: 'p', mvuHash: 'm', extractedAt: 1, status: 'ok', upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [], invalidateEdgeIds: [], resolveLoopIds: [] });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe('stable hashes and IndexedDB', () => {
  it('sorts object keys recursively while preserving arrays and input boundaries', () => {
    expect(canonicalJson({ z: { b: 2, a: 1 }, a: [2, 1] })).toBe('{"a":[2,1],"z":{"a":1,"b":2}}');
    expect(hashJson({ a: 1, b: 2 })).toBe(hashJson({ b: 2, a: 1 }));
    expect(hashInput('ab', { c: 1 })).not.toBe(hashInput('a', { bc: 1 }));
    expect(hashText('甲')).not.toBe(hashText('乙'));
  });
  it('persists chat-isolated deltas/overrides/recalls and atomically imports a replacement', async () => {
    const storage = new GraphStorage('storage-test', new IDBFactory());
    const old = delta('a');
    await storage.saveDelta(old);
    await storage.saveDelta(delta('b'));
    await storage.saveDelta({ ...old, inputHash: 'mvu-retry' });
    expect(await storage.getDeltas('a')).toHaveLength(1);
    expect((await storage.getDeltas('a'))[0].inputHash).toBe('mvu-retry');
    const overrides = createEmptyManualOverrides(); overrides.entityPatches.E = { name: 'manual', locked: true };
    await storage.saveOverrides('a', overrides);
    const settings = createDefaultSettings();
    const snapshot = recall(projectGraph('a', [], []), { queryText: '', recentTexts: [], truncationPlan: computeTruncationPlan([], settings), budget: settings.budget });
    await storage.saveRecall(snapshot);
    expect((await storage.getLatestRecall('a'))!.chatId).toBe('a');
    const json = await storage.exportJson('a');
    await storage.saveDelta(delta('a', 1));
    await storage.importJson(json, 'a');
    expect(await storage.getDeltas('a')).toHaveLength(1);
    expect(await storage.getLatestRecall('a')).toBeNull();
    expect(await storage.getOverrides('a')).toEqual(overrides);
    expect(await storage.getDeltas('b')).toHaveLength(1);
    await storage.importJson(json, 'copy');
    expect((await storage.getDeltas('copy'))[0].key).toBe('copy::0::0');
    const invalid = JSON.parse(json); invalid.deltas[0].evidenceSpans = null;
    await expect(storage.importJson(JSON.stringify(invalid), 'a')).rejects.toThrow('evidenceSpans');
    expect(await storage.getDeltas('a')).toHaveLength(1);
    await storage.close();
  });
});
it('redacts imported legacy Delta errors on export without rewriting stored history', async () => {
  const storage = new GraphStorage('legacy-error-export', new IDBFactory());
  const secret = 'legacy\\"credential/+punctuation';
  const errorMessage = `${secret} ${JSON.stringify(secret).slice(1, -1)} ${encodeURIComponent(secret)} Bearer legacy-auth-value`;
  const deltas = ['error', 'stale_mvu', 'ok'].map((status, floorId) => ({ ...delta('a', floorId), status, errorMessage }));
  await storage.importJson(JSON.stringify({ version: 1, chatId: 'a', exportedAt: 1, deltas, manualOverrides: createEmptyManualOverrides() }));
  registerSecrets([secret]);
  const json = await storage.exportJson('a');
  for (const exported of JSON.parse(json).deltas) expect(exported.errorMessage).toBe('[REDACTED] [REDACTED] [REDACTED] Bearer [REDACTED]');
  expect(json).not.toMatch(/credential|legacy-auth-value/);
  expect((await storage.getDeltas('a'))[0].errorMessage).toBe(errorMessage);
  await storage.close();
});

describe('MVU read-only observation', () => {
  it('reads and hashes stable snapshots, detects empty formats and computes deep/shallow diffs', async () => {
    const variables = { stat_data: { actor: { trust: 3 }, items: ['key'] } };
    vi.stubGlobal('Mvu', { getMvuData: () => variables });
    const snapshot = await readMvuSnapshot(0, { mes: 'text' });
    expect(snapshot.valid).toBe(true);
    snapshot.value!.actor = null;
    expect(variables.stat_data.actor).toEqual({ trust: 3 });
    expect(diffMvu({ actor: { trust: 1 } }, variables.stat_data)).toContain('actor.trust: 1 -> 3');
    expect(diffMvu({ actor: { trust: 1 } }, variables.stat_data, false)).toContain('"trust":3');
    expect(diffMvu({}, { missing: null })).toBe('missing: (absent) -> null');
    expect(diffMvu({ items: [1, 2] }, { items: [1, 3] })).toBe('items.1: 2 -> 3');
    vi.stubGlobal('Mvu', { getMvuData: () => ({ stat_data: {} }) });
    expect(await readMvuSnapshot(0, { mes: 'text' })).toMatchObject({ detected: true, valid: false });
    vi.unstubAllGlobals();
    expect(await readMvuSnapshot(0, { mes: '', variables: { x: 1 } })).toMatchObject({ valid: true, value: { x: 1 } });
  });
  it('debounces native MVU events, deduplicates hashes and detaches listeners', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, (...args: unknown[]) => void>();
    const context = { chatId: 'chat', chat: [{ mes: 'text', variables: { x: 1 } }], eventSource: { on: (name: string, callback: (...args: unknown[]) => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    vi.stubGlobal('Mvu', { events: { VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended' } });
    const onChange = vi.fn();
    const observer = new MvuObserver(new HostBridge(), () => 100, onChange, error => { throw error; });
    observer.start();
    await observer.track(new HostBridge().chatId!, 0, 0);
    context.chat[0].variables.x = 2;
    callbacks.get('mag_variable_update_ended')!(0);
    callbacks.get('mag_variable_update_ended')!(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(onChange).toHaveBeenCalledTimes(1);
    callbacks.get('mag_variable_update_ended')!(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(onChange).toHaveBeenCalledTimes(1);
    const cancel = new AbortController();
    const waiting = observer.waitForUpdate(new HostBridge().chatId!, 0, 0, 1000, cancel.signal);
    const assertion = expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    cancel.abort(); await assertion;
    observer.stop();
    expect(callbacks.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('attributes floorless MVU events by changed hashes and wakes only the matching chat/floor/swipe waiter', async () => {
  vi.useFakeTimers();
  const callbacks = new Map<string, (...args: unknown[]) => void>();
  const context = { chatId: 'chat', chat: [{ mes: 'floor 0', variables: { x: 1 }, swipe_id: 0 }, { mes: 'floor 1', variables: { x: 1 }, swipe_id: 2 }], eventSource: { on: (event: string, fn: (...args: unknown[]) => void) => { callbacks.set(event, fn); }, off: (event: string) => { callbacks.delete(event); } } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  vi.stubGlobal('Mvu', { events: { VARIABLE_UPDATE_ENDED: 'mvu-native' } });
  const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 10, change, error => { throw error; }); observer.start();
  await observer.track(host.chatId!, 0, 0); await observer.track(host.chatId!, 1, 2);
  const w0 = vi.fn(), w1 = vi.fn(), wrongSwipe = vi.fn();
  const waits = [observer.waitForUpdate(host.chatId!, 0, 0, 1000).then(w0), observer.waitForUpdate(host.chatId!, 1, 2, 1000).then(w1), observer.waitForUpdate(host.chatId!, 1, 1, 1000).then(wrongSwipe)];
  await vi.advanceTimersByTimeAsync(0);
  context.chat[1].variables = { x: 2 };
  callbacks.get('mvu-native')!({ stat_data: { x: 2 } }, { stat_data: { x: 1 } });
  await vi.advanceTimersByTimeAsync(10);
  expect(w0).not.toHaveBeenCalled(); expect(wrongSwipe).not.toHaveBeenCalled(); expect(w1).toHaveBeenCalledOnce();
  expect(change).toHaveBeenCalledOnce(); expect(change).toHaveBeenLastCalledWith(1, expect.objectContaining({ value: { x: 2 } }));
  callbacks.get('mvu-native')!({ stat_data: { x: 2 } }, { stat_data: { x: 1 } }); await vi.advanceTimersByTimeAsync(10); expect(change).toHaveBeenCalledOnce();
  observer.stop(); await Promise.all(waits); expect(vi.getTimerCount()).toBe(0);
});

it('rejects malformed optional fields and patches before replacing any stored rows', async () => {
  const { createFloorDelta } = await import('../src/core/extractor');
  const storage = new GraphStorage('invalid-optional-import', new IDBFactory());
  const saved = createFloorDelta({ chatId: 'a', floorId: 0, swipeId: 0, cleanedProse: '林有钥匙', previousProse: [], mvuSnapshot: null, graph: projectGraph('a', [], []), role: 'assistant', speaker: '林' }, JSON.stringify({ entities: [{ id: 'person', name: '林', kind: 'character', aliases: [], summary: '林' }], events: [{ id: 'event', modality: 'FACT', atom: '林有钥匙', actorIds: ['person'], targetIds: [], verbatimQuotes: [], mvuDiffNotes: ['x: 0 -> 1'] }], edges: [{ id: 'edge', kind: 'KNOWS', fromId: 'person', toId: 'event', label: '知道' }] }));
  await storage.saveDelta(saved);
  const overrides = createEmptyManualOverrides(); overrides.entityPatches.keep = { name: '原修正' }; await storage.saveOverrides('a', overrides);
  const settings = createDefaultSettings(), snapshot = recall(projectGraph('a', [], []), { queryText: '', recentTexts: [], truncationPlan: computeTruncationPlan([], settings), budget: settings.budget }); await storage.saveRecall(snapshot);
  const json = await storage.exportJson('a');
  const invalid: Array<(bundle: any) => void> = [
    b => { b.deltas[0].upsertEntities[0].aliases = [1]; },
    b => { b.deltas[0].upsertEntities[0].locked = 'yes'; },
    b => { b.deltas[0].upsertEntities[0].embedding = ['NaN']; },
    b => { b.deltas[0].upsertEvents[0].mvuDiffNotes = 'wrong'; },
    b => { b.deltas[0].upsertEvents[0].openLoop = []; },
    b => { b.deltas[0].upsertEvents[0].openLoop = { id: 'loop', description: 'ok', triggerCondition: [], status: 'open' }; },
    b => { b.deltas[0].upsertEvents[0].actorIds = {}; },
    b => { b.deltas[0].upsertEvents[0].targetIds = [null]; },
    b => { b.deltas[0].upsertEvents[0].verbatimQuotes = null; },
    b => { b.deltas[0].upsertEvents[0].causalNotes = 2; },
    b => { b.deltas[0].upsertEdges[0].invalidAtFloor = '1'; },
    b => { b.deltas[0].upsertEdges[0].detail = []; },
    b => { b.deltas[0].evidenceSpans[0].role = 'system'; },
    b => { b.deltas[0].evidenceSpans[0].speaker = null; },
    b => { b.deltas[0].evidenceSpans[0].entityIds = 1; },
    b => { b.deltas[0].evidenceSpans[0].eventIds = [2]; },
    b => { b.manualOverrides.entityPatches.E = { aliases: 'wrong' }; },
    b => { b.manualOverrides.eventPatches.EV = { mvuDiffNotes: { nested: [] } }; },
    b => { b.manualOverrides.eventPatches.EV = { openLoop: { status: 'open' } }; },
    b => { b.manualOverrides.eventPatches.EV = { embedding: [null] }; },
    b => { b.manualOverrides.edgePatches.R = { locked: [] }; },
    b => { b.manualOverrides.deletedEntityIds = [0]; },
    b => { b.manualOverrides.deletedEventIds = {}; },
    b => { b.manualOverrides.deletedEdgeIds = null; },
    b => { b.manualOverrides.mergedEntities = { source: [] }; },
  ];
  for (const mutate of invalid) {
    const bundle = JSON.parse(json); mutate(bundle);
    await expect(storage.importJson(JSON.stringify(bundle), 'a')).rejects.toThrow(/备份/);
    expect(await storage.getDeltas('a')).toEqual([saved]); expect(await storage.getOverrides('a')).toEqual(overrides); expect(await storage.getLatestRecall('a')).toEqual(snapshot);
  }
  await storage.close();
});

it('does not report unchanged recent floors as updates when observing a floorless event', async () => {
  vi.useFakeTimers();
  const callbacks = new Map<string, (...args: unknown[]) => void>();
  const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }, { mes: '1', variables: { y: 1 } }], eventSource: { on: (event: string, fn: (...args: unknown[]) => void) => { callbacks.set(event, fn); }, off: (event: string) => { callbacks.delete(event); } } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const changed = vi.fn(), observer = new MvuObserver(new HostBridge(), () => 0, changed, error => { throw error; }); observer.start();
  callbacks.get('VARIABLE_UPDATE_ENDED')!({ y: 1 }, { y: 1 }); await vi.advanceTimersByTimeAsync(0); expect(changed).not.toHaveBeenCalled(); observer.stop();
});

it('rejects duplicate floor/swipe deltas atomically, preserving original deltas, overrides and recalls', async () => {
  const storage = new GraphStorage('duplicate-delta-import', new IDBFactory());
  const original = delta('a'); await storage.saveDelta(original);
  const overrides = createEmptyManualOverrides(); overrides.entityPatches.E = { summary: 'keep' }; await storage.saveOverrides('a', overrides);
  const settings = createDefaultSettings();
  const snapshot = recall(projectGraph('a', [], []), { queryText: '', recentTexts: [], truncationPlan: computeTruncationPlan([], settings), budget: settings.budget }); await storage.saveRecall(snapshot);
  const bundle = JSON.parse(await storage.exportJson('a')); bundle.deltas.push({ ...bundle.deltas[0], inputHash: 'corrupt duplicate' });
  await expect(storage.importJson(JSON.stringify(bundle), 'a')).rejects.toThrow('重复楼层 Delta');
  expect(await storage.getDeltas('a')).toEqual([original]); expect(await storage.getOverrides('a')).toEqual(overrides); expect(await storage.getLatestRecall('a')).toEqual(snapshot);
  await storage.close();
});

it('validates complete locked snapshots and round-trips them without converting them to patches', async () => {
  const storage = new GraphStorage('snapshot-import', new IDBFactory());
  const overrides = createEmptyManualOverrides();
  overrides.lockedSnapshots!.entities.E = { id: 'E', name: '林', kind: 'character', aliases: [], summary: '锁住当前态', firstFloor: 0, lastFloor: 2, locked: true };
  Object.assign(overrides.lockedSnapshots!.entities.E, { lockPath: [{ floorId: 0, swipeId: 0 }, { floorId: 2, swipeId: 0 }] });
  await storage.saveOverrides('a', overrides);
  const json = await storage.exportJson('a'); await storage.importJson(json, 'b'); expect(await storage.getOverrides('b')).toEqual(overrides);
  for (const mutate of [
    (b: any) => { delete b.manualOverrides.lockedSnapshots.entities.E.summary; },
    (b: any) => { b.manualOverrides.lockedSnapshots.entities.E.id = 'wrong'; },
    (b: any) => { b.manualOverrides.lockedSnapshots.entities.E.locked = false; },
    (b: any) => { b.manualOverrides.lockedSnapshots.entities.E.lockPath = [{ floorId: 2, swipeId: -1 }]; },
    (b: any) => { b.manualOverrides.lockedSnapshots.entities.E.lockPath = [{ floorId: 2, swipeId: 0, unexpected: true }]; },
    (b: any) => { b.manualOverrides.lockedSnapshots.entities.E.lockPath = [{ floorId: 2, swipeId: 0 }, { floorId: 2, swipeId: 1 }]; },
  ]) {
    const bundle = JSON.parse(json); mutate(bundle); await expect(storage.importJson(JSON.stringify(bundle), 'b')).rejects.toThrow('备份');
    expect(await storage.getOverrides('b')).toEqual(overrides);
  }
  const legacySnapshot = JSON.parse(json); delete legacySnapshot.manualOverrides.lockedSnapshots.entities.E.lockPath; await expect(storage.importJson(JSON.stringify(legacySnapshot), 'legacy')).resolves.toBeUndefined();
  const old = JSON.parse(json); delete old.manualOverrides.lockedSnapshots; await expect(storage.importJson(JSON.stringify(old), 'c')).resolves.toBeUndefined();
  await storage.close();
});

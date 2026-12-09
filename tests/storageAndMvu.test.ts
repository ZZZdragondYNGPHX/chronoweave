import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBIndex } from 'fake-indexeddb';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { canonicalJson, hashInput, hashJson, hashText } from '../src/core/hash';
import { createEmptyManualOverrides, type ChapterSummaryNode, type EventNode, type FloorDelta } from '../src/types/graph';
import { diffMvu, MvuObserver, readMvuSnapshot } from '../src/st/mvuObserver';
import { HostBridge } from '../src/st/hostBridge';
import { recall } from '../src/core/recall';
import { buildEventRedaction, collectDeletedEventFloors, projectGraph, resolveSourceEvent } from '../src/core/ledger';
import { computeTruncationPlan } from '../src/st/truncator';
import { createDefaultSettings } from '../src/types/settings';
import { registerSecrets } from '../src/core/devLogger';
const delta = (chatId: string, floorId = 0): FloorDelta => ({ key: `${chatId}::${floorId}::0`, chatId, floorId, swipeId: 0, inputHash: 'in', proseHash: 'p', mvuHash: 'm', extractedAt: 1, status: 'ok', upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [], invalidateEdgeIds: [], resolveLoopIds: [] });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe('stable hashes and IndexedDB', () => {
  it('validates every redaction field with a strict whitelist and accepts legacy records', async () => {
    const storage = new GraphStorage('redaction-schema', new IDBFactory());
    try {
      const overrides = createEmptyManualOverrides();
      const complete = { eventId: 'secret', floorId: 1, swipeId: 2, proseHash: 'hash', atom: '摘要',
        actorIds: ['a'], targetIds: ['b'], secretTexts: ['原因', '原话'], triggerCondition: '暗号' };
      overrides.deletedEventRedactions = [complete, { atom: 'legacy' }, { proseHash: 'legacy' }, { eventId: 'id-only' }, { secretTexts: ['secret'] }];
      await storage.saveOverrides('a', overrides);
      const bundle = parseExportBundle(await storage.exportJson('a'));
      expect(bundle.manualOverrides.deletedEventRedactions).toEqual(overrides.deletedEventRedactions);
      for (const [field, value] of Object.entries({ eventId: 1, proseHash: null, floorId: -1, swipeId: 0.5, atom: [],
        actorIds: [1], targetIds: 'b', secretTexts: [false], triggerCondition: {}, unknown: 'x' })) {
        const invalid = structuredClone(bundle);
        invalid.manualOverrides.deletedEventRedactions = [{ ...complete, [field]: value }];
        expect(() => parseExportBundle(JSON.stringify(invalid)), field).toThrow('deletedEventRedactions');
      }
      expect(() => parseExportBundle(JSON.stringify({ ...bundle, manualOverrides: {
        ...overrides, deletedEventRedactions: [{ floorId: 1, actorIds: [] }],
      } }))).toThrow('deletedEventRedactions');
    } finally { await storage.close(); }
  });

  it.each([false, true])('imports patched and locked-only deleted events without reviving original atoms or invalid paths (modern=%s)', async modern => {
    const storage = new GraphStorage('redaction-import', new IDBFactory());
    try {
      const source = delta('a'), invalid = { ...delta('a', 1), proseHash: '' };
      const deleted: EventNode = { id: 'patched', floorId: 0, swipeId: 0, modality: 'FACT',
        actorIds: ['a'], targetIds: [], atom: '原摘要 A', verbatimQuotes: [], salience: 1 };
      source.upsertEvents = [deleted];
      invalid.upsertEvents = [{ ...deleted, id: 'invalid', floorId: 1 }];
      const overrides = createEmptyManualOverrides();
      overrides.deletedEventIds = ['patched', 'locked-only', 'invalid', 'no-delta'];
      overrides.eventPatches.patched = { atom: '修正摘要 B', causalNotes: '修正原因', openLoop: {
        id: 'loop', description: '密约', triggerCondition: '暗号', status: 'open',
      } };
      overrides.lockedSnapshots!.events = Object.fromEntries([
        { ...deleted, id: 'locked-only', atom: '锁定秘密', sceneTag: '密室', locked: true },
        { ...invalid.upsertEvents[0], locked: true },
        { ...deleted, id: 'no-delta', floorId: 2, atom: '无哈希秘密', locked: true },
      ].map(event => [event.id, event]));
      if (modern) overrides.deletedEventRedactions = [buildEventRedaction({ ...deleted, ...overrides.eventPatches.patched }, source.proseHash)];
      await storage.importJson(JSON.stringify({ version: 1, chatId: 'a', exportedAt: 1, deltas: [source, invalid], manualOverrides: overrides }));
      const saved = await storage.getOverrides('a');
      expect(saved.deletedEventPaths).toEqual(['0:0', '2:0']);
      expect(saved.deletedEventRedactions).toHaveLength(3);
      expect(saved.deletedEventRedactions!.find(redaction => redaction.eventId === 'patched')).toMatchObject({
        atom: '修正摘要 B', secretTexts: ['修正原因', '密约'], triggerCondition: '暗号', floorId: 0, swipeId: 0,
      });
      expect(saved.deletedEventRedactions!.find(redaction => redaction.eventId === 'no-delta')).not.toHaveProperty('proseHash');
      expect(JSON.stringify(saved.deletedEventRedactions)).not.toMatch(/原摘要 A|invalid/);
      const projected = projectGraph('a', [0, 1, 2].map(floorId => ({ floorId, swipeId: 0 })), [source, invalid], saved);
      expect([...collectDeletedEventFloors(projected, [source, invalid])]).toEqual([0, 2]);
      await storage.importJson(await storage.exportJson('a'), 'copy');
      expect((await storage.getOverrides('copy')).deletedEventRedactions).toEqual(saved.deletedEventRedactions);
    } finally { await storage.close(); }
  });

  it('moves deleted-event redactions to their original hashes before invalidating floor coordinates in one transaction', async () => {
    const storage = new GraphStorage('redaction-invalidation', new IDBFactory());
    try {
      const shifted = delta('a', 1), locked = delta('a', 2);
      const deleted: EventNode = { id: 'legacy', floorId: 1, swipeId: 0, modality: 'FACT',
        actorIds: [], targetIds: [], atom: '原文秘密', verbatimQuotes: [], salience: 1 };
      shifted.proseHash = 'shifted-hash'; shifted.upsertEvents = [deleted];
      locked.proseHash = 'locked-hash';
      const overrides = createEmptyManualOverrides();
      overrides.deletedEventIds = ['early', 'legacy', 'snapshot', 'modern', 'EV_3_0_absent'];
      overrides.eventPatches.legacy = { atom: '人工修正秘密' };
      overrides.floorTimeMarks = { '0:0': { days: 1 }, '1:0': { days: 2 } };
      overrides.deletedEventPaths = ['0:0', '1:0', '3:1'];
      overrides.lockedSnapshots!.events.snapshot = { ...deleted, id: 'snapshot', floorId: 2, locked: true };
      overrides.deletedEventRedactions = [
        { eventId: 'early', floorId: 0, swipeId: 0, atom: '保留', proseHash: 'early-hash' },
        { eventId: 'modern', floorId: 1, swipeId: 0, atom: '现代秘密' },
        { floorId: 3, swipeId: 0, atom: '无来源秘密' },
      ];
      await storage.saveDeltas([delta('a'), shifted, locked]); await storage.saveOverrides('a', overrides);
      expect(await storage.invalidateDeltasFromFloor('a', 1)).toEqual([shifted.key, locked.key]);
      const saved = await storage.getOverrides('a');
      expect(saved.deletedEventIds).toEqual(['early']);
      expect(saved.deletedEventPaths).toEqual(['0:0']);
      expect(saved.floorTimeMarks).toEqual({ '0:0': { days: 1 } });
      expect(saved.deletedEventRedactions).toHaveLength(4);
      expect(saved.deletedEventRedactions![0]).toMatchObject({ eventId: 'early', floorId: 0, swipeId: 0, proseHash: 'early-hash' });
      expect(saved.deletedEventRedactions!.find(redaction => redaction.atom === '人工修正秘密')).toMatchObject({ proseHash: 'shifted-hash' });
      expect(saved.deletedEventRedactions!.find(redaction => redaction.atom === '原文秘密')).toMatchObject({ proseHash: 'locked-hash' });
      expect(saved.deletedEventRedactions!.find(redaction => redaction.atom === '现代秘密')).toMatchObject({ proseHash: 'shifted-hash' });
      for (const redaction of saved.deletedEventRedactions!.slice(1)) {
        expect(redaction).not.toHaveProperty('floorId'); expect(redaction).not.toHaveProperty('swipeId');
        expect(redaction).not.toHaveProperty('eventId');
        expect(redaction.proseHash).toBeTruthy();
      }
      expect((await storage.getDeltas('a')).slice(1).every(delta => delta.proseHash === '' && delta.status === 'stale_edit')).toBe(true);
    } finally { await storage.close(); }
  });

  it('round 9 B1/B2/B3/B6/H1: prioritizes fallback and delta hashes over stale redactions and strips eventId on unpin', async () => {
    const storage = new GraphStorage('r9-invalidation', new IDBFactory());
    try {
      const d1 = { ...delta('a', 1), proseHash: 'delta-v2' };
      const ev1: EventNode = { id: 'EV_1_0_0', floorId: 1, swipeId: 0, modality: 'FACT',
        actorIds: ['keeper'], targetIds: [], atom: '旧Delta摘要', verbatimQuotes: ['旧原话'], salience: 1 };
      d1.upsertEvents = [ev1];
      const overrides = createEmptyManualOverrides();
      overrides.deletedEventIds = ['snap-nodelta', 'edited-ev', 'v1-patch', 'h1-locked'];
      overrides.lockedSnapshots!.events['snap-nodelta'] = { ...ev1, id: 'snap-nodelta', floorId: 2, atom: '无Delta锁定秘密', locked: true };
      overrides.lockedSnapshots!.events['h1-locked'] = { ...ev1, id: 'h1-locked', floorId: 1, atom: '锁定摘要B', causalNotes: '锁定原因B', locked: true };
      overrides.eventPatches['v1-patch'] = { id: 'v1-patch', floorId: 1, swipeId: 0, atom: '旧v1补丁秘密', causalNotes: '旧v1原因', locked: true };
      overrides.deletedEventRedactions = [
        { eventId: 'edited-ev', floorId: 1, swipeId: 0, atom: '已编辑秘密', proseHash: 'stale-v1' },
      ];
      await storage.saveDeltas([delta('a', 0), d1]);
      await storage.saveOverrides('a', overrides);
      // B2 without fallback: prefers delta.proseHash ('delta-v2') over stale redaction.proseHash ('stale-v1')
      // B1 with fallback: supplies real hash for floor 2 without any delta, and overrides floor 1 if edited in-place
      const fallback = new Map([['1:0', 'live-edit-v3'], ['2:0', 'nodelta-hash']]);
      await storage.invalidateDeltasFromFloor('a', 1, fallback);
      const saved = await storage.getOverrides('a');
      expect(saved.deletedEventIds).toEqual([]);
      expect(saved.lockedSnapshots?.events).toEqual({});
      expect(saved.eventPatches).toEqual({});
      expect(saved.deletedEventRedactions).toHaveLength(4);
      expect(saved.deletedEventRedactions!.find(r => r.atom === '无Delta锁定秘密')).toMatchObject({ proseHash: 'nodelta-hash' });
      expect(saved.deletedEventRedactions!.find(r => r.atom === '已编辑秘密')).toMatchObject({ proseHash: 'live-edit-v3' });
      expect(saved.deletedEventRedactions!.find(r => r.atom === '旧v1补丁秘密')).toMatchObject({ proseHash: 'live-edit-v3', secretTexts: ['旧v1原因'] });
      expect(saved.deletedEventRedactions!.find(r => r.atom === '锁定摘要B')).toMatchObject({ proseHash: 'live-edit-v3', secretTexts: ['锁定原因B', '旧原话'] });
      for (const r of saved.deletedEventRedactions!) {
        expect(r).not.toHaveProperty('floorId');
        expect(r).not.toHaveProperty('swipeId');
        expect(r).not.toHaveProperty('eventId');
      }
      // Also verify delta.proseHash beats stale redaction.proseHash when fallbackProseHashes is omitted
      const overrides2 = createEmptyManualOverrides();
      overrides2.deletedEventRedactions = [{ eventId: 'ev', floorId: 0, swipeId: 0, atom: '重抽秘密', proseHash: 'before-reextract' }];
      await storage.saveDelta({ ...delta('b', 0), proseHash: 'after-reextract' });
      await storage.saveOverrides('b', overrides2);
      await storage.invalidateDeltasFromFloor('b', 0);
      const savedB = await storage.getOverrides('b');
      expect(savedB.deletedEventRedactions).toEqual([{ atom: '重抽秘密', proseHash: 'after-reextract' }]);
    } finally { await storage.close(); }
  });

  it('round 9 B6/H1/H2/H3: normalizes legacy imports by priority, cleans stale coordinates, upgrades coarse redactions and strips empty proseHash', async () => {
    const storage = new GraphStorage('r9-import-normalize', new IDBFactory());
    try {
      const validDelta: FloorDelta = {
        ...delta('a', 0),
        proseHash: 'p0',
        upsertEvents: [
          { id: 'ev-h1', floorId: 0, swipeId: 0, modality: 'FACT', actorIds: ['keeper'], targetIds: [], atom: '旧Delta摘要A', causalNotes: '旧原因A', verbatimQuotes: [], salience: 1 },
          { id: 'ev-coarse', floorId: 0, swipeId: 0, modality: 'FACT', actorIds: ['keeper'], targetIds: [], atom: '粗粒度密约', causalNotes: '详细原因', verbatimQuotes: ['密语原话'], salience: 1 },
        ],
      };
      const staleDelta: FloorDelta = {
        ...delta('a', 1),
        proseHash: '',
        status: 'stale_edit',
        upsertEvents: [
          { id: 'stale-in-delta', floorId: 1, swipeId: 0, modality: 'FACT', actorIds: [], targetIds: [], atom: '已失效秘密', verbatimQuotes: [], salience: 1 },
        ],
      };
      const overrides = createEmptyManualOverrides();
      overrides.deletedEventIds = ['ev-h1', 'ev-coarse', 'v1-full-patch', 'stale-in-delta', 'EV_1_0_stale_only'];
      overrides.deletedEventPaths = ['0:0', '1:0'];
      // H1: locked snapshot B overrides delta A
      overrides.lockedSnapshots!.events['ev-h1'] = {
        id: 'ev-h1', floorId: 0, swipeId: 0, modality: 'FACT', actorIds: ['keeper'], targetIds: [],
        atom: '有效锁定摘要B', causalNotes: '锁定原因B', verbatimQuotes: [], salience: 1, locked: true,
      };
      overrides.lockedSnapshots!.events['stale-in-delta'] = { ...staleDelta.upsertEvents[0], locked: true };
      overrides.eventPatches['EV_1_0_stale_only'] = { atom: '已失效补丁' };
      // B6: complete v1 lock patch without delta upsertEvent and without optional arrays
      overrides.eventPatches['v1-full-patch'] = {
        id: 'v1-full-patch', floorId: 0, swipeId: 0, atom: '完整v1补丁秘密', causalNotes: 'v1隐藏原因', locked: true,
      };
      // H3: coarse legacy redactions + empty proseHash entries + unrelated shifted redaction
      overrides.deletedEventRedactions = [
        { atom: '粗粒度密约' },
        { proseHash: '', atom: '粗粒度密约' },
        { eventId: 'anchored-empty', floorId: 2, swipeId: 0, proseHash: '', atom: '锚定空哈希' },
        { proseHash: '', atom: '孤立空哈希' },
        { proseHash: 'other-shifted-hash', atom: '粗粒度密约' },
      ];
      expect(resolveSourceEvent('ev-h1', [validDelta], overrides)?.event.atom).toBe('有效锁定摘要B');
      expect(resolveSourceEvent('v1-full-patch', [validDelta], overrides)).toMatchObject({
        proseHash: 'p0',
        event: { id: 'v1-full-patch', floorId: 0, swipeId: 0, atom: '完整v1补丁秘密', actorIds: [], targetIds: [], verbatimQuotes: [] },
      });
      await storage.importJson(JSON.stringify({ version: 1, chatId: 'a', exportedAt: 1, deltas: [validDelta, staleDelta], manualOverrides: overrides }));
      const saved = await storage.getOverrides('a');
      // H2: stale coordinate IDs, paths, snapshots and patches cleaned
      expect(saved.deletedEventIds).toEqual(['ev-h1', 'ev-coarse', 'v1-full-patch']);
      expect(saved.deletedEventPaths).toEqual(['0:0']);
      expect(saved.lockedSnapshots!.events).not.toHaveProperty('stale-in-delta');
      expect(saved.eventPatches).not.toHaveProperty('EV_1_0_stale_only');
      // H1: locked snapshot B wins over delta A
      expect(saved.deletedEventRedactions!.find(r => r.eventId === 'ev-h1')).toMatchObject({
        floorId: 0, swipeId: 0, proseHash: 'p0', atom: '有效锁定摘要B', secretTexts: ['锁定原因B'],
      });
      expect(JSON.stringify(saved.deletedEventRedactions)).not.toMatch(/旧Delta摘要A|旧原因A|已失效秘密|孤立空哈希/);
      // B6: complete v1 lock patch backfilled with default arrays and delta proseHash
      expect(saved.deletedEventRedactions!.find(r => r.eventId === 'v1-full-patch')).toMatchObject({
        floorId: 0, swipeId: 0, proseHash: 'p0', atom: '完整v1补丁秘密', actorIds: [], targetIds: [], secretTexts: ['v1隐藏原因'],
      });
      // H3: coarse redactions upgraded in-place without duplicates, anchored empty proseHash stripped, unrelated shifted kept
      const coarseMatches = saved.deletedEventRedactions!.filter(r => r.atom === '粗粒度密约');
      expect(coarseMatches).toHaveLength(2);
      expect(coarseMatches.find(r => r.eventId === 'ev-coarse')).toMatchObject({
        floorId: 0, swipeId: 0, proseHash: 'p0', secretTexts: ['详细原因', '密语原话'],
      });
      expect(coarseMatches.find(r => r.proseHash === 'other-shifted-hash')).toEqual({ proseHash: 'other-shifted-hash', atom: '粗粒度密约' });
      const anchoredEmpty = saved.deletedEventRedactions!.find(r => r.eventId === 'anchored-empty')!;
      expect(anchoredEmpty).toEqual({ eventId: 'anchored-empty', floorId: 2, swipeId: 0, atom: '锚定空哈希' });
      expect(anchoredEmpty).not.toHaveProperty('proseHash');
    } finally { await storage.close(); }
  });

  it('round-trips optional deleted event paths and redactions, omits empty arrays and preserves legacy override exports', async () => {
    const storage = new GraphStorage('deleted-event-paths', new IDBFactory());
    try {
      const legacy = createEmptyManualOverrides();
      await storage.saveOverrides('a', legacy);
      const original = JSON.parse(await storage.exportJson('a'));
      expect(original.manualOverrides).toEqual(legacy);
      expect(original.manualOverrides).not.toHaveProperty('deletedEventPaths');
      expect(original.manualOverrides).not.toHaveProperty('deletedEventRedactions');
      await storage.saveOverrides('a', { ...legacy, deletedEventPaths: [], deletedEventRedactions: [] });
      expect(JSON.stringify(JSON.parse(await storage.exportJson('a')).manualOverrides)).toBe(JSON.stringify(original.manualOverrides));
      const redactions = [{ proseHash: 'hash' }, { atom: '旧事实' }, { proseHash: 'both', atom: '另一事实' }];
      await storage.saveOverrides('a', { ...legacy, deletedEventIds: ['legacy-north'], deletedEventPaths: ['0:0', '12:3'], deletedEventRedactions: redactions });
      const json = await storage.exportJson('a'), bundle = parseExportBundle(json);
      expect(bundle.manualOverrides.deletedEventPaths).toEqual(['0:0', '12:3']);
      expect(bundle.manualOverrides.deletedEventRedactions).toEqual(redactions);
      await storage.importJson(json, 'copy');
      expect((await storage.getOverrides('copy')).deletedEventPaths).toEqual(['0:0', '12:3']);
      expect((await storage.getOverrides('copy')).deletedEventRedactions).toEqual(redactions);
      for (const value of [null, {}, '0:0', [0], ['-1:0'], ['1:-1'], ['1:2:3'], ['1.5:0']]) {
        const invalid = structuredClone(bundle) as unknown as { manualOverrides: { deletedEventPaths: unknown } };
        invalid.manualOverrides.deletedEventPaths = value;
        expect(() => parseExportBundle(JSON.stringify(invalid)), JSON.stringify(value)).toThrow('deletedEventPaths');
      }
      delete bundle.manualOverrides.deletedEventPaths;
      delete bundle.manualOverrides.deletedEventRedactions;
      expect(parseExportBundle(JSON.stringify({ ...bundle, manualOverrides: { ...bundle.manualOverrides, deletedEventRedactions: [] } })).manualOverrides.deletedEventRedactions).toEqual([]);
      await storage.importJson(JSON.stringify(bundle), 'legacy');
      expect(await storage.getOverrides('legacy')).not.toHaveProperty('deletedEventPaths');
      expect(await storage.getOverrides('legacy')).not.toHaveProperty('deletedEventRedactions');
    } finally { await storage.close(); }
  });

  it('skips embedding reads for zero or metadata-only chapters and reads chapter vectors only through their floor keys', async () => {
    const storage = new GraphStorage('chapter-vector-reads', new IDBFactory());
    try {
      const source = delta('a');
      source.upsertEntities = [{ id: 'person', kind: 'character', name: '林', aliases: [], summary: '', firstFloor: 0, lastFloor: 0, embedding: [1, 0] }];
      source.upsertEvents = [{ id: 'event', floorId: 0, swipeId: 0, modality: 'FACT', actorIds: ['person'], targetIds: [], atom: '公开事实', salience: 1, verbatimQuotes: [], embedding: [0, 1] }];
      source.evidenceSpans = [{ id: 'span', floorId: 0, swipeId: 0, role: 'assistant', speaker: '', text: '原文', eventIds: ['event'], entityIds: [], embedding: [1, 1] }];
      await storage.saveDelta(source);
      const chapter = (id: string, floor: number, embedding: number[], chatId = 'a'): ChapterSummaryNode => ({
        id, chatId, floorStart: floor, floorEnd: floor, status: 'ok', createdAt: 1000, title: id, summary: '摘要',
        sourceDeltaHash: '', swipeSignature: '', netStateChanges: [], keyEntityIds: [], milestoneEventIds: [], embedding,
      });
      const chapters = [chapter('later', 2, [0, 1]), chapter('earlier', 1, [1, 0])];
      const db = await storage['open']();
      const transactions = vi.spyOn(db, 'transaction'), reads = vi.spyOn(IDBIndex.prototype, 'getAll');
      try {
        expect(await storage.getChapters('a')).toEqual([]);
        expect(transactions.mock.calls).toEqual([[['chapters', 'embeddings'], 'readonly']]);
        expect(reads.mock.contexts.every(index => (index as IDBIndex).objectStore.name !== 'embeddings')).toBe(true);
        for (const value of [...chapters, chapter('earlier', 1, [9, 9], 'b')]) await storage.saveChapter(value);
        transactions.mockClear(); reads.mockClear();
        const light = await storage.getChapters('a', { includeEmbeddings: false });
        expect(light.map(value => value.id)).toEqual(['earlier', 'later']);
        expect(light.every(value => !Object.hasOwn(value, 'embedding'))).toBe(true);
        expect(transactions.mock.calls).toEqual([[['chapters'], 'readonly']]);
        transactions.mockClear(); reads.mockClear();
        expect(await storage.getChapters('a')).toEqual([chapters[1], chapters[0]]);
        expect(transactions.mock.calls).toEqual([[['chapters', 'embeddings'], 'readonly']]);
        expect(reads.mock.calls.map((args, index) => {
          const context = reads.mock.contexts[index] as IDBIndex;
          return [context.objectStore.name, context.name, args[0]];
        }))
          .toEqual([['chapters', 'chatId', 'a'],
            ['embeddings', 'floorKey', JSON.stringify(['a', 'chapter', 'earlier'])],
            ['embeddings', 'floorKey', JSON.stringify(['a', 'chapter', 'later'])]]);
      } finally { reads.mockRestore(); transactions.mockRestore(); }
    } finally { await storage.close(); }
  });

  it('exports an atomic chapter and vector snapshot during a concurrent save with the same createdAt', async () => {
    const storage = new GraphStorage('chapter-export-snapshot', new IDBFactory());
    let save: Promise<void> | undefined;
    const original: ChapterSummaryNode = { id: 'CH_1_1', chatId: 'a', floorStart: 1, floorEnd: 1, status: 'ok', createdAt: 1000,
      title: '章节', summary: '旧摘要', sourceDeltaHash: '', swipeSignature: '', netStateChanges: [], keyEntityIds: [],
      milestoneEventIds: [], embedding: [1, 0.5] };
    const updated = { ...original, summary: '新摘要', embedding: [-1, -0.5] };
    const getAll = IDBIndex.prototype.getAll;
    try {
      await storage.saveChapter(original);
      const reads = vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function (this: IDBIndex, ...args) {
        const request = getAll.apply(this, args);
        if (this.objectStore.name === 'chapters') request.addEventListener('success', () => {
          save ??= storage.saveChapter(updated);
        }, { once: true });
        return request;
      });
      try {
        const bundle = parseExportBundle(await storage.exportJson('a', { includeEmbeddings: true }));
        expect(save).toBeDefined();
        expect(bundle.chapters).toEqual([original]);
        await save;
      } finally { reads.mockRestore(); }
      expect(await storage.getChapters('a')).toEqual([updated]);
    } finally { await save; await storage.close(); }
  });

  it('serializes override updates against the latest record and initializes missing records', async () => {
    const storage = new GraphStorage('atomic-overrides', new IDBFactory());
    try {
      const initial = await storage.updateOverrides('a', overrides => { overrides.floorTimeMarks!['0:0'] = { days: 5 }; });
      expect(initial).toEqual({ ...createEmptyManualOverrides(), floorTimeMarks: { '0:0': { days: 5 } } });
      await Promise.all([
        storage.updateOverrides('a', overrides => { overrides.deletedEventIds.push('first'); }),
        storage.updateOverrides('a', overrides => { overrides.deletedEventIds.push('second'); }),
      ]);
      expect(await storage.getOverrides('a')).toEqual({ ...initial, deletedEventIds: ['first', 'second'] });
      expect(await storage.getOverrides('b')).toEqual(createEmptyManualOverrides());
    } finally { await storage.close(); }
  });

  it('aborts an override update if its updater throws', async () => {
    const storage = new GraphStorage('aborted-overrides', new IDBFactory());
    try {
      const original = createEmptyManualOverrides();
      await storage.saveOverrides('a', original);
      await expect(storage.updateOverrides('a', overrides => {
        overrides.deletedEventIds.push('discarded');
        throw new Error('invalid override');
      })).rejects.toThrow('invalid override');
      expect(await storage.getOverrides('a')).toEqual(original);
    } finally { await storage.close(); }
  });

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
  it.each([undefined, {}])('waits past inherited variables after tracking an invalid new-floor snapshot: %j', async variables => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } as unknown }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      context.chat.push({ mes: 'new', variables });
      await observer.track(host.chatId!, 1, 0);
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 1, 0, 500).then(finished);
      await vi.advanceTimersByTimeAsync(0);
      context.chat[1].variables = { x: 1 };
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(110);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(false);
      expect(finished).not.toHaveBeenCalled(); expect(change).not.toHaveBeenCalled();
      context.chat[1].variables = { x: 2 };
      await vi.advanceTimersByTimeAsync(11); await waiting;
      expect(change).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ value: { x: 2 } }));
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(true);
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['new floor', 'replacement', 'tracked replacement'])('compares a %s with the nearest valid MVU floor across a plain-text gap', async kind => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }, { mes: 'user', variables: undefined as unknown }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    if (kind !== 'new floor') context.chat.push({ mes: 'old', variables: { x: 3 } });
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      if (kind !== 'new floor') await observer.track(host.chatId!, 2, 0);
      context.chat[2] = { mes: 'new body', variables: { x: 1 } };
      if (kind === 'tracked replacement') await observer.track(host.chatId!, 2, 0);
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(0);
      expect(observer.hasCompletedUpdate(host.chatId!, 2, 0)).toBe(false);
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 2, 0, 500).then(finished);
      await vi.advanceTimersByTimeAsync(110);
      expect(finished).not.toHaveBeenCalled(); expect(change).not.toHaveBeenCalled();
      context.chat[2].variables = { x: 2 };
      await vi.advanceTimersByTimeAsync(11); await waiting;
      expect(observer.hasCompletedUpdate(host.chatId!, 2, 0)).toBe(true);
      expect(change).toHaveBeenCalledExactlyOnceWith(2, expect.objectContaining({ value: { x: 2 } }));
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it('wakes only waiters bound to the current message object at the same floor and swipe', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: 'old', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), observer = new MvuObserver(host, () => 0, vi.fn(), error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      const oldFinished = vi.fn(), oldWait = observer.waitForUpdate(host.chatId!, 0, 0, 500).then(oldFinished);
      context.chat[0] = { mes: 'replacement', variables: { x: 1 } };
      const currentFinished = vi.fn(), currentWait = observer.waitForUpdate(host.chatId!, 0, 0, 500).then(currentFinished);
      await vi.advanceTimersByTimeAsync(0);
      context.chat[0].variables = { x: 2 };
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(0); await currentWait;
      expect(currentFinished).toHaveBeenCalledOnce(); expect(oldFinished).not.toHaveBeenCalled();
      observer.stop(); await oldWait;
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([0, 1])('does not confirm an unchanged floor at 260ms when floor %i changed in the event', async changedFloor => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }, { mes: '1', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), observer = new MvuObserver(host, () => 0, vi.fn(), error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0); await observer.track(host.chatId!, 1, 0);
      const unchangedFloor = 1 - changedFloor, finished = vi.fn();
      const waiting = observer.waitForUpdate(host.chatId!, unchangedFloor, 0, 500).then(finished);
      context.chat[changedFloor].variables = { x: 2 }; callbacks.get('mag_variable_update_ended')!();
      await vi.advanceTimersByTimeAsync(260);
      expect(observer.hasCompletedUpdate(host.chatId!, changedFloor, 0)).toBe(true);
      expect(observer.hasCompletedUpdate(host.chatId!, unchangedFloor, 0)).toBe(false);
      expect(finished).not.toHaveBeenCalled();
      observer.stop(); await waiting;
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps the 260ms confirmation deadline when another floor emits an event at 250ms', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }, { mes: '1', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0); await observer.track(host.chatId!, 1, 0);
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 0, 0, 300).then(finished);
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(250);
      context.chat[1].variables = { x: 2 }; callbacks.get('mag_variable_update_ended')!();
      await vi.advanceTimersByTimeAsync(9); expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(finished).toHaveBeenCalledOnce(); await waiting;
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(change).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ value: { x: 2 } }));
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it('reads every event floor before confirming unchanged floors in the final scan', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: Array.from({ length: 11 }, (_, floorId) => ({ mes: String(floorId), variables: { x: 1 } })), eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      // start() tracks floors 1–10 before floor 0, so floor 1 reaches the final scan first.
      observer.start(); await observer.track(host.chatId!, 0, 0);
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 1, 0, 500).then(finished);
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(250);
      context.chat[0].variables = { x: 2 };
      await vi.advanceTimersByTimeAsync(11);
      expect(change).toHaveBeenCalledExactlyOnceWith(0, expect.objectContaining({ value: { x: 2 } }));
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(false);
      expect(finished).not.toHaveBeenCalled();
      observer.stop(); await waiting;
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([0, 50])('does not confirm another floor through a companion event %ims after a real change', async delay => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }, { mes: '1', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), observer = new MvuObserver(host, () => 0, vi.fn(), error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0); await observer.track(host.chatId!, 1, 0);
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 1, 0, 1000).then(finished);
      context.chat[0].variables = { x: 2 };
      callbacks.get('mag_variable_initialized')!(); await vi.advanceTimersByTimeAsync(delay);
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(260);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(false);
      expect(finished).not.toHaveBeenCalled();
      observer.stop(); await waiting;
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not wake floor 1 through synchronously emitted companion events with 10ms MVU reads', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }, { mes: '1', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    vi.stubGlobal('Mvu', { getMvuData: ({ message_id }: { message_id: number }) => new Promise(resolve => setTimeout(() => resolve(context.chat[message_id].variables), 10)) });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await vi.advanceTimersByTimeAsync(10);
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 1, 0, 1000).then(finished);
      context.chat[0].variables = { x: 2 };
      callbacks.get('mag_variable_initialized')!();
      callbacks.get('mag_variable_update_ended')!();
      await vi.advanceTimersByTimeAsync(400);
      expect(change).toHaveBeenCalledExactlyOnceWith(0, expect.objectContaining({ value: { x: 2 } }));
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(false);
      expect(finished).not.toHaveBeenCalled();
      observer.stop(); await waiting;
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['cancelFloors', 'reset', 'stop'] as const)('clears overlapping event rescans and wait timers through %s', async cleanup => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }, { mes: '1', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0); await observer.track(host.chatId!, 1, 0);
      const waiting = observer.waitForUpdate(host.chatId!, 0, 0, 500);
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(10);
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(1);
      if (cleanup === 'cancelFloors') observer.cancelFloors(host.chatId!, new Set([0, 1]));
      else observer[cleanup]();
      await waiting;
      expect(vi.getTimerCount()).toBe(0);
      context.chat[0].variables = { x: 2 }; await vi.advanceTimersByTimeAsync(600);
      expect(change).not.toHaveBeenCalled(); expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(false);
    } finally { observer.stop(); }
  });
  it.each([
    [{}, 1, 0],
    [{}, 2, 1],
    [{ stat_data: { x: 1 } }, 2, 1],
  ] as const)('rescans MVUbeta writes after a temporary snapshot %j becomes x=%i', async (temporary, value, changes) => {
    vi.useFakeTimers();
    const callbacks = new Map<string, (...args: unknown[]) => void>();
    const context = { chatId: 'chat', chat: [{ mes: 'text', variables: { stat_data: { x: 1 } } as Record<string, unknown> }], eventSource: { on: (name: string, callback: (...args: unknown[]) => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    vi.stubGlobal('Mvu', { events: { VARIABLE_INITIALIZED: 'mvu-initialized' } });
    const host = new HostBridge(), onChange = vi.fn(), observer = new MvuObserver(host, () => 0, onChange, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      context.chat[0].variables = temporary;
      callbacks.get('mag_variable_update_ended')!();
      callbacks.get('mvu-initialized')!();
      await vi.advanceTimersByTimeAsync(0);
      expect(onChange).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      setTimeout(() => { context.chat[0].variables = { stat_data: { x: value } }; }, 10);
      await vi.advanceTimersByTimeAsync(39);
      expect(onChange).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(onChange).toHaveBeenCalledTimes(changes);
      if (changes) expect(onChange).toHaveBeenLastCalledWith(0, expect.objectContaining({ valid: true, value: { x: value } }));
      if (changes) expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(300);
      expect(vi.getTimerCount()).toBe(0);
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['queued scan', 'delayed scan'])('keeps new floors out of an older event during its %s', async phase => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      callbacks.get('mag_variable_update_ended')!();
      if (phase === 'delayed scan') await vi.advanceTimersByTimeAsync(0);
      context.chat.push({ mes: '1', variables: { x: 2 } });
      await vi.advanceTimersByTimeAsync(350);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(false);
      expect(change).not.toHaveBeenCalled();
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(0);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(true);
    } finally { observer.stop(); }
  });
  it.each(['queued scan', 'delayed scan'])('does not restore completion after cancelFloors during an older event %s', async phase => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      callbacks.get('mag_variable_update_ended')!();
      if (phase === 'delayed scan') await vi.advanceTimersByTimeAsync(0);
      observer.cancelFloors(host.chatId!, new Set([0]));
      context.chat[0].mes += ' edited';
      await observer.track(host.chatId!, 0, 0);
      await vi.advanceTimersByTimeAsync(350);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(false);
      expect(change).not.toHaveBeenCalled();
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(260);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
    } finally { observer.stop(); }
  });
  it.each(['message', 'swipe'])('rejects an event snapshot after its %s identity changes', async identity => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 }, swipe_id: 0 }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      callbacks.get('mag_variable_update_ended')!();
      if (identity === 'message') context.chat[0] = { mes: 'replacement', variables: { x: 2 }, swipe_id: 0 };
      else context.chat[0].swipe_id = 1;
      await vi.advanceTimersByTimeAsync(350);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(false);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 1)).toBe(false);
      expect(change).not.toHaveBeenCalled();
    } finally { observer.stop(); }
  });
  it.each([110, 250])('detects an MVU write after %ims and stops the remaining rescan steps', async delay => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      callbacks.get('mag_variable_update_ended')!();
      setTimeout(() => { context.chat[0].variables = { x: 2 }; }, delay);
      const scanAt = delay === 110 ? 120 : 260;
      await vi.advanceTimersByTimeAsync(scanAt - 1);
      expect(change).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(change).toHaveBeenCalledExactlyOnceWith(0, expect.objectContaining({ value: { x: 2 } }));
      expect(vi.getTimerCount()).toBe(0);
    } finally { observer.stop(); }
  });
  it('restarts bounded rescan steps for a new event', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      callbacks.get('mag_variable_update_ended')!();
      await vi.advanceTimersByTimeAsync(100);
      callbacks.get('mag_variable_update_ended')!();
      await vi.advanceTimersByTimeAsync(70);
      context.chat[0].variables = { x: 2 };
      await vi.advanceTimersByTimeAsync(49);
      expect(change).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(change).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { observer.stop(); }
  });
  it('confirms unchanged valid floors only after the rescan ladder and clears completion by scope', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, (...args: unknown[]) => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 }, swipe_id: 0 }, { mes: '1', variables: { x: 1 }, swipe_id: 2 }], eventSource: { on: (name: string, callback: (...args: unknown[]) => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), observer = new MvuObserver(host, () => 0, vi.fn(), error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0); await observer.track(host.chatId!, 1, 2);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 2)).toBe(false);
      callbacks.get('mag_variable_initialized')!(); await vi.advanceTimersByTimeAsync(0);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(false);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 2)).toBe(false);
      await vi.advanceTimersByTimeAsync(259);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 2)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 2)).toBe(true);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(false);
      expect(observer.hasCompletedUpdate('other-chat', 1, 2)).toBe(false);
      context.chat[0].variables.x = 2;
      context.chat.push({ mes: '2', variables: { x: 3 }, swipe_id: 0 });
      callbacks.get('VARIABLE_UPDATE_ENDED')!(); await vi.advanceTimersByTimeAsync(0);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(observer.hasCompletedUpdate(host.chatId!, 2, 0)).toBe(true);
      observer.cancelFloors(host.chatId!, new Set([0]));
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(false);
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 2)).toBe(true);
      observer.reset();
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 2)).toBe(false);
      expect(observer.hasCompletedUpdate(host.chatId!, 2, 0)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      callbacks.get('mag_variable_update_ended')!();
      observer.stop(); await vi.advanceTimersByTimeAsync(100);
      expect(observer.hasCompletedUpdate(host.chatId!, 2, 0)).toBe(false);
    } finally { observer.stop(); }
  });
  it('does not inherit a completed update when the same floor and swipe receive a replacement message', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 }, swipe_id: 0 }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      context.chat[0].variables = { x: 2 };
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(0);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      context.chat[0] = { mes: 'replacement', variables: { x: 2 }, swipe_id: 0 };
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(false);
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 0, 0, 500).then(finished);
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(259);
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(false);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1); await waiting;
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(finished).toHaveBeenCalledOnce(); expect(change).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { observer.stop(); }
  });
  it.each([false, true])('preserves replacement state when cancelling only the old message (completed: %s)', async completed => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: 'old', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      const old = context.chat[0], oldWait = observer.waitForUpdate(host.chatId!, 0, 0, 500);
      callbacks.get('mag_variable_initialized')!(); await vi.advanceTimersByTimeAsync(10);
      context.chat[0] = { mes: 'replacement', variables: { x: 1 } };
      await observer.track(host.chatId!, 0, 0);
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 0, 0, 500).then(finished);
      if (completed) context.chat[0].variables = { x: 2 };
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(1);
      observer.cancelFloors(host.chatId!, new Set([0]), old); await oldWait;
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(completed);
      expect(finished).toHaveBeenCalledTimes(completed ? 1 : 0);
      await vi.advanceTimersByTimeAsync(259); await waiting;
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(finished).toHaveBeenCalledOnce(); expect(change).toHaveBeenCalledTimes(completed ? 1 : 0);
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['before waiting', 'after waiting'])('wakes an unchanged floor when its completion event arrives %s without waiting for the timeout', async order => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0);
      if (order === 'before waiting') { callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(0); }
      const finished = vi.fn(), waiting = observer.waitForUpdate(host.chatId!, 0, 0, 500).then(finished);
      if (order === 'after waiting') { await vi.advanceTimersByTimeAsync(20); callbacks.get('mag_variable_update_ended')!(); }
      await vi.advanceTimersByTimeAsync(259);
      expect(finished).not.toHaveBeenCalled();
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(false);
      await vi.advanceTimersByTimeAsync(1); await waiting;
      expect(finished).toHaveBeenCalledOnce();
      expect(observer.hasCompletedUpdate(host.chatId!, 0, 0)).toBe(true);
      expect(change).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    } finally { observer.stop(); }
  });
  it('keeps a delayed floor-zero rescan when floor one completes in an overlapping event', async () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, () => void>();
    const context = { chatId: 'chat', chat: [{ mes: '0', variables: { x: 1 } }, { mes: '1', variables: { x: 1 } }], eventSource: { on: (name: string, callback: () => void) => { callbacks.set(name, callback); }, off: (name: string) => { callbacks.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const host = new HostBridge(), change = vi.fn(), observer = new MvuObserver(host, () => 0, change, error => { throw error; });
    try {
      observer.start(); await observer.track(host.chatId!, 0, 0); await observer.track(host.chatId!, 1, 0);
      callbacks.get('mag_variable_update_ended')!();
      setTimeout(() => { context.chat[0].variables = { x: 2 }; }, 110);
      await vi.advanceTimersByTimeAsync(10);
      context.chat[1].variables = { x: 3 };
      callbacks.get('mag_variable_update_ended')!(); await vi.advanceTimersByTimeAsync(1);
      expect(change).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ value: { x: 3 } }));
      await vi.advanceTimersByTimeAsync(120);
      expect(change.mock.calls.map(([floorId]) => floorId)).toEqual([1, 0]);
      expect(change).toHaveBeenLastCalledWith(0, expect.objectContaining({ value: { x: 2 } }));
      expect(vi.getTimerCount()).toBe(0);
    } finally { observer.stop(); }
  });
  it.each([undefined, null, {}, [], [{}]])('ignores empty helper variables without an MVU API: %j', async variables => {
    vi.stubGlobal('Mvu', undefined);
    expect(await readMvuSnapshot(0, { mes: 'text', variables })).toEqual({ detected: false, valid: false, value: null, hash: hashJson(null) });
  });
  it.each([
    { variables: [{ stat_data: { hp: 10 } }], expected: { hp: 10 } },
    { variables: [{ x: 1 }], expected: { x: 1 } },
    { variables: [{}, { stat_data: { hp: 20 } }], swipe_id: 1, expected: { hp: 20 } },
  ])('reads and clones the active swipe variables: %j', async ({ variables, swipe_id, expected }) => {
    vi.stubGlobal('Mvu', undefined);
    const original = structuredClone(variables);
    const snapshot = await readMvuSnapshot(0, { mes: 'text', variables, swipe_id });
    expect(snapshot).toEqual({ detected: true, valid: true, value: expected, hash: hashJson(expected) });
    snapshot.value!.changed = true;
    expect(variables).toEqual(original);
  });
  it.each([null, undefined])('unwraps message variables when the MVU API returns %j', async value => {
    vi.stubGlobal('Mvu', { getMvuData: () => value });
    expect(await readMvuSnapshot(0, { mes: 'text', variables: [{}, { stat_data: { hp: 10 } }], swipe_id: 1 })).toMatchObject({ detected: true, valid: true, value: { hp: 10 } });
    expect(await readMvuSnapshot(0, { mes: 'text', variables: [{}] })).toMatchObject({ detected: true, valid: false, warning: 'MVU 数据为空或格式无效' });
  });
  it.each([{ stat_data: {} }, { stat_data: null }, { stat_data: [] }, { stat_data: 1 }, 'invalid', 1, false])('warns for malformed active swipe MVU data: %j', async value => {
    vi.stubGlobal('Mvu', undefined);
    expect(await readMvuSnapshot(0, { mes: 'text', variables: [value] })).toEqual({ detected: true, valid: false, value: null, hash: hashJson(null), warning: 'MVU 数据为空或格式无效' });
  });
  it('keeps empty MVU API data detected', async () => {
    vi.stubGlobal('Mvu', { getMvuData: () => ({}) });
    expect(await readMvuSnapshot(0, { mes: 'text', variables: [{}] })).toMatchObject({ detected: true, valid: false, warning: 'MVU 数据为空或格式无效' });
  });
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
    b => { b.manualOverrides.deletedEventRedactions = {}; },
    b => { b.manualOverrides.deletedEventRedactions = [null]; },
    b => { b.manualOverrides.deletedEventRedactions = [[]]; },
    b => { b.manualOverrides.deletedEventRedactions = [{}]; },
    b => { b.manualOverrides.deletedEventRedactions = [{ proseHash: 7 }]; },
    b => { b.manualOverrides.deletedEventRedactions = [{ atom: [] }]; },
    b => { b.manualOverrides.deletedEventRedactions = [{ atom: 'secret', extra: 'unknown' }]; },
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


it.each([false, true])('strips residual event storyTime when exporting with embeddings=%j', async includeEmbeddings => {
  const storage = new GraphStorage('old-time-export', new IDBFactory());
  try {
    const saved = delta('a');
    const event = { id: 'EV', floorId: 0, swipeId: 0, modality: 'FACT' as const, actorIds: [], targetIds: [], atom: '抵达书房', verbatimQuotes: [], salience: 1, storyTime: '旧时间', embedding: [1, 0] };
    saved.upsertEvents = [event];
    const overrides = createEmptyManualOverrides();
    overrides.eventPatches.EV = { ...{ storyTime: '旧时间' }, atom: event.atom };
    overrides.lockedSnapshots!.events.EV = { ...event, locked: true };
    await storage.saveDelta(saved); await storage.saveOverrides('a', overrides);
    const json = await storage.exportJson('a', { includeEmbeddings });
    expect(json).not.toContain('storyTime');
    await storage.importJson(json, 'b');
    expect((await storage.getDeltas('b'))[0].upsertEvents[0]).not.toHaveProperty('storyTime');
  } finally { await storage.close(); }
});

it('round-trips time marks and manual clears and rejects malformed marks and keys', async () => {
  const storage = new GraphStorage('time-mark-import', new IDBFactory());
  try {
    const saved = delta('a'); saved.timeMark = { days: 2, slot: '夜', anchor: '1926年秋' };
    const overrides = createEmptyManualOverrides();
    overrides.floorTimeMarks = { '0:0': null, '1:0': { jump: '数年后', slot: '晨' } };
    await storage.saveDelta(saved); await storage.saveOverrides('a', overrides);
    const json = await storage.exportJson('a');
    await storage.importJson(json, 'b');
    expect((await storage.getDeltas('b'))[0].timeMark).toEqual(saved.timeMark);
    expect((await storage.getOverrides('b')).floorTimeMarks).toEqual(overrides.floorTimeMarks);
    for (const mark of [{ days: '2' }, { days: 0 }, { days: 1.5 }, { slot: '14:00' }, { jump: [] }, { anchor: 7 }, { extra: 'bad' }, []]) {
      for (const target of ['delta', 'override']) {
        const invalid = JSON.parse(json);
        if (target === 'delta') invalid.deltas[0].timeMark = mark;
        else invalid.manualOverrides.floorTimeMarks['0:0'] = mark;
        expect(() => parseExportBundle(JSON.stringify(invalid))).toThrow('timeMark');
      }
    }
    for (const key of ['__proto__', 'constructor', 'prototype', '1:-1', '-1:0', '0:1:2']) {
      const invalid = JSON.parse(json); invalid.manualOverrides.floorTimeMarks = JSON.parse(`{"${key}":null}`);
      expect(() => parseExportBundle(JSON.stringify(invalid))).toThrow('floorTimeMarks');
    }
    const legacy = JSON.parse(json); legacy.deltas[0].upsertEvents = [{ id: 'EV', floorId: 0, swipeId: 0, modality: 'FACT', actorIds: [], targetIds: [], atom: '抵达', verbatimQuotes: [], salience: 1, storyTime: '旧时间' }];
    expect(() => parseExportBundle(JSON.stringify(legacy))).toThrow('storyTime');
  } finally { await storage.close(); }
});

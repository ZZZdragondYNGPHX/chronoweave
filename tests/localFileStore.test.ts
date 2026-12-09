import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { hashChatId, hashText } from '../src/core/hash';
import {
  CHUNK_CACHE_DB_NAME,
  IndexedDbChunkCache,
  LEGACY_IDB_NAME,
  MemoryFileTransport,
  StFileTransport,
  base64ToUint8Array,
  decodeVectorChunk,
  encodeVectorChunk,
  manifestServerPath,
  normalizeServerPath,
  parseManifest,
  uint8ArrayToBase64,
  validateFileName,
  type ChatStorageManifest,
  type VectorRecord,
} from '../src/core/localFileStore';
import { GraphStorage, createMemoryGraphStorage, parseDeltaKey } from '../src/core/storage';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import {
  createEmptyManualOverrides,
  type ChapterSummaryNode,
  type FloorDelta,
} from '../src/types/graph';
import type { RecallSnapshot } from '../src/types/recall';
import { createDefaultSettings } from '../src/types/settings';

function makeDelta(
  chatId: string,
  floorId: number,
  options: {
    swipeId?: number;
    extractedAt?: number;
    embedding?: number[];
    atom?: string;
  } = {},
): FloorDelta {
  const swipeId = options.swipeId ?? 0;
  const extractedAt = options.extractedAt ?? 1000 + floorId;
  return {
    key: `${chatId}::${floorId}::${swipeId}`,
    chatId,
    floorId,
    swipeId,
    inputHash: `in-${floorId}-${swipeId}`,
    proseHash: `prose-${floorId}-${swipeId}`,
    mvuHash: `mvu-${floorId}-${swipeId}`,
    extractedAt,
    status: 'ok',
    upsertEntities: [
      {
        id: `ent_${floorId}`,
        name: `角色${floorId}`,
        kind: 'character',
        aliases: [],
        summary: `第${floorId}楼摘要`,
        firstFloor: floorId,
        lastFloor: floorId,
        ...(options.embedding ? { embedding: [...options.embedding] } : {}),
      },
    ],
    upsertEvents: [
      {
        id: `ev_${floorId}`,
        floorId,
        swipeId,
        modality: 'FACT',
        actorIds: [`ent_${floorId}`],
        targetIds: [],
        atom: options.atom ?? `第${floorId}楼事件`,
        verbatimQuotes: [`引文${floorId}`],
        salience: 0.8,
        ...(options.embedding ? { embedding: [...options.embedding] } : {}),
      },
    ],
    upsertEdges: [],
    evidenceSpans: [
      {
        id: `span_${floorId}`,
        floorId,
        swipeId,
        role: 'assistant',
        speaker: `角色${floorId}`,
        text: `第${floorId}楼原文`,
        entityIds: [`ent_${floorId}`],
        eventIds: [`ev_${floorId}`],
        ...(options.embedding ? { embedding: [...options.embedding] } : {}),
      },
    ],
    invalidateEdgeIds: [],
    resolveLoopIds: [],
  };
}

function makeChapter(
  chatId: string,
  floorStart: number,
  floorEnd: number,
  embedding?: number[],
): ChapterSummaryNode {
  return {
    id: `CH_${floorStart}_${floorEnd}`,
    chatId,
    floorStart,
    floorEnd,
    swipeSignature: `sig_${floorStart}_${floorEnd}`,
    sourceDeltaHash: `hash_${floorStart}_${floorEnd}`,
    title: `章节 ${floorStart}-${floorEnd}`,
    summary: `第 ${floorStart} 到 ${floorEnd} 楼摘要`,
    keyEntityIds: [`ent_${floorStart}`],
    milestoneEventIds: [`ev_${floorStart}`],
    netStateChanges: [],
    status: 'ok',
    createdAt: 5000 + floorStart,
    ...(embedding ? { embedding: [...embedding] } : {}),
  };
}

function makeRecall(chatId: string, id: string, timestamp: number): RecallSnapshot {
  return {
    id,
    chatId,
    timestamp,
    queryText: '铜钥匙',
    usedEmbedding: false,
    usedQueryRewrite: false,
    truncationPlan: {
      totalFloors: 1,
      sentFloorIds: [0],
      truncatedFloorIds: [],
      bridgeFloorIds: [],
      farTruncatedFloorIds: [],
      hiddenFloorIds: [],
      alwaysKeptFloor0: false,
    },
    seedScores: [{ nodeId: 'ev_0', nodeType: 'event', lexicalScore: 1, vectorScore: 0, fusedSeedScore: 1, pprScore: 1 }],
    activatedEntityIds: ['ent_0'],
    activatedEventIds: ['ev_0'],
    activatedEdgeIds: [],
    activatedSpanIds: [],
    bridgeEventIds: [],
    highlightedPaths: [],
    wireText: '@EVENTS ev_0',
    humanReadableSummary: '摘要',
    tokenUsage: { totalBudget: 1000, totalUsed: 20, bridgeUsed: 0, graphUsed: 20, quoteUsed: 0, headerUsed: 0 },
  };
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('tx aborted'));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('StFileTransport and filename/Base64 contracts', () => {
  it('validates SillyTavern filenames and server paths strictly', () => {
    expect(() => validateFileName('mg_0123456789abcdef01234567_manifest.json')).not.toThrow();
    expect(() => validateFileName('mg_abc_vch_r1_123456.bin')).not.toThrow();
    for (const bad of ['', '.hidden.json', '../escape.json', 'a/b.json', 'a\\b.json', 'bad name.json', '中文.json']) {
      expect(() => validateFileName(bad), bad).toThrow();
    }
    expect(normalizeServerPath('/user/files/mg_test.json')).toBe('user/files/mg_test.json');
    expect(normalizeServerPath('user/files/mg_test.bin')).toBe('user/files/mg_test.bin');
    for (const badPath of ['other/files/a.json', 'user/files/.secret', 'user/files/../x.json', 'user/files/sub/a.json']) {
      expect(() => normalizeServerPath(badPath), badPath).toThrow();
    }
  });

  it('encodes and decodes large binary buffers via chunked Base64 without data URI prefix or stack overflow', () => {
    const large = new Uint8Array(256 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = (i * 31 + 7) & 0xff;
    const b64 = uint8ArrayToBase64(large);
    expect(b64.startsWith('data:')).toBe(false);
    expect(b64).toMatch(/^[A-Za-z0-9+/=]+$/);
    const decoded = base64ToUint8Array(b64);
    expect(decoded.byteLength).toBe(large.byteLength);
    let mismatches = 0;
    for (let i = 0; i < large.length; i++) if (decoded[i] !== large[i]) mismatches++;
    expect(mismatches).toBe(0);
    expect(uint8ArrayToBase64(new Uint8Array(0))).toBe('');
    expect(base64ToUint8Array('')).toEqual(new Uint8Array(0));
  });

  it('calls ST /api/files/upload, /api/files/delete, and GET /user/files/... with exact contract', async () => {
    const store = new Map<string, Uint8Array>();
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === '/api/files/upload') {
        const body = JSON.parse(String(init?.body)) as { name: string; data: string };
        expect(body.data.startsWith('data:')).toBe(false);
        store.set(`user/files/${body.name}`, base64ToUint8Array(body.data));
        return Response.json({ path: `user/files/${body.name}` });
      }
      if (url === '/api/files/delete') {
        const body = JSON.parse(String(init?.body)) as { path: string };
        if (!store.has(body.path)) return new Response('Not Found', { status: 404 });
        store.delete(body.path);
        return new Response('OK', { status: 200 });
      }
      if (url.startsWith('/user/files/')) {
        const path = url.slice(1).split('?')[0];
        const bytes = store.get(path);
        if (!bytes) return new Response('Not Found', { status: 404 });
        return new Response(bytes.slice().buffer, { status: 200 });
      }
      return new Response('Unexpected', { status: 500 });
    });

    const transport = new StFileTransport(
      { getRequestHeaders: async () => ({ 'X-CSRF-Token': 'csrf-secret-token' }) },
      fetchMock,
    );

    const payload = new TextEncoder().encode('{"hello":"世界"}');
    const serverPath = await transport.writeBytes('mg_test_manifest.json', payload);
    expect(serverPath).toBe('user/files/mg_test_manifest.json');
    expect(calls[0].url).toBe('/api/files/upload');
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.credentials).toBe('same-origin');
    expect(calls[0].init?.headers).toEqual({
      'X-CSRF-Token': 'csrf-secret-token',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      name: 'mg_test_manifest.json',
      data: uint8ArrayToBase64(payload),
    });

    // Manifest read with noCache appends ?t= and cache: 'no-store'
    const readManifest = await transport.readBytes(serverPath, { noCache: true });
    expect(readManifest).toEqual(payload);
    expect(calls[1].url).toMatch(/^\/user\/files\/mg_test_manifest\.json\?t=\d+$/);
    expect(calls[1].init?.credentials).toBe('same-origin');
    expect(calls[1].init?.cache).toBe('no-store');

    // Immutable chunk read without noCache uses bare path
    const readChunk = await transport.readBytes(serverPath);
    expect(readChunk).toEqual(payload);
    expect(calls[2].url).toBe('/user/files/mg_test_manifest.json');
    expect(calls[2].init?.cache).toBeUndefined();

    // Missing file returns null on 404
    expect(await transport.readBytes('user/files/mg_missing.json')).toBeNull();

    // Delete uses { path } and treats 404 as idempotent success
    await transport.deleteFile(serverPath);
    expect(calls[4].url).toBe('/api/files/delete');
    expect(calls[4].init?.method).toBe('POST');
    expect(calls[4].init?.credentials).toBe('same-origin');
    expect(JSON.parse(String(calls[4].init?.body))).toEqual({ path: 'user/files/mg_test_manifest.json' });
    await expect(transport.deleteFile(serverPath)).resolves.toBeUndefined(); // 404 idempotent

    // Non-404 read/upload/delete errors throw
    const errorTransport = new StFileTransport(
      { getRequestHeaders: async () => ({}) },
      vi.fn<typeof fetch>(async () => new Response('Server Error', { status: 500 })),
    );
    await expect(errorTransport.readBytes('user/files/mg_err.json')).rejects.toThrow('500');
    await expect(errorTransport.writeBytes('mg_err.json', payload)).rejects.toThrow('500');
    await expect(errorTransport.deleteFile('user/files/mg_err.json')).rejects.toThrow('500');
  });
});

describe('Binary MGV2 vector chunk codec and chat hash/key parsing', () => {
  it('round-trips arbitrary Float32 records with unaligned UTF-8 metadata offsets', () => {
    const records: VectorRecord[] = [
      { floorId: 0, swipeId: 0, kind: 'entity', nodeId: 'a', extractedAt: 1001, vector: new Float32Array([0.125, -2.5, 3.75]) },
      { floorId: 12, swipeId: 3, kind: 'event', nodeId: '事件::中文::奇数字节', extractedAt: 2002, vector: new Float32Array([Math.fround(1 / 3), 0, -0.001, 42.5]) },
      { floorId: 49, swipeId: 0, kind: 'span', nodeId: 'sp', extractedAt: 3003, vector: new Float32Array([]) },
      { floorId: 0, swipeId: 19, kind: 'chapter', nodeId: 'CH_0_19', extractedAt: 4004, vector: new Float32Array([1, 0]) },
    ];
    const encoded = encodeVectorChunk(records);
    expect(new TextDecoder().decode(encoded.subarray(0, 4))).toBe('MGV2');
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    expect(view.getUint32(4, true)).toBe(2);
    expect(view.getUint32(8, true)).toBe(4);

    // Slice into an unaligned subarray (byteOffset = 1) to prove decodeVectorChunk is alignment-safe
    const shifted = new Uint8Array(encoded.byteLength + 3);
    shifted.set(encoded, 1);
    const decoded = decodeVectorChunk(shifted.subarray(1, 1 + encoded.byteLength));
    expect(decoded).toHaveLength(4);
    for (let i = 0; i < records.length; i++) {
      expect(decoded[i].floorId).toBe(records[i].floorId);
      expect(decoded[i].swipeId).toBe(records[i].swipeId);
      expect(decoded[i].kind).toBe(records[i].kind);
      expect(decoded[i].nodeId).toBe(records[i].nodeId);
      expect(decoded[i].extractedAt).toBe(records[i].extractedAt);
      expect(Array.from(decoded[i].vector)).toEqual(Array.from(records[i].vector));
    }

    // Mutating decoded vector does not mutate encoded bytes
    decoded[0].vector[0] = 999;
    expect(decodeVectorChunk(encoded)[0].vector[0]).toBe(0.125);

    // Rejects malformed binary payloads
    expect(() => decodeVectorChunk(new Uint8Array(4))).toThrow('文件头');
    const badMagic = encoded.slice();
    badMagic[0] = 0x58;
    expect(() => decodeVectorChunk(badMagic)).toThrow('魔数');
    const badVer = encoded.slice();
    new DataView(badVer.buffer).setUint32(4, 99, true);
    expect(() => decodeVectorChunk(badVer)).toThrow('版本');
    expect(() => decodeVectorChunk(encoded.subarray(0, encoded.byteLength - 2))).toThrow('截断');
    const trailing = new Uint8Array(encoded.byteLength + 1);
    trailing.set(encoded, 0);
    expect(() => decodeVectorChunk(trailing)).toThrow('尾部');
  });

  it('produces deterministic 24-hex chat hashes, rejects manifest chatId collision, and parses composite delta keys', () => {
    const h1 = hashChatId('alice::char.png::聊天 1');
    const h2 = hashChatId('alice::char.png::聊天 1');
    const h3 = hashChatId('alice::char.png::聊天 2');
    expect(h1).toMatch(/^[0-9a-f]{24}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);

    const manifest: ChatStorageManifest = {
      version: 2,
      chatId: 'chat-owner-A',
      revision: 1,
      updatedAt: 100,
      metaFile: null,
      deltaChunks: {},
      vectorChunks: {},
    };
    const bytes = new TextEncoder().encode(JSON.stringify(manifest));
    expect(parseManifest(bytes, 'chat-owner-A')).toEqual(manifest);
    expect(() => parseManifest(bytes, 'chat-owner-B')).toThrow('归属校验失败');

    expect(parseDeltaKey('alice::group:123::room::42::3')).toEqual({
      chatId: 'alice::group:123::room',
      floorId: 42,
      swipeId: 3,
    });
    expect(parseDeltaKey('room::1::0::event::x::2::5')).toEqual({
      chatId: 'room::1::0::event::x',
      floorId: 2,
      swipeId: 5,
    });
    expect(parseDeltaKey('invalid-key')).toBeNull();
  });
});

describe('Sharding, cold/hot isolation, atomic rollback and abort cleanup', () => {
  it('shards deltas per 100 floors and vectors per 50 floors + ch, and single-floor writes do not re-upload unrelated chunks', async () => {
    const transport = new MemoryFileTransport();
    const storage = new GraphStorage({ transport });
    const chatId = 'alice::avatar.png::long-story';

    // Seed floors 0, 55, 110, 210 (delta buckets 0,1,2; vector buckets 0,1,2,4) + a chapter ('ch')
    await storage.saveDeltas([
      makeDelta(chatId, 0, { embedding: [1, 0] }),
      makeDelta(chatId, 55, { embedding: [0, 1] }),
      makeDelta(chatId, 110, { embedding: [0.5, 0.5] }),
      makeDelta(chatId, 210, { embedding: [0.25, 0.75] }),
    ]);
    await storage.saveChapter(makeChapter(chatId, 0, 49, [0.9, 0.1]));

    const manifestBefore = parseManifest(
      transport.files.get(manifestServerPath(hashChatId(chatId)))!,
      chatId,
    );
    expect(Object.keys(manifestBefore.deltaChunks).sort()).toEqual(['0', '1', '2']);
    expect(Object.keys(manifestBefore.vectorChunks).sort()).toEqual(['0', '1', '2', '4', 'ch']);

    // Single-floor write at floor 225 touches ONLY delta bucket '2', vector bucket '4', and manifest!
    const writeSpy = vi.spyOn(transport, 'writeBytes');
    const readSpy = vi.spyOn(transport, 'readBytes');
    const deleteSpy = vi.spyOn(transport, 'deleteFile');

    await storage.saveDelta(makeDelta(chatId, 225, { embedding: [0.1, 0.9] }));

    const writtenNames = writeSpy.mock.calls.map(([name]) => name);
    expect(writtenNames).toHaveLength(3);
    expect(writtenNames.some(n => n.includes('_d2_'))).toBe(true);
    expect(writtenNames.some(n => n.includes('_v4_'))).toBe(true);
    expect(writtenNames.some(n => n.endsWith('_manifest.json'))).toBe(true);

    // Never touched delta buckets 0/1, vector buckets 0/1/2/ch, or metaFile
    const manifestAfter = parseManifest(
      transport.files.get(manifestServerPath(hashChatId(chatId)))!,
      chatId,
    );
    expect(manifestAfter.deltaChunks['0']).toBe(manifestBefore.deltaChunks['0']);
    expect(manifestAfter.deltaChunks['1']).toBe(manifestBefore.deltaChunks['1']);
    expect(manifestAfter.deltaChunks['2']).not.toBe(manifestBefore.deltaChunks['2']);
    expect(manifestAfter.vectorChunks['0']).toBe(manifestBefore.vectorChunks['0']);
    expect(manifestAfter.vectorChunks['1']).toBe(manifestBefore.vectorChunks['1']);
    expect(manifestAfter.vectorChunks['2']).toBe(manifestBefore.vectorChunks['2']);
    expect(manifestAfter.vectorChunks['ch']).toBe(manifestBefore.vectorChunks['ch']);
    expect(manifestAfter.vectorChunks['4']).not.toBe(manifestBefore.vectorChunks['4']);
    expect(manifestAfter.metaFile).toBe(manifestBefore.metaFile);

    // Old replaced chunks for d2 and v4 were deleted
    const deletedPaths = deleteSpy.mock.calls.map(([p]) => p).sort();
    expect(deletedPaths).toEqual([manifestBefore.deltaChunks['2'], manifestBefore.vectorChunks['4']].sort());
    expect(transport.files.has(manifestBefore.deltaChunks['2'])).toBe(false);
    expect(transport.files.has(manifestBefore.vectorChunks['4'])).toBe(false);

    // Cold/hot isolation: lightweight reads & mutations never read ANY .bin vector chunks
    readSpy.mockClear();
    await storage.getDeltas(chatId, { includeEmbeddings: false });
    await storage.getChapters(chatId, { includeEmbeddings: false });
    await storage.getOverrides(chatId);
    await storage.getLatestRecall(chatId);
    await storage.updateDeltaStatuses([{ key: `${chatId}::225::0`, status: 'stale_mvu' }]);
    await storage.applyKeepAsIsTransaction(chatId, [{ key: `${chatId}::225::0`, status: 'ok' }], {
      allOrNothing: true,
      isCurrent: () => true,
      rebaseChapters: () => [],
    });
    await storage.invalidateDeltasFromFloor(chatId, 225);
    expect(readSpy.mock.calls.every(([path]) => !path.endsWith('.bin'))).toBe(true);

    // All data & vectors remain intact
    const allDeltas = await storage.getDeltas(chatId);
    expect(allDeltas.map(d => d.floorId)).toEqual([0, 55, 110, 210, 225]);
    expect(allDeltas.find(d => d.floorId === 225)!.upsertEntities[0].embedding).toEqual([Math.fround(0.1), Math.fround(0.9)]);
    expect((await storage.getChapters(chatId))[0].embedding).toEqual([Math.fround(0.9), Math.fround(0.1)]);
  });

  it('rolls back staged chunks and preserves old manifest when an upload fails mid-commit', async () => {
    const transport = new MemoryFileTransport();
    const storage = new GraphStorage({ transport });
    const chatId = 'chat-rollback';

    await storage.saveDelta(makeDelta(chatId, 0, { embedding: [1, 0], atom: '初始安全事实' }));
    const filesBefore = new Map([...transport.files.entries()].map(([k, v]) => [k, v.slice()]));
    const manifestBefore = parseManifest(transport.files.get(manifestServerPath(hashChatId(chatId)))!, chatId);

    const origWrite = transport.writeBytes.bind(transport);
    vi.spyOn(transport, 'writeBytes').mockImplementation(async (fileName, bytes, signal) => {
      if (fileName.endsWith('.bin')) {
        throw new Error('simulated 500 on vector chunk upload');
      }
      return origWrite(fileName, bytes, signal);
    });

    await expect(
      storage.saveDelta(makeDelta(chatId, 1, { embedding: [0, 1], atom: '中途失败事实' })),
    ).rejects.toThrow('simulated 500');

    // Old manifest and exact file set remain completely untouched (staged delta chunk was deleted)
    expect([...transport.files.keys()].sort()).toEqual([...filesBefore.keys()].sort());
    const manifestAfter = parseManifest(transport.files.get(manifestServerPath(hashChatId(chatId)))!, chatId);
    expect(manifestAfter).toEqual(manifestBefore);
    const deltas = await storage.getDeltas(chatId);
    expect(deltas).toHaveLength(1);
    expect(deltas[0].upsertEvents[0].atom).toBe('初始安全事实');
  });

  it('waits for slower sibling staged uploads to settle before rolling them back on error', async () => {
    const transport = new MemoryFileTransport();
    const storage = new GraphStorage({ transport });
    const chatId = 'chat-slow-sibling-rollback';

    await storage.saveDelta(makeDelta(chatId, 0, { embedding: [1, 0], atom: '基线事实' }));
    const filesBefore = [...transport.files.keys()].sort();

    const origWrite = transport.writeBytes.bind(transport);
    vi.spyOn(transport, 'writeBytes').mockImplementation(async (fileName, bytes, signal) => {
      if (fileName.endsWith('.bin')) {
        throw new Error('fast vector upload failure');
      }
      // Sibling delta JSON upload settles AFTER the vector failure
      await new Promise(resolve => setTimeout(resolve, 25));
      return origWrite(fileName, bytes, signal);
    });

    await expect(
      storage.saveDelta(makeDelta(chatId, 1, { embedding: [0, 1], atom: '慢兄弟上传' })),
    ).rejects.toThrow('fast vector upload failure');

    // No orphan delta chunk left behind after the slow sibling finished
    expect([...transport.files.keys()].sort()).toEqual(filesBefore);
  });

  it('cleans up staged files and does not overwrite manifest when aborted after upload before commit', async () => {
    const transport = new MemoryFileTransport();
    const storage = new GraphStorage({ transport });
    const chatId = 'chat-abort';

    await storage.saveRecall(makeRecall(chatId, 'r1', 1000));
    const manifestBefore = parseManifest(transport.files.get(manifestServerPath(hashChatId(chatId)))!, chatId);
    const filesBefore = [...transport.files.keys()].sort();

    const abortController = new AbortController();
    const origWrite = transport.writeBytes.bind(transport);
    vi.spyOn(transport, 'writeBytes').mockImplementation(async (fileName, bytes, signal) => {
      const path = await origWrite(fileName, bytes, signal);
      if (fileName.includes('_meta_')) {
        // Abort right AFTER meta chunk finished uploading, right BEFORE manifest overwrite
        abortController.abort();
      }
      return path;
    });

    await expect(
      storage.saveRecall(makeRecall(chatId, 'r2', 2000), abortController.signal),
    ).rejects.toThrow();

    expect([...transport.files.keys()].sort()).toEqual(filesBefore);
    expect(parseManifest(transport.files.get(manifestServerPath(hashChatId(chatId)))!, chatId)).toEqual(manifestBefore);
    expect((await storage.getLatestRecall(chatId))?.id).toBe('r1');
  });

  it('commits cleanly even if best-effort deletion of obsolete old chunks fails', async () => {
    const transport = new MemoryFileTransport();
    const storage = new GraphStorage({ transport });
    const chatId = 'chat-gc-fail';

    await storage.saveDelta(makeDelta(chatId, 0, { atom: '版本1' }));
    vi.spyOn(transport, 'deleteFile').mockRejectedValue(new Error('500 delete failed'));

    await expect(storage.saveDelta(makeDelta(chatId, 0, { atom: '版本2' }))).resolves.toBeUndefined();
    expect((await storage.getDeltas(chatId))[0].upsertEvents[0].atom).toBe('版本2');
  });

  it('isolates returned objects and Float32Arrays from internal/cached state', async () => {
    const idbFactory = new IDBFactory();
    const transport = new MemoryFileTransport();
    const cache = new IndexedDbChunkCache(CHUNK_CACHE_DB_NAME, idbFactory);
    const storage = new GraphStorage({ transport, chunkCache: cache });
    const chatId = 'chat-isolation';
    try {
      await storage.saveDelta(makeDelta(chatId, 0, { embedding: [1, 2] }));
      await storage.saveChapter(makeChapter(chatId, 0, 0, [3, 4]));
      const overrides = createEmptyManualOverrides();
      overrides.deletedEntityIds.push('ent_x');
      await storage.saveOverrides(chatId, overrides);

      const d1 = await storage.getDeltas(chatId);
      d1[0].upsertEvents[0].atom = '被外部篡改';
      d1[0].upsertEvents[0].embedding![0] = 999;

      const v1 = await storage.getEmbeddingsForChat(chatId);
      v1.get('0::0::event::ev_0')!.vector[0] = 888;

      const o1 = await storage.getOverrides(chatId);
      o1.deletedEntityIds.push('mutated');

      const c1 = await storage.getChapters(chatId);
      c1[0].title = '篡改章节';
      c1[0].embedding![0] = 777;

      const d2 = await storage.getDeltas(chatId);
      expect(d2[0].upsertEvents[0].atom).toBe('第0楼事件');
      expect(d2[0].upsertEvents[0].embedding).toEqual([1, 2]);
      expect((await storage.getEmbeddingsForChat(chatId)).get('0::0::event::ev_0')!.vector[0]).toBe(1);
      expect((await storage.getOverrides(chatId)).deletedEntityIds).toEqual(['ent_x']);
      expect((await storage.getChapters(chatId))[0].title).toBe('章节 0-0');
      expect((await storage.getChapters(chatId))[0].embedding).toEqual([3, 4]);
    } finally {
      await storage.close();
    }
  });
});

describe('Read-only IndexedDbChunkCache', () => {
  it('caches immutable chunks, never caches manifests, evicts obsolete keys, and self-heals on cache corruption', async () => {
    const idbFactory = new IDBFactory();
    const transport = new MemoryFileTransport();
    const cache = new IndexedDbChunkCache(CHUNK_CACHE_DB_NAME, idbFactory);
    const storage = new GraphStorage({ transport, chunkCache: cache });
    const chatId = 'chat-cache';

    try {
      await storage.saveDelta(makeDelta(chatId, 0, { embedding: [1, 0] }));
      const manifest1 = parseManifest(transport.files.get(manifestServerPath(hashChatId(chatId)))!, chatId);

      // Manifest MUST NEVER be cached even if set() is called directly
      await cache.set(manifestServerPath(hashChatId(chatId)), new Uint8Array([1, 2, 3]));
      expect(await cache.get(manifestServerPath(hashChatId(chatId)))).toBeNull();

      // Chunk reads hit IDB cache; only manifest is fetched from transport
      const readSpy = vi.spyOn(transport, 'readBytes');
      const loaded = await storage.getDeltas(chatId);
      expect(loaded).toHaveLength(1);
      expect(loaded[0].upsertEntities[0].embedding).toEqual([1, 0]);
      expect(readSpy.mock.calls.map(([p]) => p)).toEqual([manifestServerPath(hashChatId(chatId))]);

      // Corrupt the cached delta chunk in IDB -> storage self-heals by re-fetching from authoritative transport
      await cache.set(manifest1.deltaChunks['0'], new TextEncoder().encode('{broken-json'));
      readSpy.mockClear();
      const healed = await storage.getDeltas(chatId, { includeEmbeddings: false });
      expect(healed).toHaveLength(1);
      expect(readSpy.mock.calls.map(([p]) => p)).toContain(manifest1.deltaChunks['0']);

      // Updating the chunk evicts the old immutable chunk path from cache
      await storage.saveDelta(makeDelta(chatId, 0, { atom: '更新后', embedding: [0, 1] }));
      expect(await cache.get(manifest1.deltaChunks['0'])).toBeNull();
      expect(await cache.get(manifest1.vectorChunks['0'])).toBeNull();
    } finally {
      await storage.close();
    }
  });

  it('silently degrades when chunk cache IDB throws SecurityError or QuotaExceededError', async () => {
    // 1. Hostile factory throwing SecurityError on open()
    const hostileFactory = {
      open: () => { throw new Error('SecurityError: IDB disabled'); },
    } as unknown as IDBFactory;
    const realDegradedCache = new IndexedDbChunkCache(CHUNK_CACHE_DB_NAME, hostileFactory);
    const transport1 = new MemoryFileTransport();
    const storage1 = new GraphStorage({ transport: transport1, chunkCache: realDegradedCache });
    await storage1.saveDelta(makeDelta('c', 0, { embedding: [1, 2] }));
    const restored1 = await storage1.getDeltas('c');
    expect(restored1).toHaveLength(1);
    expect(restored1[0].upsertEntities[0].embedding).toEqual([1, 2]);
    await storage1.close();

    // 2. Real IDBFactory whose transaction() throws QuotaExceededError
    const factory = new IDBFactory();
    const cache2 = new IndexedDbChunkCache(CHUNK_CACHE_DB_NAME, factory);
    const transport2 = new MemoryFileTransport();
    const storage2 = new GraphStorage({ transport: transport2, chunkCache: cache2 });
    await storage2.saveDelta(makeDelta('c2', 0, { embedding: [3, 4] }));
    vi.spyOn(factory, 'open').mockImplementation(() => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); });
    const cache3 = new IndexedDbChunkCache(CHUNK_CACHE_DB_NAME, factory);
    const storage3 = new GraphStorage({ transport: transport2, chunkCache: cache3 });
    expect((await storage3.getDeltas('c2'))[0].upsertEntities[0].embedding).toEqual([3, 4]);
    await storage2.close();
    await storage3.close();
  });
});

describe('Legacy memograph-v1 IndexedDB read-only migration and cleanup', () => {
  it('never creates an empty memograph-v1 database on probe (with or without indexedDB.databases)', async () => {
    // Case 1: factory.databases() available
    const factoryWithList = new IDBFactory();
    const storage1 = createMemoryGraphStorage({ legacyIdbFactory: factoryWithList });
    expect(await storage1.getDeltas('empty-chat')).toEqual([]);
    expect(await factoryWithList.databases()).toEqual([]);

    // Case 2: factory.databases() unavailable -> oldVersion === 0 abort prevents DB creation
    const factoryNoList = new IDBFactory();
    const openSpy = vi.spyOn(factoryNoList, 'open');
    Object.defineProperty(factoryNoList, 'databases', { value: undefined, configurable: true });
    const storage2 = createMemoryGraphStorage({ legacyIdbFactory: factoryNoList });
    expect(await storage2.getDeltas('empty-chat')).toEqual([]);
    // Second read on same empty chat uses memory marker and does not re-open legacy DB
    const openCallsAfterFirst = openSpy.mock.calls.length;
    expect(await storage2.getDeltas('empty-chat')).toEqual([]);
    expect(await storage2.getOverrides('empty-chat')).toEqual(createEmptyManualOverrides());
    expect(openSpy.mock.calls.length).toBe(openCallsAfterFirst);
    // Verify no empty DB was created in underlying factory
    expect(await IDBFactory.prototype.databases.call(factoryNoList)).toEqual([]);
  });

  it('losslessly migrates legacy v1 (inline vectors) and v2 (separate embeddings + chapters) data per chat without mutating legacy IDB', async () => {
    const factory = new IDBFactory();
    const req = factory.open(LEGACY_IDB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('deltas', { keyPath: 'key' }).createIndex('chatId', 'chatId');
      db.createObjectStore('overrides', { keyPath: 'chatId' });
      db.createObjectStore('recalls', { keyPath: 'id' }).createIndex('chatId', 'chatId');
      const emb = db.createObjectStore('embeddings', { keyPath: 'key' });
      emb.createIndex('chatId', 'chatId');
      emb.createIndex('floorKey', 'floorKey');
      db.createObjectStore('chapters', { keyPath: 'id' }).createIndex('chatId', 'chatId');
    };
    const db = await idbReq(req);

    const chatA = 'alice::hero.png::storyA';
    const chatB = 'alice::hero.png::storyB';

    // chatA has: a delta with inline vector (overridden by v2 embedding row), a separate chapter + v2 chapter vector, overrides, recall
    const deltaA = makeDelta(chatA, 0, { embedding: [9, 9] });
    const chapterA = makeChapter(chatA, 0, 0);
    const overridesA = createEmptyManualOverrides();
    overridesA.deletedEntityIds.push('legacy_deleted');
    const recallA = makeRecall(chatA, 'legacy-r1', 9000);

    // chatB has its own delta (must stay isolated & untouched when chatA migrates)
    const deltaB = makeDelta(chatB, 0, { embedding: [0.25, 0.75], atom: 'B聊天数据' });

    const tx = db.transaction(['deltas', 'overrides', 'recalls', 'embeddings', 'chapters'], 'readwrite');
    tx.objectStore('deltas').put(deltaA);
    tx.objectStore('deltas').put(deltaB);
    tx.objectStore('overrides').put({ chatId: chatA, value: overridesA });
    tx.objectStore('recalls').put(recallA);
    tx.objectStore('chapters').put({ id: JSON.stringify([chatA, chapterA.id]), chatId: chatA, value: chapterA });
    // v2 row overrides inline [9, 9] for ent_0 with [0.5, 0.25]
    tx.objectStore('embeddings').put({
      key: JSON.stringify([chatA, 0, 0, 'entity', 'ent_0']),
      chatId: chatA,
      floorKey: JSON.stringify([chatA, 0, 0]),
      floorId: 0,
      swipeId: 0,
      kind: 'entity',
      nodeId: 'ent_0',
      extractedAt: deltaA.extractedAt,
      dim: 2,
      buffer: new Float32Array([0.5, 0.25]).buffer,
    });
    tx.objectStore('embeddings').put({
      key: JSON.stringify([chatA, 0, 0, 'chapter', chapterA.id]),
      chatId: chatA,
      floorKey: JSON.stringify([chatA, 'chapter', chapterA.id]),
      floorId: 0,
      swipeId: 0,
      kind: 'chapter',
      nodeId: chapterA.id,
      extractedAt: chapterA.createdAt,
      dim: 2,
      buffer: new Float32Array([0.75, 0.5]).buffer,
    });
    await idbDone(tx);
    db.close();

    const transport = new MemoryFileTransport();
    const migratedEvents: Array<{ chatId: string; deltas: number; chapters: number; recalls: number; vectors: number; hasOverrides: boolean }> = [];
    const storage = new GraphStorage({
      transport,
      legacyIdbFactory: factory,
      onChatMigrated: (cid, stats) => {
        migratedEvents.push({ chatId: cid, ...stats });
      },
    });

    // Access chatA -> auto-migrates chatA once
    const deltasA = await storage.getDeltas(chatA);
    expect(migratedEvents).toEqual([{ chatId: chatA, deltas: 1, chapters: 1, recalls: 1, vectors: 4, hasOverrides: true }]);
    expect(deltasA).toHaveLength(1);
    // v2 embedding took precedence over inline [9, 9] for ent_0; inline fallback preserved for ev_0
    expect(deltasA[0].upsertEntities[0].embedding).toEqual([0.5, 0.25]);
    expect(deltasA[0].upsertEvents[0].embedding).toEqual([9, 9]);
    expect((await storage.getChapters(chatA))[0].embedding).toEqual([0.75, 0.5]);
    expect((await storage.getOverrides(chatA)).deletedEntityIds).toEqual(['legacy_deleted']);
    expect((await storage.getLatestRecall(chatA))?.id).toBe('legacy-r1');

    // Second access does not re-trigger migration
    expect(migratedEvents).toHaveLength(1);
    // chatB manifest not yet created until chatB is accessed
    expect(transport.files.has(manifestServerPath(hashChatId(chatB)))).toBe(false);
    // Accessing chatB migrates chatB cleanly
    const deltasB = await storage.getDeltas(chatB);
    expect(deltasB[0].upsertEvents[0].atom).toBe('B聊天数据');
    expect(deltasB[0].upsertEntities[0].embedding).toEqual([0.25, 0.75]);
    expect(migratedEvents).toHaveLength(2);

    // Legacy DB still exists until explicit cleanup
    expect((await factory.databases()).some(d => d.name === LEGACY_IDB_NAME)).toBe(true);
  });

  it('never lets legacy memograph-v1 overwrite a chat after importJson', async () => {
    const factory = new IDBFactory();
    const req = factory.open(LEGACY_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('deltas', { keyPath: 'key' }).createIndex('chatId', 'chatId');
      db.createObjectStore('overrides', { keyPath: 'chatId' });
      db.createObjectStore('recalls', { keyPath: 'id' }).createIndex('chatId', 'chatId');
    };
    const db = await idbReq(req);
    const chatId = 'chat-import-first';
    const tx = db.transaction('deltas', 'readwrite');
    tx.objectStore('deltas').put(makeDelta(chatId, 0, { atom: '旧版浏览器数据' }));
    await idbDone(tx);
    db.close();

    const transport = new MemoryFileTransport();
    const onMigrated = vi.fn();
    const storage1 = new GraphStorage({ transport, legacyIdbFactory: factory, onChatMigrated: onMigrated });

    const importBundle = JSON.stringify({
      version: 1,
      exportedAt: Date.now(),
      chatId,
      deltas: [makeDelta(chatId, 0, { atom: '新导入数据' })],
      manualOverrides: createEmptyManualOverrides(),
    });
    await storage1.importJson(importBundle, chatId);
    expect(onMigrated).not.toHaveBeenCalled();
    expect((await storage1.getDeltas(chatId))[0].upsertEvents[0].atom).toBe('新导入数据');

    // Even a brand-new GraphStorage instance sees the local manifest and skips legacy migration
    const storage2 = new GraphStorage({ transport, legacyIdbFactory: factory, onChatMigrated: onMigrated });
    expect((await storage2.getDeltas(chatId))[0].upsertEvents[0].atom).toBe('新导入数据');
    expect(onMigrated).not.toHaveBeenCalled();
  });

  it('wires ST host default storage, migration notification, and clearLegacyBrowserStorage in MemoGraphRuntimeController', async () => {
    const factory = new IDBFactory();
    const chatId = 'alice::avatar.png::room1';
    const req = factory.open(LEGACY_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('deltas', { keyPath: 'key' }).createIndex('chatId', 'chatId');
      db.createObjectStore('overrides', { keyPath: 'chatId' });
      db.createObjectStore('recalls', { keyPath: 'id' }).createIndex('chatId', 'chatId');
    };
    const db = await idbReq(req);
    const tx = db.transaction('deltas', 'readwrite');
    tx.objectStore('deltas').put({ ...makeDelta(chatId, 0, { atom: '自动迁移测试事件' }), proseHash: hashText('第0楼原文') });
    await idbDone(tx);
    db.close();

    const remoteFiles = new Map<string, Uint8Array>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === '/api/files/upload') {
        const body = JSON.parse(String(init?.body)) as { name: string; data: string };
        remoteFiles.set(`user/files/${body.name}`, base64ToUint8Array(body.data));
        return Response.json({ path: `user/files/${body.name}` });
      }
      if (url === '/api/files/delete') {
        const body = JSON.parse(String(init?.body)) as { path: string };
        remoteFiles.delete(body.path);
        return new Response('OK', { status: 200 });
      }
      if (url.startsWith('/user/files/')) {
        const path = url.slice(1).split('?')[0];
        const bytes = remoteFiles.get(path);
        return bytes ? new Response(bytes.slice().buffer, { status: 200 }) : new Response('Not Found', { status: 404 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const settings = createDefaultSettings();
    settings.developer.mirrorToConsole = false;
    const context: StContext = {
      currentUser: { handle: 'alice' },
      characters: [{ name: '角色', avatar: 'avatar.png' }],
      characterId: 0,
      chatId: 'room1',
      chat: [{ mes: '第0楼原文' }],
      chatMetadata: {},
      extensionSettings: { memograph: settings },
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'host-csrf' }),
      setExtensionPrompt: vi.fn(),
      saveSettingsDebounced: vi.fn(),
    };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('indexedDB', factory);

    const host = new HostBridge();
    expect(host.hasStHost).toBe(true);
    expect(await host.getRequestHeaders()).toEqual({ 'X-CSRF-Token': 'host-csrf' });

    // Default constructor with ST host uses StFileTransport + IndexedDbChunkCache + legacy migration
    const controller = new MemoGraphRuntimeController(host);
    try {
      await controller.ready;
      const state = controller.getState();
      expect(state.chatId).toBe(chatId);
      expect([...state.projectedGraph!.events.values()].map(e => e.atom)).toEqual(['自动迁移测试事件']);
      expect(state.toasts.some(t => t.level === 'info' && t.message.includes('迁移'))).toBe(true);
      expect(state.devLogs.some(l => l.scope === 'storage' && l.message.includes('迁移'))).toBe(true);
      expect(remoteFiles.has(manifestServerPath(hashChatId(chatId)))).toBe(true);

      // Clear legacy browser storage removes memograph-v1 and clears chunk cache
      await expect(controller.clearLegacyBrowserStorage()).resolves.toEqual({
        cleared: true,
        migratedChats: 0,
        removedLegacyChats: 1,
        databaseDeleted: true,
      });
      expect((await factory.databases()).some(d => d.name === LEGACY_IDB_NAME)).toBe(false);
      await expect(controller.clearLegacyBrowserStorage()).resolves.toEqual({
        cleared: false,
        migratedChats: 0,
        removedLegacyChats: 0,
        databaseDeleted: false,
      });
    } finally {
      controller.dispose();
    }
  });

  it('migrates unopened current-account chats before clearing legacy IDB and preserves other accounts', async () => {
    const factory = new IDBFactory();
    const req = factory.open(LEGACY_IDB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('deltas', { keyPath: 'key' }).createIndex('chatId', 'chatId');
      db.createObjectStore('overrides', { keyPath: 'chatId' });
      db.createObjectStore('recalls', { keyPath: 'id' }).createIndex('chatId', 'chatId');
      const emb = db.createObjectStore('embeddings', { keyPath: 'key' });
      emb.createIndex('chatId', 'chatId');
      emb.createIndex('floorKey', 'floorKey');
      db.createObjectStore('chapters', { keyPath: 'id' }).createIndex('chatId', 'chatId');
    };
    const db = await idbReq(req);
    const tx = db.transaction(['deltas', 'embeddings'], 'readwrite');
    tx.objectStore('deltas').put(makeDelta('alice::char1::room1', 0, { atom: 'Alice 已打开聊天' }));
    tx.objectStore('deltas').put(makeDelta('alice::char2::room2', 0, { atom: 'Alice 未打开聊天' }));
    tx.objectStore('deltas').put(makeDelta('bob::char1::room1', 0, { atom: 'Bob 账号聊天' }));
    // Corrupted truncated embedding row should be skipped without aborting migration
    tx.objectStore('embeddings').put({
      key: JSON.stringify(['alice::char2::room2', 0, 0, 'event', 'ev_0']),
      chatId: 'alice::char2::room2',
      floorKey: JSON.stringify(['alice::char2::room2', 0, 0]),
      floorId: 0,
      swipeId: 0,
      kind: 'event',
      nodeId: 'ev_0',
      extractedAt: 1000,
      dim: 4,
      buffer: new Uint8Array(5).buffer, // too short and not multiple of 4
    });
    await idbDone(tx);
    db.close();

    const transport = new MemoryFileTransport();
    const storage = new GraphStorage({ transport, legacyIdbFactory: factory });
    // Only open room1 before cleanup
    expect((await storage.getDeltas('alice::char1::room1'))[0].upsertEvents[0].atom).toBe('Alice 已打开聊天');

    // Clear for alice:: must first migrate alice::char2::room2, keep bob:: intact, and NOT delete DB yet
    const aliceClear = await storage.clearLegacyIndexedDb({ accountPrefix: 'alice::' });
    expect(aliceClear).toEqual({
      cleared: true,
      migratedChats: 1,
      removedLegacyChats: 2,
      databaseDeleted: false,
    });
    expect(transport.files.has(manifestServerPath(hashChatId('alice::char2::room2')))).toBe(true);
    expect(transport.files.has(manifestServerPath(hashChatId('bob::char1::room1')))).toBe(false);
    expect((await storage.getDeltas('alice::char2::room2'))[0].upsertEvents[0].atom).toBe('Alice 未打开聊天');

    // Bob's data still lives safely in legacy IDB and migrates cleanly for Bob
    const bobClear = await storage.clearLegacyIndexedDb({ accountPrefix: 'bob::' });
    expect(bobClear).toEqual({
      cleared: true,
      migratedChats: 1,
      removedLegacyChats: 1,
      databaseDeleted: true,
    });
    expect((await storage.getDeltas('bob::char1::room1'))[0].upsertEvents[0].atom).toBe('Bob 账号聊天');
    expect((await factory.databases()).some(d => d.name === LEGACY_IDB_NAME)).toBe(false);
  });

  it('does not poison migrationChecked when reading legacy IDB fails transiently', async () => {
    const realFactory = new IDBFactory();
    const chatId = 'alice::char::retry';
    const req = realFactory.open(LEGACY_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('deltas', { keyPath: 'key' }).createIndex('chatId', 'chatId');
      db.createObjectStore('overrides', { keyPath: 'chatId' });
      db.createObjectStore('recalls', { keyPath: 'id' }).createIndex('chatId', 'chatId');
    };
    const db = await idbReq(req);
    const tx = db.transaction('deltas', 'readwrite');
    tx.objectStore('deltas').put(makeDelta(chatId, 0, { atom: '重试后成功迁移' }));
    await idbDone(tx);
    db.close();

    let failOnce = true;
    const flakyFactory = {
      databases: () => realFactory.databases(),
      open: (...args: Parameters<IDBFactory['open']>) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient IDB lock');
        }
        return realFactory.open(...args);
      },
      deleteDatabase: (name: string) => realFactory.deleteDatabase(name),
      cmp: (a: unknown, b: unknown) => realFactory.cmp(a, b),
    } as IDBFactory;

    const transport = new MemoryFileTransport();
    const storage = new GraphStorage({ transport, legacyIdbFactory: flakyFactory });

    // First read hits transient error -> returns empty without poisoning migrationChecked
    expect(await storage.getDeltas(chatId)).toEqual([]);
    // Second read succeeds and migrates legacy data cleanly
    const migrated = await storage.getDeltas(chatId);
    expect(migrated).toHaveLength(1);
    expect(migrated[0].upsertEvents[0].atom).toBe('重试后成功迁移');
  });
});

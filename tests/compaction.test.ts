import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashChatId } from '../src/core/hash';
import { MemoryFileTransport, decodeVectorChunk, manifestServerPath, parseManifest } from '../src/core/localFileStore';
import { ChapterCompactor, buildChapterSummaryPrompt, computeChapterFingerprints, createChapterSummary, refreshChapterStatuses } from '../src/core/chapterCompactor';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { projectGraph } from '../src/core/ledger';
import { buildAdjacency, personalizedPageRank } from '../src/core/ppr';
import { prepareRecallCandidates, recall } from '../src/core/recall';
import { encodeWire, estimateTokens } from '../src/core/wireEncoder';
import { EmbeddingClient, LlmClient } from '../src/core/llmClient';
import { Extractor, createFloorDelta } from '../src/core/extractor';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createDefaultEmbeddingPreset, createDefaultLlmPreset, createDefaultSettings } from '../src/types/settings';
import { createEmptyManualOverrides, type ChapterSummaryNode, type EntityNode, type EventNode, type FloorDelta, type GraphEdge } from '../src/types/graph';
import type { RecallRequest } from '../src/types/recall';

const entity = (id = 'hero'): EntityNode => ({ id, name: id, kind: 'character', aliases: [], summary: '已有实体摘要', firstFloor: 0, lastFloor: 0, embedding: [1, 0] });
const event = (floorId: number, id = `ev${floorId}`): EventNode => ({ id, floorId, swipeId: 0, modality: 'FACT', actorIds: ['hero'], targetIds: [], atom: '钥匙交接', causalNotes: '完成约定', salience: 0.8, verbatimQuotes: [], embedding: [1, 0] });
const delta = (floorId: number, chatId = 'chat'): FloorDelta => ({ key: `${chatId}::${floorId}::0`, chatId, floorId, swipeId: 0, inputHash: `in${floorId}`, proseHash: `prose${floorId}`, mvuHash: 'mvu', extractedAt: 1, status: 'ok', upsertEntities: [entity()], upsertEvents: [event(floorId)], upsertEdges: [], evidenceSpans: [{ id: `span${floorId}`, floorId, swipeId: 0, role: 'assistant', speaker: 'hero', text: `不能进入章节提示的原始长正文 ${floorId}`, entityIds: ['hero'], eventIds: [`ev${floorId}`], embedding: [1, 0] }], invalidateEdgeIds: [], resolveLoopIds: [] });
const paths = (count: number) => Array.from({ length: count }, (_, floorId) => ({ floorId, swipeId: 0 }));
const rawSummary = (overrides: Record<string, unknown> = {}) => JSON.stringify({ title: '钥匙之约', storyTimeSpan: '冬日', summary: '众人交接钥匙，并完成旧日约定。', keyEntityIds: ['hero', 'invented'], milestoneEventIds: ['ev0', 'ev1', 'ev999'], netStateChanges: ['钥匙易主'], ...overrides });
const chapter = (floorStart = 0, floorEnd = 4, chatId = 'chat'): ChapterSummaryNode => ({ id: `CH_${floorStart}_${floorEnd}`, chatId, floorStart, floorEnd, swipeSignature: 'swipes', sourceDeltaHash: 'source', title: '遗忘的远航', summary: '远航港口沉船之谜', keyEntityIds: ['hero'], milestoneEventIds: ['ev0'], netStateChanges: ['船只沉没'], status: 'ok', createdAt: 1, embedding: [1, 0] });
function recallRequest(count = 12): RecallRequest {
  return { queryText: '远航', recentTexts: [], truncationPlan: { totalFloors: count, sentFloorIds: [count - 1], truncatedFloorIds: Array.from({ length: count - 1 }, (_, i) => i), bridgeFloorIds: [count - 2], farTruncatedFloorIds: Array.from({ length: count - 2 }, (_, i) => i), hiddenFloorIds: [], alwaysKeptFloor0: false }, budget: { totalTokens: 6000, bridgeRatio: 0.2, graphRatio: 0.7, quoteRatio: 0.1, bridgeMaxFloors: 1 } };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(success => { resolve = success; }); return { promise, resolve }; }
function setup(count = 12, configure?: (settings: ReturnType<typeof createDefaultSettings>) => void) {
  const settings = createDefaultSettings();
  settings.developer.mirrorToConsole = false;
  settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false;
  settings.budget.bridgeMaxFloors = 0;
  settings.llmPresets = [createDefaultLlmPreset()]; settings.activeExtractPresetId = settings.llmPresets[0].id;
  configure?.(settings);
  const events = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = { currentUser: { handle: 'alice' }, chatId: 'room', chat: Array.from({ length: count }, (_, floorId) => ({ mes: `楼层正文 ${floorId}` })), extensionSettings: { memograph: settings }, setExtensionPrompt: vi.fn(), saveSettingsDebounced: vi.fn(), chatMetadata: {}, eventSource: { on: (name, fn) => { events.set(name, fn); }, off: name => { events.delete(name); } } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const host = new HostBridge(), storage = new GraphStorage();
  const llm = new LlmClient(host), embeddings = new EmbeddingClient(), extractor = new Extractor();
  vi.spyOn(llm, 'complete').mockResolvedValue(rawSummary());
  vi.spyOn(embeddings, 'embed').mockResolvedValue([[1, 0]]);
  vi.spyOn(extractor, 'extract').mockImplementation(async input => createFloorDelta(input, JSON.stringify({ entities: [{ id: 'hero', name: 'hero', kind: 'character', aliases: [], summary: '当前摘要' }], events: [{ id: 'ev', modality: 'FACT', atom: `钥匙交接${input.floorId}`, actorIds: ['hero'], targetIds: [], salience: 0.8, verbatimQuotes: [] }], edges: [] })));
  const controller = new MemoGraphRuntimeController(host, storage, { llm, embeddings, extractor });
  return { controller, host, storage, context, settings, events, llm, embeddings, extractor, finish: async () => { controller.dispose(); await storage.close(); } };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('chapter source and summary contract', () => {
  it('uses extracted events, related edges and entity summaries without reading spans or original quotes', () => {
    const deltas = Array.from({ length: 8 }, (_, i) => delta(i));
    deltas[0].upsertEvents[0].verbatimQuotes = ['禁止重读的逐字原句'];
    deltas[0].upsertEvents[0].openLoop = { id: 'loop', description: '待归还', triggerCondition: '重逢', status: 'open' };
    deltas[0].upsertEdges.push({ id: 'state', fromId: 'hero', toId: 'ev0', kind: 'STATE', label: '持有钥匙', validFromFloor: 0, sourceFloor: 0, sourceSwipeId: 0, weight: 1 });
    const graph = projectGraph('chat', paths(8), deltas);
    Object.defineProperty(graph, 'spans', { get: () => { throw new Error('原文不应被读取'); } });
    const prompt = buildChapterSummaryPrompt(graph, 0, 3);
    const payload = JSON.parse(prompt[1].content);
    expect(payload.events.map((e: EventNode) => e.floorId)).toEqual([0, 1, 2, 3]);
    expect(payload.events[0]).toMatchObject({ floorId: 0, modality: 'FACT', atom: '钥匙交接', causalNotes: '完成约定', openLoop: { status: 'open' } });
    expect(payload.edges[0].id).toBe('state'); expect(payload.entities[0].summary).toBe('已有实体摘要');
    expect(JSON.stringify(prompt)).not.toMatch(/不能进入章节提示的原始长正文|禁止重读的逐字原句|embedding/);
    expect(prompt[0].content).toContain('150~250');
  });

  it.each(['fence', 'prose', 'invisible separator'])('parses chapter JSON with %s while retaining field validation', wrapper => {
    const deltas = [delta(0), delta(1)], active = paths(2), graph = projectGraph('chat', active, deltas);
    const wrap = (raw: string) => wrapper === 'fence' ? `\`\`\`json\n${raw}\n\`\`\`` : wrapper === 'prose' ? `以下为摘要：\n${raw}` : raw.replace('{', '{\u200b');
    expect(createChapterSummary('chat', 0, 1, active, deltas, graph, wrap(rawSummary()))).toMatchObject({ title: '钥匙之约', summary: '众人交接钥匙，并完成旧日约定。' });
    expect(() => createChapterSummary('chat', 0, 1, active, deltas, graph, wrap(rawSummary({ keyEntityIds: [1] })))).toThrow('keyEntityIds 必须为字符串数组');
  });

  it('filters invented and out-of-range IDs, keeps stable chapter IDs and never mutates the ledger', () => {
    const deltas = Array.from({ length: 8 }, (_, i) => delta(i)), original = structuredClone(deltas);
    const graph = projectGraph('chat', paths(8), deltas);
    const result = createChapterSummary('chat', 0, 3, paths(8), deltas, graph, rawSummary({ milestoneEventIds: ['ev0', 'ev0', 'ev3', 'ev4', 'ev999'] }));
    expect(result).toMatchObject({ id: 'CH_0_3', status: 'ok', keyEntityIds: ['hero'], milestoneEventIds: ['ev0', 'ev3'], netStateChanges: ['钥匙易主'] });
    expect(result).toMatchObject(computeChapterFingerprints(paths(8), deltas, 0, 3, graph));
    expect(deltas).toEqual(original); expect(graph.events.size).toBe(8);
  });

  it.each([null, [], { title: '', summary: 'x', keyEntityIds: [], milestoneEventIds: [], netStateChanges: [] }, { title: 'x', summary: 'x', keyEntityIds: [7], milestoneEventIds: [], netStateChanges: [] }])('rejects invalid model output %j', raw => {
    expect(() => createChapterSummary('chat', 0, 1, paths(2), [delta(0)], projectGraph('chat', paths(2), [delta(0)]), JSON.stringify(raw))).toThrow();
  });

  it.each(['shift', 'swipe', 'reextract', 'delete'] as const)('marks only the affected chapter stale after %s without altering source events or locks', change => {
    const deltas = Array.from({ length: 10 }, (_, i) => delta(i)), active = paths(10);
    const overrides = createEmptyManualOverrides(); overrides.lockedSnapshots!.events.ev8 = { ...event(8), locked: true };
    const graph = projectGraph('chat', active, deltas, overrides);
    const chapters = [createChapterSummary('chat', 0, 4, active, deltas, graph, rawSummary()), createChapterSummary('chat', 5, 9, active, deltas, graph, rawSummary())];
    expect(refreshChapterStatuses(chapters, active, deltas, overrides, { currentProseHashes: new Map([[1, 'edited-prose']]) }).map(c => c.status)).toEqual(['ok', 'ok']);
    if (change === 'shift') { deltas[1].status = 'stale_edit'; deltas[1].proseHash = ''; }
    if (change === 'swipe') active[1].swipeId = 1;
    if (change === 'reextract') deltas[1].upsertEvents[0].atom = '重抽后的事件';
    if (change === 'delete') active.splice(1, 1);
    const before = structuredClone(deltas), locks = structuredClone(graph.manualOverrides);
    expect(refreshChapterStatuses(chapters, active, deltas, overrides).map(c => c.status)).toEqual(['stale', 'ok']);
    expect(chapters.map(c => c.status)).toEqual(['ok', 'ok']); expect(deltas).toEqual(before); expect(graph.manualOverrides).toEqual(locks);
    expect(graph.events.size).toBe(10);
  });

  it('marks chapters beyond chat length stale and restores an original swipe fingerprint', () => {
    const deltas = Array.from({ length: 10 }, (_, i) => delta(i)), active = paths(10), graph = projectGraph('chat', active, deltas);
    const chapters = [createChapterSummary('chat', 0, 4, active, deltas, graph, rawSummary()), createChapterSummary('chat', 5, 9, active, deltas, graph, rawSummary())];
    expect(refreshChapterStatuses(chapters, paths(7), deltas).map(c => c.status)).toEqual(['ok', 'stale']);
    const switched = active.map(p => p.floorId === 1 ? { ...p, swipeId: 1 } : p);
    expect(refreshChapterStatuses(refreshChapterStatuses(chapters, switched, deltas), active, deltas).map(c => c.status)).toEqual(['ok', 'ok']);
  });

  it('keeps fingerprints stable across chat rebinding, vector eviction, reordered deltas and extraction timestamps', () => {
    const deltas = [delta(0), delta(1)];
    const before = computeChapterFingerprints(paths(2), deltas, 0, 1, projectGraph('chat', paths(2), deltas));
    for (const d of deltas) { d.chatId = 'copy'; d.key = `copy::${d.floorId}::${d.swipeId}`; d.extractedAt++; for (const node of [...d.upsertEntities, ...d.upsertEvents, ...d.evidenceSpans]) delete node.embedding; }
    expect(computeChapterFingerprints(paths(2), [...deltas].reverse(), 0, 1, projectGraph('copy', paths(2), deltas))).toEqual(before);
  });

  it('calls the extraction preset and embeds only the generated chapter text', async () => {
    const llm = new LlmClient(), embeddings = new EmbeddingClient();
    const complete = vi.spyOn(llm, 'complete').mockResolvedValue(rawSummary()), embed = vi.spyOn(embeddings, 'embed').mockResolvedValue([[0.5, 1]]);
    const deltas = [delta(0), delta(1)], graph = projectGraph('chat', paths(2), deltas), preset = createDefaultLlmPreset(), embeddingPreset = createDefaultEmbeddingPreset();
    try {
      const result = await new ChapterCompactor(llm, embeddings).compact('chat', 0, 1, paths(2), deltas, graph, preset, embeddingPreset);
      expect(complete.mock.calls[0][0]).toBe(preset); expect(result.embedding).toEqual([0.5, 1]);
      expect(embed.mock.calls[0][1]).toEqual([`${result.title}\n${result.summary}\n钥匙易主`]);
      expect(JSON.stringify(complete.mock.calls)).not.toContain('不能进入章节提示的原始长正文');
      embed.mockClear();
      await new ChapterCompactor(llm, embeddings).compact('chat', 0, 1, paths(2), deltas, graph, preset);
      expect(embed).not.toHaveBeenCalled();
    } finally { llm.dispose(); embeddings.dispose(); }
  });
});

describe('chapter storage and cold vectors', () => {
  it('isolates identical chapter IDs by chat, replaces/removes their vectors atomically and stores chapter vectors in ch bin chunk', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    try {
      await storage.saveChapter(chapter(5, 9)); await storage.saveChapter(chapter()); await storage.saveChapter(chapter(0, 4, 'other'));
      expect((await storage.getChapters('chat')).map(c => c.id)).toEqual(['CH_0_4', 'CH_5_9']);
      expect((await storage.getChapters('chat'))[0].embedding).toEqual([1, 0]);
      expect((await storage.getChapters('chat', { includeEmbeddings: false }))[0]).not.toHaveProperty('embedding');
      const manifest = parseManifest(transport.files.get(manifestServerPath(hashChatId('chat')))!, 'chat');
      expect(manifest.version).toBe(2);
      expect(new TextDecoder().decode(transport.files.get(manifest.metaFile!)!)).not.toContain('"embedding"');
      const rows = decodeVectorChunk(transport.files.get(manifest.vectorChunks.ch)!);
      expect(rows).toContainEqual(expect.objectContaining({ floorId: 0, swipeId: 4, kind: 'chapter', nodeId: 'CH_0_4' }));
      await storage.saveChapter({ ...chapter(), embedding: undefined, summary: '已更新' });
      expect((await storage.getChapters('chat'))[0]).not.toHaveProperty('embedding');
      expect((await storage.getEmbeddingsForChat('chat')).has('CH_0_4')).toBe(false);
      await storage.deleteChapter('chat', 'CH_5_9');
      expect(await storage.getChapters('chat')).toHaveLength(1); expect((await storage.getEmbeddingsForChat('chat')).has('CH_5_9')).toBe(false);
      expect((await storage.getChapters('other'))[0].embedding).toEqual([1, 0]);
    } finally { await storage.close(); }
  });

  it('evicts 70% of span vectors and preserves all source text, entity/event/chapter vectors and other chats', async () => {
    const storage = new GraphStorage(), deltas = Array.from({ length: 100 }, (_, i) => delta(i));
    try {
      await storage.saveDeltas(deltas); await storage.saveDelta(delta(0, 'other')); await storage.saveChapter(chapter());
      const textBefore = await storage.getDeltas('chat', { includeEmbeddings: false });
      expect(await storage.deleteSpanEmbeddingsBefore('chat', 70)).toBe(70);
      const stored = await storage.getDeltas('chat');
      expect(stored.flatMap(d => d.evidenceSpans).filter(s => s.embedding)).toHaveLength(30);
      expect(stored.flatMap(d => [...d.upsertEntities, ...d.upsertEvents]).every(n => n.embedding?.length === 2)).toBe(true);
      expect(await storage.getDeltas('chat', { includeEmbeddings: false })).toEqual(textBefore);
      expect((await storage.getChapters('chat'))[0].embedding).toEqual([1, 0]);
      expect((await storage.getDeltas('other'))[0].evidenceSpans[0].embedding).toEqual([1, 0]);
      expect(await storage.deleteSpanEmbeddingsBefore('chat', 70)).toBe(0);
      expect(await storage.deleteSpanEmbeddingsBefore('chat', 0)).toBe(0);
    } finally { await storage.close(); }
  });

  it.each([false, true])('round-trips chapters and vectors with includeEmbeddings=%s and preserves the original chat', async includeEmbeddings => {
    const storage = new GraphStorage();
    try {
      await storage.saveDelta(delta(0)); await storage.saveChapter(chapter());
      const backup = await storage.exportJson('chat', { includeEmbeddings }), bundle = parseExportBundle(backup);
      expect(bundle.chapters).toHaveLength(1);
      expect(!!bundle.chapters![0].embedding).toBe(includeEmbeddings);
      await storage.saveChapter(chapter(5, 9, 'copy')); await storage.saveDelta(delta(5, 'copy'));
      await storage.importJson(backup, 'copy');
      const imported = await storage.getChapters('copy');
      expect(imported).toHaveLength(1); expect(imported[0]).toMatchObject({ id: 'CH_0_4', chatId: 'copy' });
      expect(!!imported[0].embedding).toBe(includeEmbeddings);
      expect((await storage.getDeltas('copy'))[0].key).toBe('copy::0::0');
      expect((await storage.getChapters('chat'))[0].embedding).toEqual([1, 0]);
      const legacy = JSON.parse(backup); delete legacy.chapters;
      await storage.importJson(JSON.stringify(legacy), 'copy');
      expect(await storage.getChapters('copy')).toEqual([]); expect((await storage.getEmbeddingsForChat('copy')).has('CH_0_4')).toBe(false);
    } finally { await storage.close(); }
  });

  it('preserves chapter validity after lightweight or full import into a different chat', async () => {
    const storage = new GraphStorage(), deltas = Array.from({ length: 5 }, (_, i) => delta(i)), active = paths(5);
    try {
      await storage.saveDeltas(deltas);
      await storage.saveChapter(createChapterSummary('chat', 0, 4, active, deltas, projectGraph('chat', active, deltas), rawSummary()));
      for (const includeEmbeddings of [false, true]) {
        await storage.importJson(await storage.exportJson('chat', { includeEmbeddings }), 'copy');
        const chapters = await storage.getChapters('copy'), imported = await storage.getDeltas('copy', { includeEmbeddings: false });
        expect(refreshChapterStatuses(chapters, active, imported)[0].status).toBe('ok');
      }
    } finally { await storage.close(); }
  });

  it.each([{ chapters: {} }, { chapters: [{ ...chapter(), floorEnd: -1 }] }, { chapters: [chapter(), chapter()] }, { chapters: [{ ...chapter(), embedding: [null] }] }])('rejects invalid chapters before replacing any data: %j', async patch => {
    const storage = new GraphStorage();
    try {
      await storage.saveChapter(chapter());
      await expect(storage.importJson(JSON.stringify({ version: 1, chatId: 'chat', exportedAt: 1, deltas: [], manualOverrides: createEmptyManualOverrides(), ...patch }))).rejects.toThrow();
      expect(await storage.getChapters('chat')).toHaveLength(1);
    } finally { await storage.close(); }
  });
});

describe('dual track retrieval and Wire arcs', () => {
  it('recalls remote chapters via lexical or vector seeds, propagates to milestones and emits only the top three arcs', () => {
    const graph = projectGraph('chat', paths(12), Array.from({ length: 12 }, (_, i) => delta(i)));
    const chapters = Array.from({ length: 5 }, (_, i) => chapter(i, i + 4));
    for (const vectorOnly of [false, true]) {
      const request = { ...recallRequest(), chapters, queryText: vectorOnly ? '无关键词命中' : '远航', ...(vectorOnly ? { queryEmbedding: [1, 0] } : {}) };
      const result = recall(graph, request), prepared = prepareRecallCandidates(graph, request);
      expect(result.activatedChapterIds).toHaveLength(3); expect(result.wireText).toContain('@ARCS'); expect(result.wireText).toContain('changes="船只沉没"');
      expect(result.seedScores.filter(s => s.nodeType === 'chapter')).toHaveLength(5);
      expect(prepared.ppr.get('ev0')).toBeGreaterThan(0);
      expect(result.usedEmbedding).toBe(vectorOnly);
      expect(estimateTokens(result.wireText)).toBeLessThanOrEqual(request.budget.totalTokens);
    }
  });

  it('loads chapter vectors by chapter ID and invalidates the BM25 cache when chapter text changes', () => {
    const graph = projectGraph('chat', paths(12), [delta(0)]), node = chapter(); delete node.embedding;
    const request = { ...recallRequest(), chapters: [node], nodeEmbeddings: new Map([[node.id, new Float32Array([0, 1])]]), queryEmbedding: [0, 1], queryText: '远航' };
    expect(prepareRecallCandidates(graph, request).seedScores.find(s => s.nodeId === node.id)!.vectorScore).toBe(1);
    expect(prepareRecallCandidates(graph, request).seedScores.find(s => s.nodeId === node.id)!.lexicalScore).toBeGreaterThan(0);
    const changed = { ...node, title: '新的篇章', summary: '新的摘要', netStateChanges: [] };
    expect(prepareRecallCandidates(graph, { ...request, chapters: [changed] }).seedScores.find(s => s.nodeId === node.id)!.lexicalScore).toBe(0);
  });

  it('excludes stale, future, sent-overlapping and other-chat chapters from both retrieval and encoding', () => {
    const graph = projectGraph('chat', paths(12), [delta(0)]), request = recallRequest();
    const chapters = [{ ...chapter(), status: 'stale' as const }, chapter(8, 15), chapter(0, 11), chapter(0, 4, 'other')];
    expect(prepareRecallCandidates(graph, { ...request, chapters }).documents.filter(d => d.type === 'chapter')).toEqual([]);
    const result = recall(graph, { ...request, chapters });
    expect(result.activatedChapterIds).toEqual([]); expect(result.wireText).not.toContain('@ARCS');
    const wire = encodeWire({ chapters: chapters.slice(0, 3), sentFloorIds: [11], truncatedFloorIds: request.truncationPlan.truncatedFloorIds, entities: [], bridgeEvents: [], recalledEvents: [], edges: [], verbatimQuotes: [], budget: request.budget });
    expect(wire.includedChapterIds).toEqual([]);
  });

  it('places @ARCS after @ENT and before @BRIDGE and strictly accounts for all tokens', () => {
    const graph = projectGraph('chat', paths(12), Array.from({ length: 12 }, (_, i) => delta(i))), request = recallRequest();
    let emitted = false;
    for (const totalTokens of [0, 1, 50, 150, 250, 400, 600, 1000, 6000]) {
      const result = recall(graph, { ...request, chapters: [chapter()], budget: { ...request.budget, totalTokens } });
      const usage = result.tokenUsage;
      expect(estimateTokens(result.wireText)).toBeLessThanOrEqual(totalTokens);
      expect(usage.totalUsed).toBe(usage.headerUsed + usage.graphUsed + usage.bridgeUsed + usage.quoteUsed);
      expect(usage.totalUsed).toBeLessThanOrEqual(totalTokens);
      if (result.wireText.includes('@ENT') && result.wireText.includes('@ARCS') && result.wireText.includes('@BRIDGE')) {
        emitted = true;
        expect(result.wireText.indexOf('@ARCS')).toBeGreaterThan(result.wireText.indexOf('@ENT'));
        expect(result.wireText.indexOf('@ARCS')).toBeLessThan(result.wireText.indexOf('@BRIDGE'));
      }
    }
    expect(emitted).toBe(true);
    const input = { sentFloorIds: [], truncatedFloorIds: [0], entities: [entity()], bridgeEvents: [], recalledEvents: [event(0)], edges: [], verbatimQuotes: [], budget: request.budget };
    expect(encodeWire(input)).toEqual(encodeWire({ ...input, chapters: [] }));
  });

  it('dampens entity/event links smoothly above sixteen distinct events while preserving chapter links and PPR mass', () => {
    for (const count of [16, 17, 64]) {
      const graph = projectGraph('chat', paths(count), Array.from({ length: count }, (_, i) => delta(i)));
      const adjacency = buildAdjacency(graph, [chapter()]);
      const weight = count > 16 ? 1 / Math.sqrt(count / 16) : 1;
      expect(adjacency.get('hero')!.get('ev0')).toBeCloseTo(weight);
      expect(adjacency.get('ev0')!.get('hero')).toBeCloseTo(weight);
      expect(adjacency.get('CH_0_4')!.get('hero')).toBe(1);
      expect(adjacency.get('CH_0_4')!.get('ev0')).toBe(1.4);
      const scores = personalizedPageRank(adjacency, new Map([['CH_0_4', 1]]));
      expect([...scores.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    }
  });

  it('counts graph-only event associations and applies damping to explicit entity/event edges', () => {
    const deltas = Array.from({ length: 64 }, (_, i) => { const d = delta(i); d.upsertEvents[0].actorIds = []; d.upsertEdges = [{ id: `e${i}`, kind: 'KNOWS', fromId: 'hero', toId: `ev${i}`, label: '', sourceFloor: i, sourceSwipeId: 0, validFromFloor: i, weight: 1 }]; return d; });
    expect(buildAdjacency(projectGraph('chat', paths(64), deltas)).get('hero')!.get('ev0')).toBeCloseTo(0.5);
  });

  it('downweights remote low-salience trivia by 0.7 while preserving open loops and bridge events', () => {
    const deltas = Array.from({ length: 4 }, (_, i) => { const d = delta(i); d.upsertEvents[0].actorIds = []; d.upsertEvents[0].salience = 0.2; d.evidenceSpans = []; return d; });
    deltas[1].upsertEvents[0].salience = 0.5;
    deltas[2].upsertEvents[0].openLoop = { id: 'loop', description: '待完成', triggerCondition: '重逢', status: 'open' };
    const graph = projectGraph('chat', paths(5), deltas), request = { ...recallRequest(5), queryText: '钥匙交接', budget: { ...recallRequest(5).budget, totalTokens: 10000 } };
    const prepared = prepareRecallCandidates(graph, request);
    expect(prepared.ppr.get('ev0')).toBeCloseTo(prepared.ppr.get('ev1')!);
    const result = recall(graph, request);
    expect(result.activatedEventIds.indexOf('ev0')).toBeGreaterThan(result.activatedEventIds.indexOf('ev1'));
    expect(result.activatedEventIds.indexOf('ev0')).toBeGreaterThan(result.activatedEventIds.indexOf('ev2'));
    expect(result.bridgeEventIds).toEqual(['ev3']);
  });

  it.each(['STATE', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'] as const)('protects low-salience events linked to active anchors by %s', kind => {
    const d = delta(0); d.upsertEvents[0].salience = 0.1;
    const edge: GraphEdge = { id: 'protected', kind, fromId: 'hero', toId: 'ev0', label: '关键状态', validFromFloor: 0, sourceFloor: 0, sourceSwipeId: 0, weight: 1 };
    d.upsertEdges.push(edge);
    const graph = projectGraph('chat', paths(12), [d]), request = { ...recallRequest(), activeEntityAnchors: [{ entityId: 'hero', weight: 1 }], rerankScores: new Map([['ev0', 0]]), rerankThreshold: 0.9 };
    expect(prepareRecallCandidates(graph, request).protectedEvents.has('ev0')).toBe(true);
    expect(recall(graph, request).activatedEventIds).toContain('ev0');
  });
});

describe('runtime compaction orchestration', () => {
  it('immediately marks a chapter stale after manual event deletion and removes it from @ARCS', async () => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(1);
      const eventId = [...f.controller.getState().projectedGraph!.events.keys()][0];
      await f.controller.generateChapterSummary(1, 4);
      expect((await f.controller.runRecallPreview('总结钥匙'))?.activatedChapterIds).toContain('CH_1_4');
      await f.controller.applyManualOverride({ type: 'delete_event', eventId });
      expect(f.controller.getState().chapters[0].status).toBe('stale');
      const result = await f.controller.runRecallPreview('总结钥匙');
      expect(result?.activatedChapterIds).toEqual([]);
      expect(result?.wireText).not.toContain('@ARCS');
    } finally { await f.finish(); }
  });

  it('excludes CH_14_15 when swipe excludes f14 even though f15 is in the far region', async () => {
    const request = recallRequest(17), graph = projectGraph('chat', paths(17), [delta(14), delta(15)]);
    request.truncationPlan.truncatedFloorIds = request.truncationPlan.truncatedFloorIds.filter(id => id !== 14);
    request.truncationPlan.bridgeFloorIds = [];
    request.truncationPlan.farTruncatedFloorIds = [...request.truncationPlan.truncatedFloorIds];
    request.chapters = [chapter(14, 15)];
    expect(prepareRecallCandidates(graph, request).chapters).toEqual([]);
    expect(recall(graph, request).wireText).not.toContain('@ARCS');

    const f = setup(16);
    try {
      // The trailing hidden floor remains historical when swipe removes the last visible reply, f14.
      f.context.chat![15].is_system = true;
      await f.controller.ready; await f.controller.extractFloor(14); await f.controller.extractFloor(15);
      await f.controller.generateChapterSummary(14, 15);
      expect(f.controller.getState().chapters[0].status).toBe('ok');
      await f.controller.generateInterceptor(structuredClone(f.context.chat!), 'swipe');
      const result = f.controller.getState().lastRecall!;
      expect(result.truncationPlan.farTruncatedFloorIds).toContain(15);
      expect(result.truncationPlan.truncatedFloorIds).not.toContain(14);
      expect(result.seedScores.some(score => score.nodeId === 'CH_14_15')).toBe(false);
      expect(result.wireText).not.toContain('@ARCS');
      expect(f.context.setExtensionPrompt).not.toHaveBeenCalledWith('memograph', expect.stringContaining('CH_14_15'), 1, 1, false, 0);
    } finally { await f.finish(); }
  });

  it('invalidates an in-flight interceptor when a chapter is deleted during host token counting', async () => {
    const f = setup(), gate = deferred<number>();
    try {
      f.context.chat!.at(-1)!.mes = '总结钥匙';
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.generateChapterSummary(1, 4);
      const count = vi.spyOn(f.host, 'countTokens').mockReturnValueOnce(gate.promise);
      const prompt = vi.mocked(f.context.setExtensionPrompt!); prompt.mockClear();
      const pending = f.controller.generateInterceptor(structuredClone(f.context.chat!));
      await vi.waitFor(() => expect(count).toHaveBeenCalledWith(expect.stringContaining('CH_1_4')));
      await f.controller.deleteChapterSummary('CH_1_4');
      expect(f.controller.getState().chapters).toEqual([]);
      gate.resolve(1); await pending;
      expect(prompt).toHaveBeenLastCalledWith('memograph', '', 1, 1, false, 0);
      expect(prompt.mock.calls.every(([, text]) => !String(text).includes('CH_1_4'))).toBe(true);
    } finally { gate.resolve(1); await f.finish(); }
  });

  it('restores Regex-cleared history when UI deleteChapterSummary cancels generation and keeps the memory prompt empty', async () => {
    const f = setup(12, settings => { settings.truncation.mode = 'regex'; });
    const gate = deferred<number>();
    try {
      f.context.chat!.at(-1)!.mes = '总结钥匙';
      await f.controller.ready; await f.controller.extractFloor(1);
      await f.controller.generateChapterSummary(1, 4);
      f.context.chat![1].extra = { display_text: '临时显示', other: 'keep' };
      const original = structuredClone(f.host.chat);
      const copy = f.host.chat.map((message, index) => ({ ...message, index, mes: index < 11 ? '' : message.mes }));
      const count = vi.spyOn(f.host, 'countTokens').mockReturnValueOnce(gate.promise);
      const prompt = vi.mocked(f.context.setExtensionPrompt!); prompt.mockClear();
      const saved = vi.spyOn(f.storage, 'saveRecall');
      const pending = f.controller.generateInterceptor(copy);
      await vi.waitFor(() => expect(count).toHaveBeenCalledWith(expect.stringContaining('CH_1_4')));
      await f.controller.deleteChapterSummary('CH_1_4');
      gate.resolve(1); await pending;
      expect(copy.map(message => message.mes)).toEqual(original.map(message => message.mes));
      expect(copy[1].extra).toEqual({ other: 'keep' });
      expect(f.host.chat).toEqual(original);
      expect(saved).not.toHaveBeenCalled();
      expect(f.controller.getState().chapters).toEqual([]);
      expect(f.controller.getState().lastRecall).toBeNull();
      expect(prompt).toHaveBeenLastCalledWith('memograph', '', 1, 1, false, 0);
      expect(prompt.mock.calls.every(([, text]) => text === '')).toBe(true);
    } finally { gate.resolve(1); await f.finish(); }
  });

  it.each(['unextracted', 'shifted', 'error', 'pending'] as const)('rejects %s chapter sources without calling the summary model', async source => {
    const f = setup();
    try {
      await f.controller.ready;
      if (source !== 'unextracted') {
        await f.controller.extractFloor(1);
        const [saved] = await f.storage.getDeltas(f.host.chatId!);
        if (source === 'shifted') { saved.proseHash = ''; saved.status = 'stale_edit'; }
        else saved.status = source;
        await f.storage.saveDelta(saved);
      }
      await expect(f.controller.generateChapterSummary(1, 4)).rejects.toThrow('所选楼层区间没有已同步的有效事件，无法生成章节弧');
      expect(f.llm.complete).not.toHaveBeenCalled();
      expect(await f.storage.getChapters(f.host.chatId!)).toEqual([]);
      expect(f.controller.getState().compactingChapter).toBe(false);
    } finally { await f.finish(); }
  });

  it.each(['prose_edit', 'legacy_stale_mvu', 'legacy_stale_edit'] as const)('accepts %s chapter sources as valid ok records', async source => {
    const f = setup();
    try {
      await f.controller.ready;
      await f.controller.extractFloor(1);
      if (source === 'prose_edit') {
        f.context.chat![1].mes = '已编辑后的新正文';
      } else {
        const [saved] = await f.storage.getDeltas(f.host.chatId!);
        saved.status = source === 'legacy_stale_mvu' ? 'stale_mvu' : 'stale_edit';
        await f.storage.saveDelta(saved);
      }
      const chapter = await f.controller.generateChapterSummary(1, 4);
      expect(chapter).not.toBeNull();
      expect(chapter!.status).toBe('ok');
      expect(f.llm.complete).toHaveBeenCalledOnce();
    } finally { await f.finish(); }
  });

  it('skips the default always-kept f0 when counting and starting auto chapters and recalls the first chapter', async () => {
    const f = setup(12, settings => {
      settings.truncation.alwaysKeepFloor0 = createDefaultSettings().truncation.alwaysKeepFloor0;
      settings.compaction.autoChapterEnabled = true; settings.compaction.autoChapterInterval = 5;
    });
    try {
      await f.controller.ready;
      expect(f.controller.getState().settings.truncation.alwaysKeepFloor0).toBe(true);
      for (let i = 0; i <= 4; i++) await f.controller.extractFloor(i);
      expect(f.llm.complete).not.toHaveBeenCalled();
      await f.controller.extractFloor(5);
      await vi.waitFor(() => expect(f.controller.getState().chapters.map(c => c.id)).toEqual(['CH_1_5']));
      const result = await f.controller.runRecallPreview('总结钥匙之约');
      expect(result?.truncationPlan.sentFloorIds).toContain(0);
      expect(result?.activatedChapterIds).toContain('CH_1_5');
      expect(result?.wireText).toContain('@ARCS');
    } finally { await f.finish(); }
  });

  it('drains the next complete auto chapter when ten extractions finish while the first chapter is pending', async () => {
    const f = setup(12, settings => { settings.compaction.autoChapterEnabled = true; settings.compaction.autoChapterInterval = 5; });
    const gate = deferred<string>(); vi.mocked(f.llm.complete).mockReturnValueOnce(gate.promise);
    try {
      await f.controller.ready;
      for (let i = 0; i < 5; i++) await f.controller.extractFloor(i);
      await vi.waitFor(() => expect(f.llm.complete).toHaveBeenCalledTimes(1));
      for (let i = 5; i < 10; i++) await f.controller.extractFloor(i);
      expect(f.llm.complete).toHaveBeenCalledTimes(1);
      expect(f.controller.getState().compactingChapter).toBe(true);
      gate.resolve(rawSummary());
      await vi.waitFor(() => {
        expect(f.controller.getState().chapters.map(c => [c.id, c.status])).toEqual([['CH_0_4', 'ok'], ['CH_5_9', 'ok']]);
        expect(f.controller.getState().compactingChapter).toBe(false);
      });
      expect(f.llm.complete).toHaveBeenCalledTimes(2);
    } finally { gate.resolve(rawSummary()); await f.finish(); }
  });

  it('defaults auto chapters to off, merges legacy settings and never calls the summary model during extraction', async () => {
    const f = setup(7, settings => { delete (settings as Partial<typeof settings>).compaction; });
    try {
      await f.controller.ready;
      expect(f.controller.getState().settings.compaction).toEqual({ autoChapterEnabled: false, autoChapterInterval: 40, spanVectorKeepRecentFloors: 100 });
      for (let i = 0; i < 5; i++) await f.controller.extractFloor(i);
      expect(f.llm.complete).not.toHaveBeenCalled(); expect(f.controller.getState().chapters).toEqual([]);
    } finally { await f.finish(); }
  });

  it.each([4, 501, 5.5, NaN])('rejects invalid automatic interval %s without changing settings', async autoChapterInterval => {
    const f = setup();
    try {
      await f.controller.ready;
      await expect(f.controller.updateSettings(settings => ({ ...settings, compaction: { ...settings.compaction, autoChapterInterval } }))).rejects.toThrow('5..500');
      expect(f.controller.getState().settings.compaction.autoChapterInterval).toBe(40);
    } finally { await f.finish(); }
  });

  it.each([-1, 0.5, Infinity])('rejects invalid vector retention %s', async spanVectorKeepRecentFloors => {
    const f = setup();
    try { await f.controller.ready; await expect(f.controller.updateSettings(settings => ({ ...settings, compaction: { ...settings.compaction, spanVectorKeepRecentFloors } }))).rejects.toThrow('非负整数'); }
    finally { await f.finish(); }
  });

  it('generates, reuses, forces and deletes chapter summaries without changing deltas or locked snapshots', async () => {
    const f = setup();
    try {
      await f.controller.ready; await f.controller.extractFloor(0); await f.controller.extractFloor(1);
      const eventId = [...f.controller.getState().projectedGraph!.events.keys()][0];
      await f.controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
      const before = await f.storage.getDeltas(f.host.chatId!), overrides = await f.storage.getOverrides(f.host.chatId!);
      const result = await f.controller.generateChapterSummary(0, 1);
      expect(result?.id).toBe('CH_0_1'); expect(f.controller.getState().chapters).toHaveLength(1);
      expect(f.controller.getState().compactingChapter).toBe(false);
      await f.controller.generateChapterSummary(0, 1); expect(f.llm.complete).toHaveBeenCalledTimes(1);
      await f.controller.generateChapterSummary(0, 1, { force: true }); expect(f.llm.complete).toHaveBeenCalledTimes(2);
      await f.controller.deleteChapterSummary('CH_0_1'); expect(f.controller.getState().chapters).toEqual([]);
      expect(await f.storage.getDeltas(f.host.chatId!)).toEqual(before); expect(await f.storage.getOverrides(f.host.chatId!)).toEqual(overrides);
    } finally { await f.finish(); }
  });

  it.each([[-1, 1], [2, 1], [0, 12], [0.5, 1]])('rejects invalid chapter range %s..%s', async (start, end) => {
    const f = setup();
    try { await f.controller.ready; await expect(f.controller.generateChapterSummary(start, end)).rejects.toThrow('楼层范围'); expect(f.llm.complete).not.toHaveBeenCalled(); }
    finally { await f.finish(); }
  });

  it('requires an extraction preset', async () => {
    const f = setup(2, settings => { settings.activeExtractPresetId = null; });
    try { await f.controller.ready; await expect(f.controller.generateChapterSummary(0, 1)).rejects.toThrow('抽取预设'); }
    finally { await f.finish(); }
  });

  it('starts automatic chapters after each custom interval, avoids re-entry and does not block extraction', async () => {
    const f = setup(12, settings => { settings.compaction.autoChapterEnabled = true; settings.compaction.autoChapterInterval = 5; });
    const gate = deferred<string>(); vi.mocked(f.llm.complete).mockReturnValueOnce(gate.promise);
    try {
      await f.controller.ready;
      for (let i = 0; i < 4; i++) await f.controller.extractFloor(i);
      expect(f.llm.complete).not.toHaveBeenCalled();
      await f.controller.extractFloor(4);
      await vi.waitFor(() => expect(f.llm.complete).toHaveBeenCalledTimes(1));
      expect(f.controller.getState().compactingChapter).toBe(true);
      await f.controller.extractFloor(5); expect(f.llm.complete).toHaveBeenCalledTimes(1);
      gate.resolve(rawSummary());
      await vi.waitFor(() => expect(f.controller.getState().chapters.map(c => c.id)).toEqual(['CH_0_4']));
      for (let i = 6; i < 10; i++) await f.controller.extractFloor(i);
      await vi.waitFor(() => expect(f.controller.getState().chapters.map(c => c.id)).toEqual(['CH_0_4', 'CH_5_9']));
      expect(f.llm.complete).toHaveBeenCalledTimes(2);
    } finally { gate.resolve(rawSummary()); await f.finish(); }
  });

  it('reports automatic generation failures as warnings while preserving successful extraction', async () => {
    const f = setup(6, settings => { settings.compaction.autoChapterEnabled = true; settings.compaction.autoChapterInterval = 5; });
    vi.mocked(f.llm.complete).mockRejectedValue(new Error('summary service unavailable'));
    try {
      await f.controller.ready;
      for (let i = 0; i < 5; i++) await f.controller.extractFloor(i);
      await vi.waitFor(() => expect(f.controller.getState().toasts.some(t => t.level === 'warning' && t.message.includes('自动章节'))).toBe(true));
      expect(f.controller.getState().chronicle[4].status).toBe('ok'); expect(f.controller.getState().compactingChapter).toBe(false);
      expect(await f.storage.getDeltas(f.host.chatId!)).toHaveLength(5);
    } finally { await f.finish(); }
  });

  it.each(['chat', 'edit', 'dispose'] as const)('discards a late summary after %s cancellation and clears the busy flag', async change => {
    const f = setup(6), gate = deferred<string>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      vi.mocked(f.llm.complete).mockReturnValueOnce(gate.promise);
      const oldChatId = f.host.chatId!, pending = f.controller.generateChapterSummary(0, 1);
      await vi.waitFor(() => expect(f.controller.getState().compactingChapter).toBe(true));
      if (change === 'chat') { f.context.chatId = 'new'; f.events.get('CHAT_CHANGED')!(); }
      if (change === 'edit') { f.context.chat![0].mes = '已编辑'; f.events.get('MESSAGE_EDITED')!(0); }
      if (change === 'dispose') f.controller.dispose();
      expect(f.controller.getState().compactingChapter).toBe(false);
      gate.resolve(rawSummary()); expect(await pending).toBeNull();
      expect(await f.storage.getChapters(oldChatId)).toEqual([]);
    } finally { gate.resolve(rawSummary()); await f.finish(); }
  });

  it('cancels queued generation before the model starts when the chat changes during refresh', async () => {
    const f = setup(6), gate = deferred<FloorDelta[]>();
    try {
      await f.controller.ready;
      const original = f.storage.getDeltas.bind(f.storage);
      vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(() => gate.promise).mockImplementation(original);
      const pending = f.controller.generateChapterSummary(0, 4);
      await vi.waitFor(() => expect(f.storage.getDeltas).toHaveBeenCalled());
      f.context.chatId = 'new'; f.events.get('CHAT_CHANGED')!();
      gate.resolve([]);
      expect(await pending).toBeNull(); expect(f.llm.complete).not.toHaveBeenCalled();
      expect(f.controller.getState().chapters).toEqual([]);
    } finally { gate.resolve([]); await f.finish(); }
  });

  it('starts automatic generation in a new chat while an aborted old request is still pending', async () => {
    const f = setup(6, settings => { settings.compaction.autoChapterEnabled = true; settings.compaction.autoChapterInterval = 5; }), gate = deferred<string>();
    vi.mocked(f.llm.complete).mockReturnValueOnce(gate.promise);
    try {
      await f.controller.ready;
      const oldChatId = f.host.chatId!;
      for (let i = 0; i < 5; i++) await f.controller.extractFloor(i);
      await vi.waitFor(() => expect(f.llm.complete).toHaveBeenCalledTimes(1));
      f.context.chatId = 'new'; f.events.get('CHAT_CHANGED')!();
      for (let i = 0; i < 5; i++) await f.controller.extractFloor(i);
      await vi.waitFor(() => expect(f.controller.getState().chapters.map(c => c.id)).toEqual(['CH_0_4']));
      expect(f.llm.complete).toHaveBeenCalledTimes(2);
      expect(await f.storage.getChapters(oldChatId)).toEqual([]);
      gate.resolve(rawSummary());
    } finally { gate.resolve(rawSummary()); await f.finish(); }
  });

  it('detects changed source data before saving even if no host swipe/delete event arrives', async () => {
    const f = setup(6), gate = deferred<string>();
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      vi.mocked(f.llm.complete).mockReturnValueOnce(gate.promise);
      const pending = f.controller.generateChapterSummary(0, 1);
      await vi.waitFor(() => expect(f.controller.getState().compactingChapter).toBe(true));
      f.context.chat![0].swipe_id = 1; gate.resolve(rawSummary());
      expect(await pending).toBeNull(); expect(await f.storage.getChapters(f.host.chatId!)).toEqual([]);
    } finally { gate.resolve(rawSummary()); await f.finish(); }
  });

  it('prunes old spans through the controller, treats zero as unlimited and keeps extraction success on cleanup failure', async () => {
    const f = setup(10);
    try {
      await f.controller.ready;
      await f.storage.saveDeltas(Array.from({ length: 10 }, (_, i) => delta(i, f.host.chatId!)));
      expect(await f.controller.pruneOldSpanVectors(0)).toEqual({ deletedCount: 0 });
      expect(await f.controller.pruneOldSpanVectors(4)).toEqual({ deletedCount: 6 });
      expect((await f.storage.getDeltas(f.host.chatId!)).flatMap(d => d.evidenceSpans).filter(s => s.embedding)).toHaveLength(4);
      await expect(f.controller.pruneOldSpanVectors(-1)).rejects.toThrow('非负整数');
      vi.spyOn(f.storage, 'deleteSpanEmbeddingsBefore').mockRejectedValue(new Error('cleanup unavailable'));
      await expect(f.controller.extractFloor(0, { force: true })).resolves.toBeUndefined();
      expect(f.controller.getState().chronicle[0].status).toBe('ok');
    } finally { await f.finish(); }
  });

  it('automatically removes out-of-window vectors and never prunes with unlimited retention', async () => {
    const f = setup(10, settings => { settings.compaction.spanVectorKeepRecentFloors = 4; });
    try {
      await f.controller.ready;
      await f.storage.saveDeltas(Array.from({ length: 10 }, (_, i) => delta(i, f.host.chatId!)));
      const prune = vi.spyOn(f.storage, 'deleteSpanEmbeddingsBefore');
      await f.controller.extractFloor(9, { force: true });
      await vi.waitFor(async () => expect((await f.storage.getDeltas(f.host.chatId!)).flatMap(d => d.evidenceSpans).filter(s => s.embedding)).toHaveLength(3));
      expect(prune).toHaveBeenCalledWith(f.host.chatId, 6);
      await f.controller.updateSettings(settings => ({ ...settings, compaction: { ...settings.compaction, spanVectorKeepRecentFloors: 0 } }));
      prune.mockClear(); await f.controller.extractFloor(8, { force: true }); expect(prune).not.toHaveBeenCalled();
    } finally { await f.finish(); }
  });

  it('keeps chapter vectors out of runtime state but loads them for controller recall', async () => {
    const f = setup(12, settings => { settings.embeddingPresets = [createDefaultEmbeddingPreset()]; settings.activeEmbeddingPresetId = settings.embeddingPresets[0].id; });
    try {
      await f.controller.ready; await f.controller.extractFloor(0);
      const result = await f.controller.generateChapterSummary(0, 4);
      expect(result!.embedding).toEqual([1, 0]); expect(f.controller.getState().chapters[0]).not.toHaveProperty('embedding');
      const recalled = await f.controller.runRecallPreview('unmatchedquery');
      expect(recalled?.activatedChapterIds).toEqual(['CH_0_4']); expect(recalled?.wireText).toContain('@ARCS');
      expect(recalled?.seedScores.find(s => s.nodeType === 'chapter')?.vectorScore).toBe(1);
      expect((await f.storage.getChapters(f.host.chatId!))[0].embedding).toEqual([1, 0]);
    } finally { await f.finish(); }
  });
});

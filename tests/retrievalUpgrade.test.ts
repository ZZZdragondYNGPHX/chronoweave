import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryFileTransport } from '../src/core/localFileStore';
import { BM25Index, tokenize } from '../src/core/bm25';
import { buildExtractionPrompt, createFloorDelta, Extractor, type ExtractionInput } from '../src/core/extractor';
import { EmbeddingClient, LlmClient, RerankClient } from '../src/core/llmClient';
import { buildLocalRecallContext, isShortContinueMessage, planRecallQueries } from '../src/core/queryPlanner';
import { recall, selectRerankCandidates } from '../src/core/recall';
import { projectGraph } from '../src/core/ledger';
import { DevLogger } from '../src/core/devLogger';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { encodeWire, estimateTokens } from '../src/core/wireEncoder';
import { hashInput, hashJson, hashPairedUser, hashText } from '../src/core/hash';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createDefaultSettings, createDefaultLlmPreset, createDefaultEmbeddingPreset, createDefaultRerankPreset } from '../src/types/settings';
import { createEmptyManualOverrides, type EntityNode, type EventNode, type GraphEdge } from '../src/types/graph';
import type { TruncationPlan } from '../src/types/recall';

const logger = new DevLogger({ debugLogging: true, mirrorToConsole: false, maxLogEntries: 100 });
const settings = createDefaultSettings();
const plan: TruncationPlan = { totalFloors: 10, sentFloorIds: [0, 8, 9], truncatedFloorIds: [1, 2, 3, 4, 5, 6, 7], bridgeFloorIds: [7], farTruncatedFloorIds: [1, 2, 3, 4, 5, 6], hiddenFloorIds: [], alwaysKeptFloor0: true };
const entity = (id: string, firstFloor = 1): EntityNode => ({ id, name: id, kind: 'character', aliases: [], summary: '', firstFloor, lastFloor: firstFloor });
const event = (id: string, floorId: number, atom = id, actorIds: string[] = []): EventNode => ({ id, floorId, swipeId: 0, modality: 'FACT', actorIds, targetIds: [], atom, verbatimQuotes: [], salience: 1 });
const edge = (id: string, kind: GraphEdge['kind'], fromId: string, toId: string): GraphEdge => ({ id, kind, fromId, toId, label: id, weight: 1, sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2 });
const extractionInput = (floorId = 1): ExtractionInput => ({ chatId: 'chat', floorId, swipeId: 0, cleanedProse: '林在书房等待铜钥匙', previousProse: [], mvuSnapshot: null, graph: projectGraph('chat', [], []), role: 'assistant', speaker: '林' });
const extractionJson = (hooks = true) => JSON.stringify({ entities: [{ id: 'lin', name: '林', kind: 'character', aliases: ['小林'], summary: '持钥匙的人' }], events: [{ id: 'ev', modality: 'FACT', atom: '林在书房等待铜钥匙', actorIds: ['lin'], targetIds: [], verbatimQuotes: ['铜钥匙'], salience: 1 }], edges: [], ...(hooks ? { nextTurnHooks: { activeEntityIds: ['lin', 'ghost'], cues: ['铜钥匙的秘密', '', '  ', '书房'] } } : {}) });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('Chinese retrieval tokens', () => {
  it('removes high-frequency unigrams while retaining every bigram, keywords and alias bonuses', () => {
    expect(tokenize('的了是在我')).toEqual(['的了', '了是', '是在', '在我']);
    expect(tokenize('铜钥匙 HELLO World')).toEqual(expect.arrayContaining(['铜', '钥', '匙', '铜钥', '钥匙', 'hello', 'world']));
    const index = new BM25Index([{ id: 'key', text: '铜钥匙', names: ['信物'] }, { id: 'noise', text: '我在这里的了是' }]);
    expect(index.search('铜钥匙').get('key')).toBeGreaterThan(index.search('铜钥匙').get('noise')!);
    expect(index.search('信物').get('key')).toBeGreaterThan(5);
    expect(index.search('的').get('noise')).toBe(0);
  });
});

describe('standard rerank transport', () => {
  it.each(['results', 'data'])('constructs /v1/rerank requests and parses %s with either score key', async field => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ [field]: [{ index: 0, relevance_score: 0.2 }, { index: 1, score: 0.9 }] }));
    const client = new RerankClient(fetcher, logger);
    const preset = { ...createDefaultRerankPreset(), apiKey: 'test-rerank-key', topN: 100 };
    expect(await client.rerank(preset, '查询', ['相关', '无关'])).toEqual([{ index: 1, relevanceScore: 0.9 }, { index: 0, relevanceScore: 0.2 }]);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/rerank');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-rerank-key' });
    expect(JSON.parse(String(init?.body))).toEqual({ model: preset.model, query: '查询', documents: ['相关', '无关'], top_n: 2 });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    client.dispose();
  });
  it('applies excluded parameters, floors top_n and probes models/connectivity', async () => {
    const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }] }) : Response.json({ results: [{ index: 0, score: 0.8 }] }));
    const client = new RerankClient(fetcher, logger);
    const preset = { ...createDefaultRerankPreset(), excludedParams: 'model', topN: 1.9 };
    expect(await client.fetchModels(preset)).toEqual(['a', 'b']);
    expect(await client.testPreset(preset)).toMatchObject({ ok: true });
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ query: '测试查询', documents: ['MemoGraph 记忆测试', '无关文本'], top_n: 1 });
    client.dispose();
  });
  it.each([
    {}, { results: [{ index: -1, score: 0.5 }] }, { results: [{ index: 2, score: 0.5 }] },
    { results: [{ index: 0, score: '0.5' }] }, { results: [{ index: 0.5, score: 0.5 }] },
    { results: [{ index: 0, score: 0.5 }, { index: 0, score: 0.4 }] },
  ])('rejects malformed response %j', async response => {
    const client = new RerankClient(vi.fn(async () => Response.json(response)), logger);
    await expect(client.rerank(createDefaultRerankPreset(), 'query', ['one', 'two'])).rejects.toThrow('Rerank');
    client.dispose();
  });
  it('surfaces HTTP errors, invalid JSON and network failures with redacted probe details', async () => {
    const preset = { ...createDefaultRerankPreset(), apiKey: 'opaque-rerank-secret' };
    const client = new RerankClient(vi.fn(async () => new Response(`denied ${preset.apiKey}`, { status: 401 })), logger);
    await expect(client.rerank(preset, 'query', ['one'])).rejects.toThrow('API HTTP 401');
    const result = await client.testPreset(preset);
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('[REDACTED]') });
    expect(result.detail).not.toContain(preset.apiKey);
    client.dispose();
    const invalid = new RerankClient(vi.fn(async () => new Response('{')), logger);
    await expect(invalid.rerank(preset, 'q', ['one'])).rejects.toThrow(); invalid.dispose();
    const offline = new RerankClient(vi.fn(async () => { throw new TypeError('offline'); }), logger);
    await expect(offline.rerank(preset, 'q', ['one'])).rejects.toThrow('offline'); offline.dispose();
  });
  it('times out and aborts pending requests on cancellation or dispose, rejecting subsequent work', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>(async () => new Promise(() => {}));
    const client = new RerankClient(fetcher, logger), preset = { ...createDefaultRerankPreset(), timeoutSec: 1 };
    const timed = expect(client.rerank(preset, 'q', ['one'])).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(1000); await timed;
    const abort = new AbortController();
    const cancelled = expect(client.rerank(preset, 'q', ['one'], abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    abort.abort(); await cancelled;
    const disposed = expect(client.rerank(preset, 'q', ['one'])).rejects.toMatchObject({ name: 'AbortError' });
    client.dispose(); await disposed;
    await expect(client.rerank(preset, 'q', ['one'])).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledTimes(3); expect(vi.getTimerCount()).toBe(0);
  });
});

describe('local context and graph-aware planning', () => {
  it.each(['', ' …… ', '!!!', '继续。', '继续吧', '接着', '下一步', '然后呢？', '嗯', '好的', 'OK', 'continue', 'next', 'Go on!'])('recognizes short continuation %j', text => { expect(isShortContinueMessage(text)).toBe(true); });
  it.each(['继续调查铜钥匙', '我在书房等你', '好像有人来了', 'next door'])('preserves substantive intent %j', text => { expect(isShortContinueMessage(text)).toBe(false); });
  it('deduplicates the user query and uses active events/hooks for continuation without the kept opening anchor', () => {
    const opening = createFloorDelta(extractionInput(0), JSON.stringify({ entities: [{ id: 'old', name: '开场人物', kind: 'character', aliases: [] }], events: [], edges: [] }), undefined, logger);
    const active = createFloorDelta(extractionInput(8), extractionJson(), undefined, logger);
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 8, swipeId: 0 }], [opening, active]);
    const base = { recentTexts: ['林在书房等待铜钥匙', '继续'], latestAssistantText: '林在书房等待铜钥匙', truncationPlan: plan, deltas: [opening, active], graph };
    const context = buildLocalRecallContext({ ...base, latestUserText: '继续' });
    expect(context.queries).toEqual(['林在书房等待铜钥匙', '铜钥匙的秘密', '书房']);
    expect(context.activeEntityAnchors).toEqual([{ entityId: active.upsertEntities[0].id, weight: 1 }]);
    const normal = buildLocalRecallContext({ ...base, latestUserText: '查找铜钥匙', recentTexts: ['查找铜钥匙', '林在等候', '查找铜钥匙'] });
    expect(normal.queries).toEqual(['查找铜钥匙', '林在等候']);
  });
  it('decays older active anchors and rejects stale or inactive swipes', () => {
    const older = createFloorDelta(extractionInput(8), extractionJson(), undefined, logger);
    const newer = createFloorDelta(extractionInput(9), JSON.stringify({ entities: [{ id: 'other', name: '周', kind: 'character', aliases: [] }], events: [], edges: [] }), undefined, logger);
    const graph = projectGraph('chat', [{ floorId: 8, swipeId: 0 }, { floorId: 9, swipeId: 0 }], [older, newer]);
    const local = buildLocalRecallContext({ latestUserText: '继续', recentTexts: [], truncationPlan: plan, deltas: [older, newer, { ...older, swipeId: 1 }], graph });
    expect(local.activeEntityAnchors.find(anchor => anchor.entityId === older.upsertEntities[0].id)?.weight).toBeLessThan(local.activeEntityAnchors.find(anchor => anchor.entityId === newer.upsertEntities[0].id)!.weight);
  });
  it('parses fenced JSON, filters hallucinated IDs and bounds registry, loops and queries', async () => {
    const graph = projectGraph('chat', [], []);
    for (let i = 0; i < 100; i++) graph.entities.set(`e${i}`, { ...entity(`e${i}`), summary: '长'.repeat(80) });
    for (let i = 0; i < 30; i++) graph.events.set(`ev${i}`, { ...event(`ev${i}`, 1), openLoop: { id: `l${i}`, status: i === 29 ? 'resolved' : 'open', description: '归还', triggerCondition: '见面' } });
    const llm = new LlmClient();
    const complete = vi.spyOn(llm, 'complete').mockResolvedValue('```json\n{"queries":["钥匙","书房","钥匙"," ","秘密","人物","第五条"],"entityIds":["e99","ghost","e0"],"loopIds":["ev28","ev29","ghost"]}\n```');
    const result = await planRecallQueries(llm, createDefaultLlmPreset(), { recentTexts: ['前文', '悬念', '继续'], shortContinue: true, graph }, undefined, logger);
    expect(result).toEqual({ queries: ['钥匙', '书房', '秘密', '人物'], entityIds: ['e99'], loopIds: ['ev28'] });
    const payload = JSON.parse(complete.mock.calls[0][1][1].content);
    expect(payload.entityRegistry).toHaveLength(80); expect(payload.entityRegistry[0].summary).toHaveLength(40);
    expect(payload.openLoops).toHaveLength(25); expect(payload.shortContinue).toBe(true);
    complete.mockResolvedValue('{"queries":[],"entityIds":[],"loopIds":[]}');
    await expect(planRecallQueries(llm, createDefaultLlmPreset(), { recentTexts: [], shortContinue: true, graph }, undefined, logger)).rejects.toThrow('有效查询');
    llm.dispose();
  });
});

function protectedGraph() {
  const graph = projectGraph('chat', [], []);
  for (const id of ['lin', 'chen', 'drawer']) graph.entities.set(id, entity(id));
  const events = [event('core', 2, '铜钥匙交接', ['lin']), event('cause', 1, '上游因果'), event('gap-event', 3, '陈不知道秘密'), event('loop', 4, '承诺归还', ['lin']), event('planner-loop', 5, '雨夜约定'), event('noise', 6, '铜钥匙旁的无关闲聊'), event('bridge', 7, '桥接'), event('active', 8, '活跃窗秘密')];
  events.find(e => e.id === 'loop')!.openLoop = { id: 'l', status: 'open', description: '归还', triggerCondition: '见面' };
  events.find(e => e.id === 'planner-loop')!.openLoop = { id: 'p', status: 'open', description: '约定', triggerCondition: '雨夜' };
  for (const e of events) graph.events.set(e.id, e);
  for (const e of [edge('causal', 'CAUSES', 'cause', 'core'), edge('gap', 'UNAWARE_OF', 'lin', 'gap-event'), edge('mind', 'CONCEALS', 'chen', 'cause'), edge('state', 'STATE', 'lin', 'drawer')]) graph.edges.set(e.id, e);
  graph.spans.set('noise-span', { id: 'noise-span', floorId: 6, swipeId: 0, role: 'assistant', speaker: '林', text: '铜钥匙噪声原句', entityIds: [], eventIds: [] });
  graph.events.get('core')!.embedding = [0, 1]; graph.events.get('noise')!.embedding = [1, 0];
  return graph;
}
describe('multi-track protected recall', () => {
  it('returns a complete empty snapshot when no floor is truncated', () => {
    const snapshot = recall(protectedGraph(), { queryText: '继续', recentTexts: [], truncationPlan: { ...plan, truncatedFloorIds: [] }, budget: settings.budget }, logger);
    expect(snapshot).toMatchObject({ skipReason: 'no_truncated_floors', wireText: '', usedEmbedding: false, tokenUsage: { totalUsed: 0 }, activatedEventIds: [] });
  });
  it('fuses deduplicated lexical queries and maximum multi-vector similarity while retaining single-vector support', () => {
    const graph = protectedGraph();
    const base = { queryText: '无匹配', queries: ['铜钥匙', '陈不知道秘密', '铜钥匙'], recentTexts: [], truncationPlan: plan, budget: settings.budget };
    const snapshot = recall(graph, { ...base, queryEmbeddings: [[1, 0], [0, 1]] }, logger);
    expect(snapshot.effectiveQueryText).toBe('铜钥匙\n陈不知道秘密');
    expect(snapshot.seedScores.find(score => score.nodeId === 'core')?.vectorScore).toBe(1);
    expect(snapshot.seedScores.find(score => score.nodeId === 'noise')?.vectorScore).toBe(1);
    expect(snapshot.seedScores.find(score => score.nodeId === 'gap-event')!.lexicalScore).toBeGreaterThan(0);
    expect(recall(graph, { ...base, queryEmbedding: [0, 1] }, logger).seedScores.find(score => score.nodeId === 'core')?.vectorScore).toBe(1);
  });
  it('seeds active entities and planner loops even with no textual matches, preserving states and cognition gaps', () => {
    const snapshot = recall(protectedGraph(), { queryText: 'zzzz', recentTexts: [], activeEntityAnchors: [{ entityId: 'lin', weight: 0.8 }], plannerLoopIds: ['planner-loop'], truncationPlan: plan, budget: { ...settings.budget, totalTokens: 10000 } }, logger);
    expect(snapshot.seedScores.find(score => score.nodeId === 'lin')).toMatchObject({ lexicalScore: 0, anchorScore: 0.8 });
    expect(snapshot.seedScores.find(score => score.nodeId === 'planner-loop')!.anchorScore).toBe(1);
    expect(snapshot.activatedEventIds).toEqual(expect.arrayContaining(['gap-event', 'loop', 'planner-loop']));
    expect(snapshot.activatedEdgeIds).toEqual(expect.arrayContaining(['state', 'gap']));
    expect(snapshot.activatedEventIds).not.toContain('active');
  });
  it('filters low-scored far noise while preserving bridge, active cognition/loops and post-rerank causal context', () => {
    const graph = protectedGraph();
    const scores = new Map([...graph.events.keys(), ...graph.spans.keys()].map(id => [id, id === 'core' ? 0.95 : 0.01]));
    const snapshot = recall(graph, { queryText: '铜钥匙', recentTexts: [], activeEntityAnchors: [{ entityId: 'lin', weight: 1 }], plannerLoopIds: ['planner-loop'], rerankScores: scores, truncationPlan: plan, budget: { ...settings.budget, totalTokens: 10000 } }, logger);
    expect(snapshot.usedRerank).toBe(true);
    expect(snapshot.activatedEventIds).toEqual(expect.arrayContaining(['core', 'cause', 'gap-event', 'loop', 'planner-loop', 'bridge']));
    expect(snapshot.bridgeEventIds).toEqual(['bridge']);
    expect(snapshot.activatedEdgeIds).toEqual(expect.arrayContaining(['causal', 'gap', 'mind', 'state']));
    expect(snapshot.activatedEventIds).not.toContain('noise'); expect(snapshot.activatedSpanIds).not.toContain('noise-span');
    expect(snapshot.wireText).not.toContain('铜钥匙噪声原句');
    expect(snapshot.seedScores.find(score => score.nodeId === 'core')?.rerankScore).toBe(0.95);
    for (const totalTokens of [0, 100, 400, 1000]) {
      const limited = recall(graph, { queryText: '铜钥匙', recentTexts: [], plannerEntityIds: ['lin'], rerankScores: scores, truncationPlan: plan, budget: { ...settings.budget, totalTokens } }, logger);
      expect(estimateTokens(limited.wireText)).toBeLessThanOrEqual(totalTokens);
      if (limited.activatedEventIds.includes('core')) expect(limited.activatedEdgeIds).toEqual(expect.arrayContaining(['causal', 'mind']));
    }
  });
});

describe('paired extraction and backup compatibility', () => {
  it('passes the paired user action explicitly, canonicalizes hooks, trims cues and omits empty hooks', () => {
    const input = { ...extractionInput(), pairedUserMessage: { floorId: 0, speaker: '玩家', cleanedProse: '我打算伪装身份拿走钥匙' } };
    const prompt = buildExtractionPrompt(input);
    expect(JSON.parse(prompt[1].content).pairedUserMessage).toEqual(input.pairedUserMessage);
    expect(prompt[0].content).toContain('PLAN/BELIEF');
    const output = JSON.parse(extractionJson()); output.nextTurnHooks.cues = ['', ' ', ...Array.from({ length: 9 }, (_, i) => `线索${i}`)];
    const delta = createFloorDelta(input, JSON.stringify(output), undefined, logger);
    expect(delta.nextTurnHooks).toEqual({ activeEntityIds: [delta.upsertEntities[0].id], cues: Array.from({ length: 6 }, (_, i) => `线索${i}`) });
    expect(createFloorDelta(input, extractionJson(false), undefined, logger)).not.toHaveProperty('nextTurnHooks');
    output.nextTurnHooks = { activeEntityIds: ['ghost'], cues: [' '] };
    expect(createFloorDelta(input, JSON.stringify(output), undefined, logger)).not.toHaveProperty('nextTurnHooks');
  });
  it('round-trips hooks through IndexedDB and v1 JSON while accepting legacy backups and rejecting invalid hook arrays', async () => {
    const delta = createFloorDelta(extractionInput(), extractionJson(), undefined, logger);
    const storage = new GraphStorage();
    try {
      await storage.saveDelta(delta);
      const json = await storage.exportJson('chat');
      expect(parseExportBundle(json).deltas[0].nextTurnHooks).toEqual(delta.nextTurnHooks);
      await storage.importJson(json, 'imported');
      expect((await storage.getDeltas('imported'))[0].nextTurnHooks).toEqual(delta.nextTurnHooks);
      const bundle = JSON.parse(json); delete bundle.deltas[0].nextTurnHooks;
      expect(parseExportBundle(JSON.stringify(bundle)).deltas[0]).not.toHaveProperty('nextTurnHooks');
      bundle.deltas[0].nextTurnHooks = { activeEntityIds: [12], cues: [] };
      expect(() => parseExportBundle(JSON.stringify(bundle))).toThrow('nextTurnHooks');
    } finally { await storage.close(); }
  });
});

async function runtimeFixture(kind: 'far' | 'bridge' | 'none' = 'far', legacy = false, legacyRerankEnabled?: boolean) {
  const saved = createDefaultSettings();
  saved.developer.mirrorToConsole = false;
  saved.truncation = { ...saved.truncation, mode: 'interceptor', keepRecentFloors: kind === 'none' ? 20 : 2, alwaysKeepFloor0: false };
  saved.budget = { ...saved.budget, bridgeMaxFloors: kind === 'bridge' ? 10 : 1 };
  saved.llmPresets = [{ ...createDefaultLlmPreset(), stream: false }]; saved.activeExtractPresetId = saved.llmPresets[0].id;
  saved.embeddingPresets = [createDefaultEmbeddingPreset()]; saved.activeEmbeddingPresetId = saved.embeddingPresets[0].id;
  saved.rerankPresets = [createDefaultRerankPreset()]; saved.activeRerankPresetId = saved.rerankPresets[0].id;
  saved.retrieval = { ...saved.retrieval, queryRewriteEnabled: true, queryRewritePresetId: null };
  if (legacyRerankEnabled !== undefined) Object.assign(saved.retrieval, { rerankEnabled: legacyRerankEnabled });
  if (legacy) { delete (saved as Partial<typeof saved>).rerankPresets; delete (saved as Partial<typeof saved>).retrieval; }
  const context: StContext = { chatId: 'room', chat: [
    { mes: '林在书房等待铜钥匙', name: '林' }, { mes: '林在书房等待铜钥匙', name: '林' },
    { mes: '林在书房等待铜钥匙', name: '林' }, { mes: '继续', name: '玩家', is_user: true },
  ], chatMetadata: {}, extensionSettings: { memograph: saved }, setExtensionPrompt: vi.fn(), saveSettingsDebounced: vi.fn() };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const transport = new MemoryFileTransport(), host = new HostBridge(), storage = new GraphStorage({ transport });
  const llm = new LlmClient(), embeddings = new EmbeddingClient(), rerank = new RerankClient(), extractor = new Extractor();
  const extract = vi.spyOn(extractor, 'extract').mockImplementation(async input => {
    const delta = createFloorDelta(input, extractionJson(), undefined, logger);
    delta.upsertEvents[0].embedding = [1, 0];
    return delta;
  });
  const complete = vi.spyOn(llm, 'complete').mockResolvedValue('{"queries":["铜钥匙秘密","书房"],"entityIds":[],"loopIds":[]}');
  const embed = vi.spyOn(embeddings, 'embed').mockImplementation(async (_preset, texts) => texts.map(() => [1, 0]));
  const rank = vi.spyOn(rerank, 'rerank').mockImplementation(async (_preset, _query, documents) => documents.map((_, index) => ({ index, relevanceScore: 0.9 })));
  const controller = new MemoGraphRuntimeController(host, storage, { llm, embeddings, rerank, extractor });
  await controller.ready;
  for (const floor of [0, 1, 2]) await controller.extractFloor(floor);
  complete.mockClear(); embed.mockClear(); rank.mockClear();
  return { controller, context, host, storage, transport, complete, embed, rank, extract, rerank, finish: async () => { controller.dispose(); await storage.close(); } };
}

describe('recall controller gates and lifecycle', () => {
  it('migrates an explicitly disabled legacy rerank and uses only the active preset thereafter', async () => {
    const f = await runtimeFixture('far', false, false);
    try {
      const settings = f.controller.getState().settings;
      const presetId = settings.rerankPresets[0].id;
      expect(settings.activeRerankPresetId).toBeNull();
      expect(settings.retrieval).not.toHaveProperty('rerankEnabled');
      expect(await f.controller.runRecallPreview()).toMatchObject({ usedRerank: false });
      expect(f.rank).not.toHaveBeenCalled();
      await f.controller.updateSettings(s => ({ ...s, activeRerankPresetId: presetId, retrieval: Object.assign(s.retrieval, { rerankEnabled: false }) }));
      expect(f.controller.getState().settings.retrieval).not.toHaveProperty('rerankEnabled');
      expect(await f.controller.runRecallPreview()).toMatchObject({ usedRerank: true });
      expect(f.rank).toHaveBeenCalledOnce();
      await f.controller.updateSettings(s => ({ ...s, activeRerankPresetId: null }));
      expect(await f.controller.runRecallPreview()).toMatchObject({ usedRerank: false });
      expect(f.rank).toHaveBeenCalledOnce();
    } finally { await f.finish(); }
  });

  it('skips all remote retrieval with no truncated floors, including guard wrappers', async () => {
    const f = await runtimeFixture('none');
    try {
      await f.controller.updateSettings(s => ({ ...s, compatibility: { ...s.compatibility, fenceWireForGuards: true } }));
      const result = await f.controller.runRecallPreview();
      expect(result).toMatchObject({ skipReason: 'no_truncated_floors', wireText: '', tokenUsage: { totalUsed: 0 } });
      expect(f.complete).not.toHaveBeenCalled(); expect(f.embed).not.toHaveBeenCalled(); expect(f.rank).not.toHaveBeenCalled();
    } finally { await f.finish(); }
  });
  it('retains bridge-only embedding scoring but skips Query Planner and Rerank', async () => {
    const f = await runtimeFixture('bridge');
    try {
      const result = await f.controller.runRecallPreview();
      expect(result).toMatchObject({ skipReason: 'bridge_only', usedEmbedding: true, usedQueryRewrite: false, usedRerank: false });
      expect(f.complete).not.toHaveBeenCalled(); expect(f.embed).toHaveBeenCalledOnce(); expect(f.rank).not.toHaveBeenCalled();
    } finally { await f.finish(); }
  });
  it('runs Planner, batched embeddings and Rerank once before repeated budget contraction', async () => {
    const f = await runtimeFixture();
    try {
      const count = vi.spyOn(f.host, 'countTokens').mockImplementation(async text => estimateTokens(text)).mockResolvedValueOnce(5000).mockResolvedValueOnce(5000);
      const result = await f.controller.runRecallPreview();
      expect(count.mock.calls.length).toBeGreaterThan(1);
      expect(f.complete).toHaveBeenCalledOnce(); expect(f.embed).toHaveBeenCalledOnce(); expect(f.rank).toHaveBeenCalledOnce();
      expect(f.embed.mock.calls[0][1]).toEqual(['铜钥匙秘密', '书房']);
      expect(result).toMatchObject({ usedQueryRewrite: true, usedRerank: true, rewrittenQueries: ['铜钥匙秘密', '书房'], effectiveQueryText: '铜钥匙秘密\n书房' });
      expect(result!.tokenUsage.totalUsed).toBeLessThanOrEqual(f.controller.getState().settings.budget.totalTokens);
      expect(f.rank.mock.calls[0][2].length).toBeGreaterThan(0);
    } finally { await f.finish(); }
  });
  it('degrades independently on Planner/Rerank failures and publishes warnings without interrupting recall', async () => {
    const f = await runtimeFixture();
    try {
      f.complete.mockRejectedValue(new Error('planner unavailable'));
      f.rank.mockRejectedValue(new Error('rerank unavailable'));
      const result = await f.controller.runRecallPreview();
      expect(result).toMatchObject({ usedQueryRewrite: false, usedRerank: false, wireText: expect.stringContaining('铜钥匙') });
      expect(result!.effectiveQueryText).not.toContain('继续');
      expect(f.embed).toHaveBeenCalledOnce(); expect(f.rank).toHaveBeenCalledOnce();
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'warning').map(toast => toast.message)).toEqual(expect.arrayContaining([expect.stringContaining('Query 重写不可用'), expect.stringContaining('Rerank 不可用')]));
    } finally { await f.finish(); }
  });
  it.each(['planner', 'embedding', 'rerank'] as const)('discards a late %s result after a silent chat switch', async phase => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      if (phase === 'planner') f.complete.mockImplementationOnce(async () => { entered(); await gate; return '{"queries":["秘密"],"entityIds":[],"loopIds":[]}'; });
      if (phase === 'embedding') f.embed.mockImplementationOnce(async () => { entered(); await gate; return [[1, 0]]; });
      if (phase === 'rerank') f.rank.mockImplementationOnce(async () => { entered(); await gate; return [{ index: 0, relevanceScore: 1 }]; });
      const save = vi.spyOn(f.storage, 'saveRecall');
      const request = f.controller.runRecallPreview();
      await started; f.context.chatId = 'other'; release();
      await expect(request).resolves.toBeNull();
      expect(save).not.toHaveBeenCalled();
      if (phase === 'planner') expect(f.embed).not.toHaveBeenCalled();
      if (phase !== 'rerank') expect(f.rank).not.toHaveBeenCalled();
    } finally { release(); await f.finish(); }
  });
  it('passes paired unhidden user messages only when separate user extraction is disabled', async () => {
    const f = await runtimeFixture();
    try {
      f.context.chat!.push({ mes: '铜钥匙已经交到手里', name: '林' });
      await f.controller.extractFloor(4);
      expect(f.extract.mock.calls.at(-1)![0].pairedUserMessage).toEqual({ floorId: 3, speaker: '玩家', cleanedProse: '继续' });
      f.context.chat![3].is_system = true;
      await f.controller.reextractFloor(4);
      expect(f.extract.mock.calls.at(-1)![0].pairedUserMessage).toBeUndefined();
      f.context.chat![3].is_system = false;
      await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, extractUserFloors: true } }));
      await f.controller.reextractFloor(4);
      expect(f.extract.mock.calls.at(-1)![0].pairedUserMessage).toBeUndefined();
    } finally { await f.finish(); }
  });
  it('merges legacy settings, validates rerank bounds and cleans preset references at their respective owners', async () => {
    const f = await runtimeFixture('far', true);
    try {
      expect(f.controller.getState().settings).toMatchObject({ rerankPresets: [], retrieval: { queryRewriteEnabled: false, queryRewritePresetId: null } });
      await expect(f.controller.saveRerankPreset({ ...createDefaultRerankPreset(), topN: 0 })).rejects.toThrow('topN');
      for (const scoreThreshold of [-1, 1.1, NaN]) await expect(f.controller.saveRerankPreset({ ...createDefaultRerankPreset(), scoreThreshold })).rejects.toThrow('scoreThreshold');
      const llmId = f.controller.getState().settings.llmPresets[0].id;
      const preset = { ...createDefaultRerankPreset(llmId), apiKey: 'opaque-saved-rerank-credential' };
      await f.controller.saveRerankPreset(preset);
      await f.controller.updateSettings(s => ({ ...s, activeRerankPresetId: preset.id, retrieval: { ...s.retrieval, queryRewritePresetId: llmId } }));
      await f.controller.deleteLlmPreset(llmId);
      expect(f.controller.getState().settings).toMatchObject({ activeRerankPresetId: preset.id, retrieval: { queryRewritePresetId: null } });
      const probe = vi.spyOn(f.rerank, 'testPreset').mockResolvedValue({ ok: true, latencyMs: 1, detail: 'OK' });
      const models = vi.spyOn(f.rerank, 'fetchModels').mockResolvedValue(['reranker']);
      expect(await f.controller.testRerankPreset(preset)).toMatchObject({ ok: true }); expect(probe).toHaveBeenCalledWith(preset);
      expect(await f.controller.fetchModelsForRerankPreset(preset)).toEqual(['reranker']); expect(models).toHaveBeenCalledWith(preset);
      await f.controller.deleteRerankPreset(preset.id);
      expect(f.controller.getState().settings).toMatchObject({ rerankPresets: [], activeRerankPresetId: null });
      const dispose = vi.spyOn(f.rerank, 'dispose'); f.controller.dispose(); expect(dispose).toHaveBeenCalledOnce();
    } finally { await f.finish(); }
  });
});


describe('high-priority retrieval regressions', () => {
  it.each(['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS'] as const)('keeps a bridge %s edge ahead of lower-ranked noise under a tight budget', kind => {
    const bridge = event('bridge', 7, '铜钥匙交接');
    const cause = event('cause', 1, '先前的必要原因');
    const noise = event('noise', 3, '无关闲聊');
    const causal = { ...edge('causal', kind, cause.id, bridge.id), sourceFloor: 7, validFromFloor: 7 };
    const budget = { ...settings.budget, totalTokens: 10000, bridgeRatio: 0.5, graphRatio: 0.5, quoteRatio: 0 };
    const input = { sentFloorIds: [], truncatedFloorIds: [1, 3, 7], entities: [], bridgeEvents: [bridge], recalledEvents: [cause], edges: [causal], verbatimQuotes: [], budget };
    const chain = encodeWire(input);
    const result = encodeWire({ ...input, recalledEvents: [noise, cause], budget: { ...budget, totalTokens: chain.tokenUsage.totalUsed } });
    expect(result.includedBridgeEventIds).toEqual(['bridge']);
    expect(result.includedRecalledEventIds).toEqual(['cause']);
    expect(result.includedEdgeIds).toEqual(['causal']);
    expect(result.wireText).toContain(`cause-${kind}->bridge`);
    expect(result.tokenUsage.totalUsed).toBeLessThanOrEqual(chain.tokenUsage.totalUsed);
  });

  it.each(['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS'] as const)('packs the leading event and its %s chain before lower-ranked noise', kind => {
    const graph = projectGraph('chat', [], []);
    const core = event('core', 2, '铜钥匙核心事实');
    const cause = event('cause', 1, '早先的必要原因');
    const noise = event('noise', 3, '铜钥匙旁的无关闲聊');
    const causal = edge('causal', kind, cause.id, core.id);
    for (const e of [core, noise, cause]) graph.events.set(e.id, e);
    graph.edges.set(causal.id, causal);
    const budget = { ...settings.budget, totalTokens: 10000, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0, bridgeMaxFloors: 0 };
    const chain = encodeWire({ sentFloorIds: plan.sentFloorIds, truncatedFloorIds: [1, 2, 3], entities: [], bridgeEvents: [], recalledEvents: [core, cause], edges: [causal], verbatimQuotes: [], budget });
    const request = { queryText: '铜钥匙', recentTexts: [], truncationPlan: { ...plan, bridgeFloorIds: [] }, rerankScores: new Map([['core', 1], ['noise', 0.8], ['cause', 0]]), budget: { ...budget, totalTokens: chain.tokenUsage.totalUsed } };
    const snapshot = recall(graph, request, logger);
    expect(snapshot.activatedEventIds).toEqual(['core', 'cause']);
    expect(snapshot.activatedEdgeIds).toEqual(['causal']);
    expect(snapshot.tokenUsage.totalUsed).toBeLessThanOrEqual(request.budget.totalTokens);
    const single = encodeWire({ sentFloorIds: plan.sentFloorIds, truncatedFloorIds: [2], entities: [], bridgeEvents: [], recalledEvents: [core], edges: [], verbatimQuotes: [], budget });
    const tiny = recall(graph, { ...request, budget: { ...budget, totalTokens: single.tokenUsage.totalUsed } }, logger);
    expect(tiny.activatedEventIds).toEqual(['core']);
    expect(tiny.activatedEdgeIds).toEqual([]);
  });

  it.each(['preview', 'generation'] as const)('invalidates a pending %s before a manual deletion is saved, without storing or injecting the old graph', async mode => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      let signal: AbortSignal | undefined;
      f.rank.mockImplementationOnce(async (_preset, _query, documents, pendingSignal) => {
        signal = pendingSignal; entered(); await gate;
        return documents.map((_, index) => ({ index, relevanceScore: 1 }));
      });
      const save = vi.spyOn(f.storage, 'saveRecall');
      const prompt = vi.spyOn(f.host, 'setMemoryPrompt');
      const saveOverrides = f.storage.saveOverrides.bind(f.storage);
      vi.spyOn(f.storage, 'saveOverrides').mockImplementation(async (chatId, overrides) => {
        expect(signal?.aborted).toBe(true);
        expect(prompt).toHaveBeenLastCalledWith('', f.controller.getState().settings);
        await saveOverrides(chatId, overrides);
      });
      const request = mode === 'preview' ? f.controller.runRecallPreview() : f.controller.generateInterceptor(structuredClone(f.context.chat!));
      await started;
      const eventId = [...f.controller.getState().projectedGraph!.events.values()].find(e => e.floorId === 0)!.id;
      await f.controller.applyManualOverride({ type: 'delete_event', eventId });
      release();
      expect(await request).toBe(mode === 'preview' ? null : undefined);
      expect(save).not.toHaveBeenCalled();
      expect(prompt.mock.calls.every(([text]) => text === '')).toBe(true);
      expect(f.controller.getState().projectedGraph!.events.has(eventId)).toBe(false);
      expect(f.controller.getState().lastRecall).toBeNull();
    } finally { release(); await f.finish(); }
  });

  it('rolls back an in-flight recall write when a manual deletion aborts the recall', async () => {
    const f = await runtimeFixture();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let stagedFile: string | undefined;
    let aborted!: () => void;
    const rolledBack = new Promise<void>(resolve => { aborted = resolve; });
    const origWrite = f.transport.writeBytes.bind(f.transport);
    try {
      const writeSpy = vi.spyOn(f.transport, 'writeBytes').mockImplementation(async (fileName, bytes, signal) => {
        if (!stagedFile && fileName.includes('_meta_')) {
          stagedFile = fileName;
          entered();
          await new Promise<void>((_, reject) => {
            if (signal?.aborted) { aborted(); reject(new DOMException('已取消', 'AbortError')); return; }
            signal?.addEventListener('abort', () => {
              aborted();
              reject(new DOMException('已取消', 'AbortError'));
            }, { once: true });
          });
        }
        return origWrite(fileName, bytes, signal);
      });
      const request = f.controller.runRecallPreview();
      await started;
      expect(stagedFile).toBeDefined();
      const eventId = [...f.controller.getState().projectedGraph!.events.values()].find(e => e.floorId === 0)!.id;
      await f.controller.applyManualOverride({ type: 'delete_event', eventId });
      await expect(request).resolves.toBeNull();
      await rolledBack;
      writeSpy.mockRestore();
      expect(await f.storage.getLatestRecall(f.host.chatId!)).toBeNull();
      expect(f.transport.files.has(`user/files/${stagedFile}`)).toBe(false);
      expect(f.controller.getState().projectedGraph!.events.has(eventId)).toBe(false);
      expect(f.controller.getState().lastRecall).toBeNull();
    } finally { await f.finish(); }
  });

  it('selects far positive-PPR and protected candidates without encoding or depending on the Wire budget', () => {
    const graph = protectedGraph();
    for (let i = 0; i < 40; i++) graph.events.set(`extra-${i}`, event(`extra-${i}`, 6, `铜钥匙 ${i}`, ['lin']));
    graph.spans.get('noise-span')!.entityIds = ['lin'];
    graph.spans.set('bridge-span', { ...graph.spans.get('noise-span')!, id: 'bridge-span', floorId: 7 });
    graph.spans.set('active-span', { ...graph.spans.get('noise-span')!, id: 'active-span', floorId: 8 });
    graph.spans.set('unrelated-span', { ...graph.spans.get('noise-span')!, id: 'unrelated-span', text: 'zzzz', entityIds: [] });
    const request = { queryText: 'unmatched-token', recentTexts: [], activeEntityAnchors: [{ entityId: 'lin', weight: 1 }], plannerLoopIds: ['planner-loop'], truncationPlan: plan, budget: { ...settings.budget, totalTokens: 0 } };
    const log = vi.spyOn(logger, 'log');
    const candidates = selectRerankCandidates(graph, request);
    expect(candidates.filter(candidate => graph.events.has(candidate.id))).toHaveLength(32);
    expect(candidates.map(candidate => candidate.id)).toEqual(expect.arrayContaining(['gap-event', 'loop', 'planner-loop', 'noise-span']));
    for (const id of ['bridge', 'active']) expect(candidates.some(candidate => candidate.id === id)).toBe(false);
    for (const id of ['bridge-span', 'active-span', 'unrelated-span']) expect(candidates.some(candidate => candidate.id === id)).toBe(false);
    expect(selectRerankCandidates(graph, { ...request, budget: { ...settings.budget, totalTokens: 10000 } })).toEqual(candidates);
    expect(log).not.toHaveBeenCalled();
  });

  it('sends budget-excluded far events and spans to Rerank and promotes the accepted replacement', async () => {
    const f = await runtimeFixture();
    try {
      const deltas = await f.storage.getDeltas(f.host.chatId!);
      const delta = deltas.find(d => d.floorId === 0)!;
      const events = [event('first', 0, '铜钥匙首选'), event('replacement', 0, '铜钥匙替补'), event('third', 0, '铜钥匙第三')].map(e => ({ ...e, embedding: [1, 0] }));
      const spans = ['one', 'two'].map(id => ({ id: `span-${id}`, floorId: 0, swipeId: 0, role: 'assistant' as const, speaker: '林', text: `铜钥匙原句 ${id}`, entityIds: [], eventIds: [], embedding: [1, 0] }));
      await f.storage.saveDelta({ ...delta, upsertEntities: [], upsertEvents: events, upsertEdges: [], evidenceSpans: spans, nextTurnHooks: { activeEntityIds: [], cues: [] } });
      const oneEvent = encodeWire({ sentFloorIds: f.controller.getState().truncationPlan!.sentFloorIds, truncatedFloorIds: [0], entities: [], bridgeEvents: [], recalledEvents: [events[1]], edges: [], verbatimQuotes: [], budget: { ...settings.budget, totalTokens: 10000 } });
      await f.controller.updateSettings(s => ({ ...s, budget: { ...s.budget, totalTokens: oneEvent.tokenUsage.totalUsed, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } }));
      // The first pass can hold one event, so neither the replacement nor these spans is encoded.
      const before = await f.controller.runRecallPreview();
      expect(before!.activatedEventIds).not.toContain('replacement');
      expect(before!.activatedSpanIds).toEqual([]);
      f.rank.mockClear();
      f.rank.mockImplementationOnce(async (_preset, _query, documents) => documents.map((text, index) => ({ index, relevanceScore: text.includes('替补') ? 1 : 0 })));
      const result = await f.controller.runRecallPreview();
      const documents = f.rank.mock.calls[0][2];
      expect(documents).toHaveLength(5);
      for (const text of [...events.map(e => e.atom), ...spans.map(span => span.text)]) expect(documents.some(document => document.includes(text))).toBe(true);
      expect(result).toMatchObject({ usedRerank: true, activatedEventIds: ['replacement'] });
      expect(result!.tokenUsage.totalUsed).toBeLessThanOrEqual(oneEvent.tokenUsage.totalUsed);
    } finally { await f.finish(); }
  });

  it('keeps legacy input hashes and round-trips optional paired-user hashes in backups', () => {
    expect(hashInput('正文', undefined)).toBe(hashJson(['正文', null]));
    expect(hashInput('正文', null, '')).not.toBe(hashInput('正文', null));
    const input = { ...extractionInput(), pairedUserMessage: { floorId: 0, speaker: '玩家', cleanedProse: '我要拿钥匙' } };
    const delta = createFloorDelta(input, extractionJson(), undefined, logger);
    const expectedPairedHash = hashPairedUser(input.pairedUserMessage.speaker, input.pairedUserMessage.cleanedProse);
    expect(delta.pairedUserProseHash).toBe(expectedPairedHash);
    expect(delta.inputHash).toBe(hashInput(input.cleanedProse, input.mvuSnapshot, expectedPairedHash));
    const bundle = { version: 1, exportedAt: Date.now(), chatId: 'chat', deltas: [delta], manualOverrides: createEmptyManualOverrides() };
    expect(parseExportBundle(JSON.stringify(bundle)).deltas[0].pairedUserProseHash).toBe(delta.pairedUserProseHash);
    delete bundle.deltas[0].pairedUserProseHash;
    expect(parseExportBundle(JSON.stringify(bundle)).deltas[0]).not.toHaveProperty('pairedUserProseHash');
    expect(() => parseExportBundle(JSON.stringify({ ...bundle, deltas: [{ ...delta, pairedUserProseHash: 123 }] }))).toThrow('pairedUserProseHash');
  });

  it.each(['edit', 'speaker', 'hidden', 'role', 'separate-extraction'] as const)('marks the AI delta stale and misses the extraction cache after an offline paired-user %s change', async change => {
    const f = await runtimeFixture();
    try {
      f.context.chat!.push({ mes: '铜钥匙已经交到手里', name: '林' });
      await f.controller.extractFloor(4);
      const original = (await f.storage.getDeltas(f.host.chatId!)).find(d => d.floorId === 4)!;
      expect(original.pairedUserProseHash).toBe(hashPairedUser('玩家', '继续'));
      const eventId = original.upsertEvents[0].id;
      f.context.chat!.push({ mes: '之后的旁白', name: '林' }, { mes: '继续', name: '玩家', is_user: true });
      const before = await f.controller.runRecallPreview();
      expect(before!.activatedEventIds).toContain(eventId);
      const calls = f.extract.mock.calls.length;
      await f.controller.extractFloor(4);
      expect(f.extract).toHaveBeenCalledTimes(calls);
      if (change === 'edit') f.context.chat![3].mes = '我把铜钥匙交给陈';
      if (change === 'speaker') f.context.chat![3].name = '乙';
      if (change === 'hidden') f.context.chat![3].is_system = true;
      if (change === 'role') f.context.chat![3].is_user = false;
      if (change === 'separate-extraction') await f.controller.updateSettings(s => ({ ...s, trigger: { ...s.trigger, extractUserFloors: true } }));
      const after = await f.controller.runRecallPreview();
      expect(f.controller.getState().chronicle[4].status).toBe('stale_edit');
      expect(f.controller.getState().projectedGraph!.floorDeltaStatus.get(4)).toBe('stale_edit');
      expect(f.controller.getState().projectedGraph!.events.has(eventId)).toBe(false);
      expect(after!.activatedEventIds).not.toContain(eventId);
      expect(after!.wireText).not.toContain(eventId);
      await f.controller.extractFloor(5);
      expect(f.extract.mock.calls.at(-1)![0].graph.events.has(eventId)).toBe(false);
      await f.controller.extractFloor(4);
      expect(f.extract).toHaveBeenCalledTimes(calls + 2);
      const current = (await f.storage.getDeltas(f.host.chatId!)).find(d => d.floorId === 4)!;
      expect(current.inputHash).not.toBe(original.inputHash);
      expect(current.pairedUserProseHash).toBe(change === 'edit' || change === 'speaker' ? hashPairedUser(f.context.chat![3].name ?? '', f.context.chat![3].mes) : '');
      expect(f.controller.getState().chronicle[4].status).toBe('ok');
    } finally { await f.finish(); }
  });

  it('excludes an AI delta extracted without a paired user once that user becomes visible', async () => {
    const f = await runtimeFixture();
    try {
      f.context.chat![3].is_system = true;
      f.context.chat!.push({ mes: '铜钥匙已经交到手里', name: '林' });
      await f.controller.extractFloor(4);
      const delta = (await f.storage.getDeltas(f.host.chatId!)).find(d => d.floorId === 4)!;
      expect(delta.pairedUserProseHash).toBe('');
      const eventId = delta.upsertEvents[0].id;
      f.context.chat!.push({ mes: '之后的旁白', name: '林' }, { mes: '继续', name: '玩家', is_user: true });
      expect((await f.controller.runRecallPreview())!.activatedEventIds).toContain(eventId);
      f.context.chat![3].is_system = false;
      const after = await f.controller.runRecallPreview();
      expect(f.controller.getState().chronicle[4].status).toBe('stale_edit');
      expect(f.controller.getState().projectedGraph!.floorDeltaStatus.get(4)).toBe('stale_edit');
      expect(f.controller.getState().projectedGraph!.events.has(eventId)).toBe(false);
      expect(after!.activatedEventIds).not.toContain(eventId);
      expect(after!.wireText).not.toContain(eventId);
      delete delta.pairedUserProseHash;
      await f.storage.saveDelta(delta);
      const legacy = await f.controller.runRecallPreview();
      expect(f.controller.getState().chronicle[4].status).toBe('ok');
      expect(f.controller.getState().projectedGraph!.events.has(eventId)).toBe(true);
      expect(legacy!.activatedEventIds).toContain(eventId);
    } finally { await f.finish(); }
  });

  it('rejects an extraction result when the paired user is edited while extraction is pending', async () => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      f.context.chat!.push({ mes: '铜钥匙已经交到手里', name: '林' });
      f.extract.mockImplementationOnce(async input => { const delta = createFloorDelta(input, extractionJson(), undefined, logger); entered(); await gate; return delta; });
      const save = vi.spyOn(f.storage, 'saveDelta');
      const request = expect(f.controller.extractFloor(4)).rejects.toThrow('正文在抽取期间改变');
      await started;
      f.context.chat![3].mes = '我改变主意了'; release();
      await request;
      expect(save.mock.calls.some(([delta]) => delta.floorId === 4 && delta.status === 'ok')).toBe(false);
      const delta = (await f.storage.getDeltas(f.host.chatId!)).find(d => d.floorId === 4)!;
      expect(delta).toMatchObject({ status: 'error', upsertEvents: [] });
    } finally { release(); await f.finish(); }
  });

  it('redacts HTTP 200 non-JSON Rerank errors and the resulting fallback toast', async () => {
    const f = await runtimeFixture();
    const secret = 'abcdefghijklmnopqrstuv0123456789';
    const client = new RerankClient(vi.fn(async () => new Response(secret, { status: 200 })), logger);
    try {
      await f.controller.updateSettings(s => ({ ...s, rerankPresets: s.rerankPresets.map(preset => ({ ...preset, apiKey: secret })) }));
      const preset = f.controller.getState().settings.rerankPresets[0];
      let failure: unknown;
      try { await client.rerank(preset, '钥匙', ['铜钥匙']); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toContain('Rerank JSON');
      expect(String(failure)).toContain('[REDACTED]');
      for (const fragment of [secret, secret.slice(0, 10), secret.slice(-10)]) expect(String(failure)).not.toContain(fragment);
      f.rank.mockImplementation((...args) => client.rerank(...args));
      const result = await f.controller.runRecallPreview();
      expect(result).toMatchObject({ usedRerank: false, wireText: expect.stringContaining('铜钥匙') });
      const warnings = f.controller.getState().toasts.filter(toast => toast.level === 'warning');
      expect(warnings.some(toast => toast.message.includes('Rerank 不可用'))).toBe(true);
      for (const fragment of [secret, secret.slice(0, 10), secret.slice(-10)]) expect(JSON.stringify(warnings)).not.toContain(fragment);
    } finally { client.dispose(); await f.finish(); }
  });

  it('redacts registered secrets across Planner, Embedding, Rerank and Storage fallback toasts', async () => {
    const f = await runtimeFixture();
    const secret = 'opaque-fallback-credential';
    try {
      await f.controller.updateSettings(s => ({ ...s, rerankPresets: s.rerankPresets.map(preset => ({ ...preset, apiKey: secret })) }));
      f.complete.mockRejectedValue(new Error(`planner ${secret}`));
      f.embed.mockRejectedValue(new Error(`embedding ${secret}`));
      f.rank.mockRejectedValue(new Error(`rerank ${secret}`));
      vi.spyOn(f.storage, 'saveRecall').mockRejectedValue(new Error(`storage ${secret}`));
      const result = await f.controller.runRecallPreview();
      expect(result?.wireText).toContain('铜钥匙');
      const warnings = f.controller.getState().toasts.filter(toast => toast.level === 'warning').map(toast => toast.message);
      expect(warnings).toHaveLength(4);
      expect(warnings.every(message => message.includes('[REDACTED]') && !message.includes(secret))).toBe(true);
      f.controller.reportError(new Error(`runtime ${secret}`));
      expect(f.controller.getState().toasts.at(-1)!.message).toContain('[REDACTED]');
      expect(JSON.stringify(f.controller.getState().toasts)).not.toContain(secret);
    } finally { await f.finish(); }
  });
});

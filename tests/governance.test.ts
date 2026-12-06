import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { findDuplicateEntitySuggestions } from '../src/core/entityDedupe';
import { buildSeasonHandoverMarkdown, buildSeasonWorldInfoJson } from '../src/core/seasonExport';
import { Extractor, createFloorDelta } from '../src/core/extractor';
import { EmbeddingClient } from '../src/core/llmClient';
import { GraphStorage } from '../src/core/storage';
import { projectGraph } from '../src/core/ledger';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createDefaultEmbeddingPreset, createDefaultLlmPreset, createDefaultSettings } from '../src/types/settings';
import { createEmptyManualOverrides } from '../src/types/graph';
import type { ChapterSummaryNode, EntityNode, EventNode, GraphEdge } from '../src/types/graph';

const entity = (id: string, patch: Partial<EntityNode> = {}): EntityNode => ({ id, name: id, aliases: [], kind: 'character', summary: '角色摘要', firstFloor: 0, lastFloor: 10, ...patch });
const event = (id: string, patch: Partial<EventNode> = {}): EventNode => ({ id, atom: id, floorId: 0, swipeId: 0, modality: 'FACT', actorIds: [], targetIds: [], verbatimQuotes: [], salience: 0.8, ...patch });
const edge = (id: string, patch: Partial<GraphEdge> = {}): GraphEdge => ({ id, fromId: 'hero', toId: 'secret', kind: 'STATE', label: id, sourceFloor: 0, sourceSwipeId: 0, validFromFloor: 0, weight: 1, ...patch });
function graphWith(entities: EntityNode[] = [], events: EventNode[] = [], edges: GraphEdge[] = []) {
  const graph = projectGraph('chat', [], []);
  graph.entities = new Map(entities.map(node => [node.id, node]));
  graph.events = new Map(events.map(node => [node.id, node]));
  graph.edges = new Map(edges.map(node => [node.id, node]));
  return graph;
}
const chapter = (patch: Partial<ChapterSummaryNode> = {}): ChapterSummaryNode => ({ id: 'ch', chatId: 'chat', floorStart: 0, floorEnd: 10, swipeSignature: 'swipes', sourceDeltaHash: 'hash', title: '密钥之约', storyTimeSpan: '冬日至春日', summary: '林与众人订下约定。', keyEntityIds: ['hero'], milestoneEventIds: ['secret'], netStateChanges: ['钥匙转交给林'], status: 'ok', createdAt: 1, ...patch });

describe('duplicate entity governance', () => {
  it('normalizes NFKC, case, punctuation and internal whitespace for alias matches', () => {
    const graph = graphWith([entity('a', { name: '林', aliases: [' Ａl－Ice· 王 '] }), entity('b', { name: '女王', aliases: ['al ice王'] })]);
    expect(findDuplicateEntitySuggestions(graph)).toEqual([{ sourceId: 'b', targetId: 'a', kind: 'character', score: 0.96, reason: '名称或别名重合' }]);
  });

  it('matches canonical names against aliases and ignores empty normalized aliases', () => {
    expect(findDuplicateEntitySuggestions(graphWith([entity('a', { name: '林' }), entity('b', { name: '船长', aliases: ['林'] })]))[0]?.reason).toBe('名称或别名重合');
    expect(findDuplicateEntitySuggestions(graphWith([entity('a', { aliases: [' - '] }), entity('b', { aliases: [''] })]))).toEqual([]);
  });

  it('scores containment only when the shorter name has at least two characters', () => {
    const pair = graphWith([entity('a', { name: '艾琳' }), entity('b', { name: '艾琳公主' })]);
    expect(findDuplicateEntitySuggestions(pair)[0]).toMatchObject({ score: 0.87, reason: '名称包含关系' });
    expect(findDuplicateEntitySuggestions(graphWith([entity('a', { name: '林' }), entity('b', { name: '林公主' })]))).toEqual([]);
  });

  it('uses 2-gram Dice similarity and the configured threshold', () => {
    const graph = graphWith([entity('a', { name: 'abcdef' }), entity('b', { name: 'abcdeg' })]);
    expect(findDuplicateEntitySuggestions(graph)[0]).toMatchObject({ score: 0.8, reason: '名称高度相近' });
    expect(findDuplicateEntitySuggestions(graph, undefined, { threshold: 0.81 })).toEqual([]);
    const weaker = graphWith([entity('a', { name: 'abcd' }), entity('b', { name: 'abce' })]);
    expect(findDuplicateEntitySuggestions(weaker)).toEqual([]);
    expect(findDuplicateEntitySuggestions(weaker, undefined, { threshold: 0.65 })[0]?.score).toBeCloseTo(2 / 3);
  });

  it('uses valid semantic vectors and picks the strongest signal', () => {
    const graph = graphWith([entity('a', { name: '林', aliases: ['船长'] }), entity('b', { name: '船长' })]);
    expect(findDuplicateEntitySuggestions(graph, new Map<string, ArrayLike<number>>([['a', [1, 0]], ['b', new Float32Array([1, 0])]]))[0])
      .toMatchObject({ score: 1, reason: '向量语义高度相似' });
    expect(findDuplicateEntitySuggestions(graphWith([entity('a'), entity('b')]), new Map([['a', [1, 0]], ['b', [0.9, 0.1]]]))[0]?.reason).toBe('向量语义高度相似');
  });

  it.each([[], [0, 0], [1], [NaN, 1], [Infinity, 1], [-1, 0], [0.8, 0.6]].map(vector => ({ vector })))('rejects invalid or insufficiently similar vectors $vector', ({ vector }) => {
    expect(findDuplicateEntitySuggestions(graphWith([entity('a'), entity('b')]), new Map([['a', [1, 0]], ['b', vector]]))).toEqual([]);
  });

  it('never suggests pairs with different entity kinds', () => {
    const graph = graphWith([entity('a', { name: '铜钥匙' }), entity('b', { name: '铜钥匙', kind: 'item' })]);
    expect(findDuplicateEntitySuggestions(graph, new Map([['a', [1, 0]], ['b', [1, 0]]]))).toEqual([]);
  });

  it.each(['event frequency', 'edge frequency', 'firstFloor', 'id'])('keeps the preferred canonical entity by %s', criterion => {
    const a = entity('z', { name: '林', firstFloor: 1 }), b = entity('a', { name: '船长', aliases: ['林'], firstFloor: 2 });
    const graph = graphWith([b, a]);
    let targetId = 'a';
    if (criterion === 'event frequency') graph.events.set('e', event('e', { actorIds: ['a'], targetIds: ['a'] }));
    if (criterion === 'edge frequency') graph.edges.set('e', edge('e', { fromId: 'a' }));
    if (criterion === 'firstFloor') targetId = 'z';
    if (criterion === 'id') b.firstFloor = 1;
    expect(findDuplicateEntitySuggestions(graph)[0]).toMatchObject({ targetId, sourceId: targetId === 'a' ? 'z' : 'a' });
  });

  it('scans 250 same-kind entities with dense 1536-dimensional vectors in under 250ms', () => {
    const graph = graphWith(Array.from({ length: 250 }, (_, i) => entity(`entity${i}`)));
    const embeddings = new Map([...graph.entities.keys()].map(id => [id, new Float32Array(1536).fill(1)]));
    const started = performance.now();
    const result = findDuplicateEntitySuggestions(graph, embeddings);
    const elapsed = performance.now() - started;
    console.info(`Entity dedupe 250×1536: ${elapsed.toFixed(2)}ms`);
    expect(result).toHaveLength(30);
    expect(result.every(item => item.reason === '向量语义高度相似')).toBe(true);
    expect(elapsed).toBeLessThan(250);
  });

  it('ignores explicitly invalidated vectors supplied by a caller', () => {
    const graph = graphWith([entity('a'), entity('b')]);
    graph.invalidatedEmbeddingIds!.add('a');
    expect(findDuplicateEntitySuggestions(graph, new Map([['a', [1, 0]], ['b', [1, 0]]]))).toEqual([]);
  });

  it('sorts by descending score, respects limits and leaves the graph unchanged', () => {
    const graph = graphWith(Array.from({ length: 10 }, (_, i) => entity(`entity${i}`, { aliases: ['same'] })));
    const original = structuredClone(graph);
    const result = findDuplicateEntitySuggestions(graph);
    expect(result).toHaveLength(30);
    expect(result.map(item => item.score)).toEqual(result.map(item => item.score).sort((a, b) => b - a));
    expect(findDuplicateEntitySuggestions(graph, undefined, { maxSuggestions: 2 })).toHaveLength(2);
    expect(findDuplicateEntitySuggestions(graph, undefined, { maxSuggestions: 0 })).toEqual([]);
    expect(graph).toEqual(original);
  });
});

describe('entity patch vector invalidation', () => {
  it.each([{ name: '赤焰' }, { aliases: ['赤焰'] }, { summary: '全新摘要' }])('invalidates inline vectors after patch %j', patch => {
    const delta = createFloorDelta({ chatId: 'chat', floorId: 0, swipeId: 0, cleanedProse: '正文', previousProse: [], mvuSnapshot: null, graph: graphWith(), role: 'assistant', speaker: '' }, '{"entities":[],"events":[],"edges":[]}');
    delta.upsertEntities = [entity('a', { embedding: [1, 0] }), entity('b', { embedding: [1, 0] })];
    const overrides = createEmptyManualOverrides(); overrides.entityPatches.a = patch;
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [delta], overrides);
    expect(graph.entities.get('a')?.embedding).toBeUndefined();
    expect(graph.invalidatedEmbeddingIds?.has('a')).toBe(true);
    expect(graph.entities.get('b')?.embedding).toEqual([1, 0]);
    expect(delta.upsertEntities[0].embedding).toEqual([1, 0]);
  });

  it('preserves an explicitly replaced vector and invalidates an explicitly cleared one', () => {
    const delta = createFloorDelta({ chatId: 'chat', floorId: 0, swipeId: 0, cleanedProse: '正文', previousProse: [], mvuSnapshot: null, graph: graphWith(), role: 'assistant', speaker: '' }, '{"entities":[],"events":[],"edges":[]}');
    delta.upsertEntities = [entity('a', { embedding: [1, 0] }), entity('b', { embedding: [1, 0] })];
    const overrides = createEmptyManualOverrides();
    overrides.entityPatches.a = { name: '赤焰', embedding: [0, 1] }; overrides.entityPatches.b = { embedding: undefined };
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [delta], overrides);
    expect(graph.entities.get('a')?.embedding).toEqual([0, 1]);
    expect(graph.invalidatedEmbeddingIds?.has('a')).toBe(false);
    expect(graph.entities.get('b')?.embedding).toBeUndefined();
    expect(graph.invalidatedEmbeddingIds?.has('b')).toBe(true);
  });
});

function seasonFixture() {
  const graph = graphWith([entity('hero', { name: '林', aliases: ['船长', '林', '', '船长'] }), entity('key', { name: '铜钥匙', kind: 'item' })], [
    event('secret', { atom: '密钥藏在钟塔', actorIds: ['hero'], floorId: 8, openLoop: { id: 'loop', description: '归还密钥', triggerCondition: '重返钟塔', status: 'open' } }),
    event('done', { atom: '旧约已履行', salience: 0.2, openLoop: { id: 'done-loop', description: '已回收伏笔内容', triggerCondition: '已完成条件', status: 'resolved' } }),
    event('broken', { salience: 0.2, openLoop: { id: 'broken-loop', description: '已中断伏笔内容', triggerCondition: '', status: 'broken' } }),
  ], [
    edge('current', { toId: 'key', label: '持有铜钥匙', detail: '贴身保管' }),
    edge('old', { label: '失效状态内容', invalidAtFloor: 7 }),
    edge('unknown', { kind: 'UNAWARE_OF', label: '不知道藏匿地点' }),
    edge('wrong', { kind: 'MISBELIEVES', label: '误以为钥匙遗失' }),
    edge('hidden', { kind: 'CONCEALS', label: '隐瞒密钥位置' }),
    edge('old-gap', { kind: 'CONCEALS', label: '失效认知差内容', invalidAtFloor: 7 }),
  ]);
  return { graph, chapters: [chapter()] };
}

describe('season handover exports', () => {
  it('exports chapters, active states, readable epistemic gaps and all open loops', () => {
    const { graph, chapters } = seasonFixture(), original = structuredClone(graph);
    const output = buildSeasonHandoverMarkdown(graph, chapters, { characterName: '林的旅途' });
    for (const text of ['林的旅途', '## 剧情章节总览', '密钥之约', '楼层 0–10', '冬日至春日', '林与众人订下约定', '钥匙转交给林',
      '## 核心角色与实体当前状态', '角色', '船长', '角色摘要', '持有铜钥匙', '贴身保管', '## 当前认知差与秘密', '林 → 密钥藏在钟塔', '不知道藏匿地点', '误以为钥匙遗失', '隐瞒密钥位置',
      '## 未回收伏笔', '归还密钥', '触发条件：重返钟塔', '来源楼层：8']) expect(output).toContain(text);
    for (const text of ['失效状态内容', '失效认知差内容', '已回收伏笔内容', '已中断伏笔内容']) expect(output).not.toContain(text);
    expect(graph).toEqual(original);
  });

  it('orders only valid chapters by floorStart', () => {
    const output = buildSeasonHandoverMarkdown(graphWith(), [chapter({ title: '后章', floorStart: 20 }), chapter({ title: '失效章节', status: 'stale' }), chapter({ title: '前章', floorStart: 0 })]);
    expect(output.indexOf('前章')).toBeLessThan(output.indexOf('后章'));
    expect(output).not.toContain('失效章节');
  });

  it('falls back to at most 20 salient events ordered by floor when no valid chapter exists', () => {
    const events = Array.from({ length: 25 }, (_, i) => event(`重要事件[${i}]`, { floorId: i, salience: 0.7 + i / 1000 }));
    events.push(event('不重要事件', { salience: 0.69 }));
    const output = buildSeasonHandoverMarkdown(graphWith([], events), [chapter({ status: 'stale', title: '无效章' })]);
    expect(output.match(/- 楼层 /g)).toHaveLength(20);
    expect(output.indexOf('重要事件[5]')).toBeLessThan(output.indexOf('重要事件[24]'));
    expect(output).not.toContain('重要事件[0]'); expect(output).not.toContain('不重要事件'); expect(output).not.toContain('无效章');
  });

  it('clearly marks empty sections', () => {
    const output = buildSeasonHandoverMarkdown(graphWith(), []);
    expect(output).toContain('暂无有效章节或重要事件');
    expect(output.match(/\n\n无。/g)).toHaveLength(3);
  });

  it('builds SillyTavern entries with a constant overview and selective entity keywords', () => {
    const { graph, chapters } = seasonFixture();
    const result = JSON.parse(buildSeasonWorldInfoJson(graph, chapters, { characterName: '林的旅途' }));
    expect(Object.keys(result)).toEqual(['entries']);
    expect(result.entries['0']).toMatchObject({ uid: 0, constant: true, selective: false, disable: false, order: 100, position: 0, comment: 'MemoGraph 前季总览与未决伏笔' });
    for (const text of ['林的旅途', '剧情章节总览', '密钥之约', '当前认知差与秘密', '归还密钥']) expect(result.entries['0'].content).toContain(text);
    const hero = Object.values(result.entries).find((entry: any) => entry.comment === '林') as any;
    expect(hero).toMatchObject({ uid: 1, constant: false, selective: true, disable: false, order: 101, key: ['林', '船长'] });
    for (const text of ['角色摘要', '持有铜钥匙', '归还密钥', '误以为钥匙遗失']) expect(hero.content).toContain(text);
    for (const text of ['失效状态内容', '失效认知差内容', '已回收伏笔内容', '已中断伏笔内容']) expect(JSON.stringify(result)).not.toContain(text);
  });

  it('includes entity-related gaps and loops through event participants without unrelated secrets', () => {
    const graph = graphWith([entity('hero')], [event('secret', { actorIds: ['hero'], openLoop: { id: 'l', description: '相关伏笔', triggerCondition: '约定', status: 'open' } }), event('other')], [
      edge('gap', { fromId: 'secret', toId: 'other', kind: 'MISBELIEVES', label: '相关认知差' }),
      edge('other-gap', { fromId: 'other', toId: 'other', kind: 'CONCEALS', label: '无关秘密' }),
    ]);
    const result = JSON.parse(buildSeasonWorldInfoJson(graph, []));
    expect(result.entries['1'].content).toContain('相关伏笔'); expect(result.entries['1'].content).toContain('相关认知差');
    expect(result.entries['1'].content).not.toContain('无关秘密');
  });

  it('limits core entities to the 40 most referenced in both formats', () => {
    const graph = graphWith(Array.from({ length: 45 }, (_, i) => entity(`entity${i.toString().padStart(2, '0')}`)), [event('e', { actorIds: ['entity44'] })]);
    const result = JSON.parse(buildSeasonWorldInfoJson(graph, []));
    expect(Object.keys(result.entries)).toHaveLength(41);
    expect(result.entries['1'].comment).toBe('entity44');
    const output = buildSeasonHandoverMarkdown(graph, []);
    expect(output.match(/### entity/g)).toHaveLength(40);
    expect(output.indexOf('### entity44')).toBeLessThan(output.indexOf('### entity00'));
    expect(output).not.toContain('### entity43');
  });
});

const fixtures: Array<{ controller: MemoGraphRuntimeController; storage: GraphStorage }> = [];
function setup(count = 5) {
  const settings = createDefaultSettings();
  settings.developer.mirrorToConsole = false; settings.truncation.mode = 'interceptor';
  settings.llmPresets = [createDefaultLlmPreset()]; settings.activeExtractPresetId = settings.llmPresets[0].id;
  const context: StContext = { currentUser: { handle: 'alice' }, chatId: 'room', chat: Array.from({ length: count }, (_, i) => ({ mes: `楼层正文 ${i}` })), extensionSettings: { memograph: settings }, chatMetadata: {}, setExtensionPrompt: vi.fn() };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const host = new HostBridge(), storage = new GraphStorage('governance', new IDBFactory()), extractor = new Extractor();
  vi.spyOn(extractor, 'extract').mockImplementation(async input => createFloorDelta(input, JSON.stringify({
    entities: [{ id: 'hero', name: '林', kind: 'character', aliases: ['船长'], summary: '前季角色摘要' }, { id: 'captain', name: '船长', kind: 'character', aliases: [], summary: '另一个描述' }],
    events: [{ id: 'event', atom: `事件楼层 ${input.floorId}`, actorIds: ['hero'], targetIds: [], modality: 'FACT', verbatimQuotes: [], salience: 0.8 }], edges: [],
  })));
  const embeddings = new EmbeddingClient();
  const controller = new MemoGraphRuntimeController(host, storage, { extractor, embeddings });
  fixtures.push({ controller, storage });
  return { controller, storage, host, extractor, embeddings, context, settings };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(success => { resolve = success; });
  return { promise, resolve };
}
afterEach(async () => {
  for (const { controller, storage } of fixtures.splice(0)) { controller.dispose(); await storage.close(); }
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('governance controller contracts', () => {
  it('extracts only the inclusive range and skips already completed floors on retries', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(1);
    vi.mocked(f.extractor.extract).mockClear();
    await expect(f.controller.extractPendingFloors({ floorStart: 1, floorEnd: 3 })).resolves.toEqual({ processed: 2, failed: 0, skipped: 1, cancelled: false });
    expect(vi.mocked(f.extractor.extract).mock.calls.map(([input]) => input.floorId)).toEqual([2, 3]);
    vi.mocked(f.extractor.extract).mockClear();
    await expect(f.controller.extractPendingFloors({ floorStart: 1, floorEnd: 3 })).resolves.toEqual({ processed: 0, failed: 0, skipped: 3, cancelled: false });
    expect(f.extractor.extract).not.toHaveBeenCalled();
    expect(f.controller.getState().chronicle.filter(item => item.status === 'unextracted').map(item => item.floorId)).toEqual([0, 4]);
  });

  it('resumes a previously ok downstream floor if backfilling an earlier floor invalidated its context', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(2);
    await expect(f.controller.extractPendingFloors({ floorStart: 1, floorEnd: 3 })).resolves.toMatchObject({ processed: 2, skipped: 1 });
    expect(f.controller.getState().chronicle[2].status).toBe('stale_edit');
    vi.mocked(f.extractor.extract).mockClear();
    await expect(f.controller.extractPendingFloors({ floorStart: 1, floorEnd: 3 })).resolves.toEqual({ processed: 1, failed: 0, skipped: 2, cancelled: false });
    expect(vi.mocked(f.extractor.extract).mock.calls.map(([input]) => input.floorId)).toEqual([2]);
  });

  it('preserves no-argument extraction and accepts either optional range boundary', async () => {
    const f = setup(); await f.controller.ready;
    await expect(f.controller.extractPendingFloors({ floorEnd: 1 })).resolves.toMatchObject({ processed: 2 });
    await expect(f.controller.extractPendingFloors({ floorStart: 3 })).resolves.toMatchObject({ processed: 2 });
    await expect(f.controller.extractPendingFloors()).resolves.toEqual({ processed: 1, failed: 0, skipped: 4, cancelled: false });
  });

  it.each([{ floorStart: -1 }, { floorStart: 1.2 }, { floorEnd: -1 }, { floorEnd: NaN }, { floorEnd: Infinity }, { floorStart: 3, floorEnd: 2 }])('rejects invalid range %j before scheduling extraction', async options => {
    const f = setup(); await f.controller.ready;
    await expect(f.controller.extractPendingFloors(options)).rejects.toThrow('合法整数');
    expect(f.extractor.extract).not.toHaveBeenCalled();
  });

  it('includes legacy extractable system floors in no-argument extraction', async () => {
    const f = setup(3); await f.controller.ready;
    f.context.chat![1].is_system = true; f.context.chat![2].is_user = true;
    await expect(f.controller.extractPendingFloors()).resolves.toEqual({ processed: 2, failed: 0, skipped: 0, cancelled: false });
    expect(vi.mocked(f.extractor.extract).mock.calls.map(([input]) => input.floorId)).toEqual([0, 1]);
    expect(f.controller.getState().chronicle[1]).toMatchObject({ isHidden: true, status: 'ok' });
  });

  it.each(['cancel', 'chat', 'account', 'dispose'] as const)('cancels a batch waiting for initialization on %s', async action => {
    const release = deferred<void>();
    vi.spyOn(HostBridge.prototype, 'ensureAccountResolved').mockImplementationOnce(() => release.promise);
    const f = setup();
    const pending = f.controller.extractPendingFloors();
    if (action === 'cancel') f.controller.cancelActiveJobs();
    if (action === 'chat') { f.context.chatId = 'another'; f.context.chat = [{ mes: '新聊天正文' }]; }
    if (action === 'account') f.context.currentUser = { handle: 'bob' };
    if (action === 'dispose') f.controller.dispose();
    release.resolve();
    await expect(pending).resolves.toEqual({ processed: 0, failed: 0, skipped: 0, cancelled: true });
    expect(f.extractor.extract).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'chat', 'account', 'replacement'] as const)('cancels a batch waiting for refresh on %s without extracting the new chat', async action => {
    const f = setup(); await f.controller.ready;
    const started = deferred<void>(), release = deferred<void>(), read = f.storage.getDeltas.bind(f.storage);
    vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async (...args) => { started.resolve(); await release.promise; return read(...args); });
    const pending = f.controller.extractPendingFloors();
    await started.promise;
    if (action === 'cancel') f.controller.cancelActiveJobs();
    if (action === 'chat') { f.context.chatId = 'another'; f.context.chat = [{ mes: '新聊天正文' }]; }
    if (action === 'account') f.context.currentUser = { handle: 'bob' };
    if (action === 'replacement') f.context.chat = [{ mes: '同名新聊天正文' }];
    release.resolve();
    await expect(pending).resolves.toEqual({ processed: 0, failed: 0, skipped: 0, cancelled: true });
    expect(f.extractor.extract).not.toHaveBeenCalled();
  });

  it('counts an MVU update during extraction as failed rather than processed', async () => {
    const f = setup(1); await f.controller.ready;
    f.context.chat![0].variables = { x: 1 };
    const started = deferred<void>(), release = deferred<void>(), extract = vi.mocked(f.extractor.extract).getMockImplementation()!;
    vi.mocked(f.extractor.extract).mockImplementationOnce(async (...args) => { started.resolve(); await release.promise; return extract(...args); });
    const pending = f.controller.extractPendingFloors();
    await started.promise; f.context.chat![0].variables = { x: 2 }; release.resolve();
    await expect(pending).resolves.toEqual({ processed: 0, failed: 1, skipped: 0, cancelled: false });
    expect(f.controller.getState().chronicle[0].status).toBe('stale_mvu');
    expect((await f.storage.getDeltas(f.host.chatId!))[0].status).toBe('stale_mvu');
  });

  it('counts skipped floors only when they are extractable under current settings', async () => {
    const f = setup(); await f.controller.ready;
    f.context.chat![1].is_user = true; f.context.chat![2].is_system = true;
    await f.controller.extractFloor(0); await f.controller.extractFloor(1); await f.controller.extractFloor(2);
    await f.controller.updateSettings(settings => ({ ...settings, truncation: { ...settings.truncation, includeFloor0InGraph: false } }));
    await expect(f.controller.extractPendingFloors({ floorStart: 0, floorEnd: 2 })).resolves.toEqual({ processed: 0, failed: 0, skipped: 1, cancelled: false });
  });

  it('reports cancellation and resumes only unfinished floors of the same interval', async () => {
    const f = setup(); await f.controller.ready;
    const started = deferred<void>(), release = deferred<void>();
    const extract = vi.mocked(f.extractor.extract).getMockImplementation()!;
    vi.mocked(f.extractor.extract).mockImplementation(async (...args) => {
      if (args[0].floorId === 2) { started.resolve(); await release.promise; }
      return extract(...args);
    });
    const pending = f.controller.extractPendingFloors({ floorStart: 1, floorEnd: 3 });
    await started.promise; f.controller.cancelActiveJobs(); release.resolve();
    await expect(pending).resolves.toEqual({ processed: 1, failed: 0, skipped: 0, cancelled: true });
    expect(f.controller.getState().chronicle[1].status).toBe('ok');
    expect(f.controller.getState().chronicle[2].status).toBe('unextracted');
    vi.mocked(f.extractor.extract).mockClear();
    await expect(f.controller.extractPendingFloors({ floorStart: 1, floorEnd: 3 })).resolves.toEqual({ processed: 2, failed: 0, skipped: 1, cancelled: false });
    expect(vi.mocked(f.extractor.extract).mock.calls.map(([input]) => input.floorId)).toEqual([2, 3]);
  });

  it('counts genuine extraction errors while continuing other floors', async () => {
    const f = setup(); await f.controller.ready;
    vi.mocked(f.extractor.extract).mockRejectedValueOnce(new Error('extraction failed'));
    await expect(f.controller.extractPendingFloors({ floorStart: 1, floorEnd: 2 })).resolves.toEqual({ processed: 1, failed: 1, skipped: 0, cancelled: false });
    expect(f.controller.getState().chronicle[1]).toMatchObject({ status: 'error', errorMessage: expect.stringContaining('extraction failed') });
  });

  it('removes duplicate suggestions after merge_entities without losing the retained entity', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const [suggestion] = await f.controller.getDuplicateEntitySuggestions();
    expect(suggestion).toMatchObject({ reason: '名称或别名重合' });
    await f.controller.applyManualOverride({ type: 'merge_entities', sourceEntityId: suggestion.sourceId, targetEntityId: suggestion.targetId });
    expect(await f.controller.getDuplicateEntitySuggestions()).toEqual([]);
    expect(f.controller.getState().projectedGraph!.entities.has(suggestion.targetId)).toBe(true);
    expect(f.controller.getState().projectedGraph!.entities.has(suggestion.sourceId)).toBe(false);
  });

  it('uses current stored entity vectors and quietly falls back when vector reads fail', async () => {
    const f = setup(); await f.controller.ready;
    const extract = vi.mocked(f.extractor.extract).getMockImplementation()!;
    vi.mocked(f.extractor.extract).mockImplementation(async (...args) => {
      const delta = await extract(...args);
      delta.upsertEntities.forEach((entity, i) => { entity.name = i === 0 ? '北风' : '白影'; entity.aliases = []; entity.embedding = [1, 0]; });
      return delta;
    });
    await f.controller.extractFloor(0);
    expect([...f.controller.getState().projectedGraph!.entities.values()].every(entity => !entity.embedding)).toBe(true);
    expect((await f.controller.getDuplicateEntitySuggestions())[0]).toMatchObject({ score: 1, reason: '向量语义高度相似' });
    const state = f.controller.getState();
    vi.spyOn(f.storage, 'getEmbeddingsForChat').mockRejectedValueOnce(new Error('unavailable'));
    expect(await f.controller.getDuplicateEntitySuggestions()).toEqual([]);
    expect(f.controller.getState().toasts).toEqual(state.toasts);
  });

  it.each([{ name: '赤焰' }, { aliases: ['赤焰'] }, { summary: '与旧记忆无关的全新摘要' }])('invalidates stored entity vectors after text patch %j for dedupe and recall', async patch => {
    const f = setup(3); await f.controller.ready;
    const extract = vi.mocked(f.extractor.extract).getMockImplementation()!;
    vi.mocked(f.extractor.extract).mockImplementation(async (...args) => {
      const delta = await extract(...args);
      delta.upsertEntities.forEach((node, i) => { node.name = i === 0 ? '北风' : '白影'; node.aliases = []; node.embedding = [1, 0]; });
      delta.upsertEvents[0].targetIds = delta.upsertEntities.map(node => node.id);
      return delta;
    });
    await f.controller.extractFloor(0);
    const preset = createDefaultEmbeddingPreset();
    await f.controller.updateSettings(settings => ({ ...settings, embeddingPresets: [preset], activeEmbeddingPresetId: preset.id,
      retrieval: { ...settings.retrieval, queryRewriteEnabled: false }, truncation: { ...settings.truncation, keepRecentFloors: 1, alwaysKeepFloor0: false } }));
    vi.spyOn(f.embeddings, 'embed').mockResolvedValue([[1, 0]]);
    expect((await f.controller.getDuplicateEntitySuggestions())[0]?.score).toBe(1);
    const [id, otherId] = [...f.controller.getState().projectedGraph!.entities.keys()];
    expect((await f.controller.runRecallPreview('北风 白影'))!.seedScores.find(score => score.nodeId === id)?.vectorScore).toBe(1);
    await f.controller.applyManualOverride({ type: 'patch_entity', entityId: id, patch });
    expect(f.controller.getState().projectedGraph!.invalidatedEmbeddingIds?.has(id)).toBe(true);
    expect(f.controller.getState().projectedGraph!.entities.get(id)?.embedding).toBeUndefined();
    expect(await f.controller.getDuplicateEntitySuggestions()).toEqual([]);
    const snapshot = await f.controller.runRecallPreview('赤焰 白影');
    expect(snapshot!.seedScores.find(score => score.nodeId === id)?.vectorScore).toBe(0);
    expect(snapshot!.seedScores.find(score => score.nodeId === otherId)?.vectorScore).toBe(1);
  });

  it('drops an earlier explicitly supplied vector when a later entity patch changes text', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const id = [...f.controller.getState().projectedGraph!.entities.keys()][0];
    await f.controller.applyManualOverride({ type: 'patch_entity', entityId: id, patch: { name: '北风', embedding: [1, 0] } });
    expect(f.controller.getState().projectedGraph!.entities.get(id)?.embedding).toEqual([1, 0]);
    await f.controller.applyManualOverride({ type: 'patch_entity', entityId: id, patch: { summary: '全新摘要' } });
    expect(f.controller.getState().projectedGraph!.entities.get(id)?.embedding).toBeUndefined();
    expect(f.controller.getState().projectedGraph!.invalidatedEmbeddingIds?.has(id)).toBe(true);
    expect((await f.storage.getOverrides(f.host.chatId!)).entityPatches[id].embedding).toBeUndefined();
  });

  it.each(['markdown', 'world_info'] as const)('exports the current projection as %s after manual corrections', async format => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const id = [...f.controller.getState().projectedGraph!.entities.keys()][0];
    await f.controller.applyManualOverride({ type: 'patch_entity', entityId: id, patch: { summary: '人工修正后的摘要' } });
    const output = await f.controller.exportSeasonHandover(format);
    expect(output).toContain('人工修正后的摘要');
    if (format === 'world_info') expect(JSON.parse(output)).toHaveProperty('entries');
    else expect(output).toContain('## 剧情章节总览');
  });

  it.each(['markdown', 'world_info'] as const)('rejects %s exports when multi-account identity is unresolved', async format => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    f.context.accountsEnabled = true; f.context.currentUser = null;
    await expect(f.controller.exportSeasonHandover(format)).rejects.toThrow('多账号身份未就绪');
  });

  it.each(['markdown', 'world_info'] as const)('rejects %s exports requested as Alice while initialization switches to Bob', async format => {
    const release = deferred<void>();
    vi.spyOn(HostBridge.prototype, 'ensureAccountResolved').mockImplementationOnce(() => release.promise);
    const f = setup();
    const output = f.controller.exportSeasonHandover(format);
    const assertion = expect(output).rejects.toThrow('聊天或账号已切换，导出已取消');
    f.context.currentUser = { handle: 'bob' }; release.resolve();
    await assertion;
  });

  it('rejects exports if the account changes during account resolution', async () => {
    const f = setup(); await f.controller.ready;
    const started = deferred<void>(), release = deferred<void>();
    vi.spyOn(f.host, 'ensureAccountResolved').mockImplementationOnce(async () => { started.resolve(); await release.promise; });
    const output = f.controller.exportSeasonHandover('markdown');
    const assertion = expect(output).rejects.toThrow('聊天或账号已切换，导出已取消');
    await started.promise; f.context.currentUser = { handle: 'bob' }; release.resolve();
    await assertion;
  });

  it('refreshes on account switches so handovers never contain the previous account memory', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    f.context.currentUser = { handle: 'bob' };
    const output = await f.controller.exportSeasonHandover('markdown');
    expect(output).not.toContain('前季角色摘要');
    expect(f.controller.getState().projectedGraph!.chatId).toBe(f.host.chatId);
  });

  it('refuses stale graph suggestions after the chat changes', async () => {
    const f = setup(); await f.controller.ready; f.context.chatId = 'another';
    await expect(f.controller.getDuplicateEntitySuggestions()).rejects.toThrow('投影尚未加载完成');
  });

  it('rejects handovers if the chat switches while the projection refresh is pending', async () => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(0);
    const started = deferred<void>(), release = deferred<void>(), read = f.storage.getDeltas.bind(f.storage);
    vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async (...args) => { started.resolve(); await release.promise; return read(...args); });
    const output = f.controller.exportSeasonHandover('markdown');
    await started.promise; f.context.chatId = 'another'; release.resolve();
    await expect(output).rejects.toThrow('拒绝导出继承包');
  });
});

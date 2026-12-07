import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { buildExtractionPrompt, createFloorDelta, Extractor, parseModelJson, type ExtractionInput } from '../src/core/extractor';
import { createEmptyManualOverrides } from '../src/types/graph';
import { projectGraph } from '../src/core/ledger';
import { EmbeddingClient, LlmClient } from '../src/core/llmClient';
import { DevLogger } from '../src/core/devLogger';
import { GraphStorage } from '../src/core/storage';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createDefaultEmbeddingPreset, createDefaultLlmPreset, createDefaultSettings } from '../src/types/settings';
const modelJson = JSON.stringify({ entities: [{ id: 'person', name: '林', kind: 'character', aliases: [], summary: '持钥匙的人' }], events: [{ id: 'event', modality: 'FACT', actorIds: ['person'], targetIds: [], atom: '林把钥匙藏进抽屉。', verbatimQuotes: ['钥匙在第二格。', '编造的原句'], salience: 0.9 }], edges: [], invalidateEdgeIds: [], resolveLoopIds: [] });
const input: ExtractionInput = { chatId: 'chat', floorId: 0, swipeId: 0, cleanedProse: '林说：钥匙在第二格。', previousProse: ['他收到钥匙。'], mvuSnapshot: { key: 'drawer' }, mvuDiff: 'key: hand -> drawer', graph: projectGraph('chat', [], []), role: 'assistant', speaker: '林' };
afterEach(() => { vi.unstubAllGlobals(); });
it('preserves duplicate-action event IDs by storyTime when extraction order changes', () => {
  const model = (times: unknown[]) => {
    const output = JSON.parse(modelJson);
    output.events = times.map((storyTime, index) => ({ ...output.events[0], id: `event-${index}`, storyTime }));
    return JSON.stringify(output);
  };
  const first = createFloorDelta(input, model(['清晨', '深夜']));
  const reversed = createFloorDelta({ ...input, previousDelta: first }, model(['  深夜。 ', '清晨']));
  expect(reversed.upsertEvents.map(event => event.id)).toEqual([first.upsertEvents[1].id, first.upsertEvents[0].id]);
});

it('preserves the matching action ID when storyTime is corrected to another action’s time', () => {
  const output = JSON.parse(modelJson);
  output.events = [
    { ...output.events[0], id: 'morning', storyTime: '清晨', atom: '林把仓库的大门锁上了' },
    { ...output.events[0], id: 'night', storyTime: '深夜', atom: '林把仓库的大门打开了' },
  ];
  const first = createFloorDelta(input, JSON.stringify(output));
  output.events = [
    { ...output.events[0], storyTime: '深夜' },
  ];
  const next = createFloorDelta({ ...input, previousDelta: first }, JSON.stringify(output));
  expect(next.upsertEvents).toHaveLength(1);
  expect(next.upsertEvents[0].id).toBe(first.upsertEvents[0].id);
  expect(next.upsertEvents[0].id).not.toBe(first.upsertEvents[1].id);
});

it.each([undefined, null, 1926, '夜晚'])('reuses an event ID when re-extraction changes storyTime: %j', storyTime => {
  const output = JSON.parse(modelJson);
  output.events[0].storyTime = storyTime;
  const first = createFloorDelta(input, JSON.stringify(output));
  output.events[0].storyTime = '深夜';
  const next = createFloorDelta({ ...input, previousDelta: first }, JSON.stringify(output));
  expect(next.upsertEvents[0].id).toBe(first.upsertEvents[0].id);
  expect(next.upsertEvents[0].storyTime).toBe('深夜');
});

it('prefers an untimed match over a conflicting time for identical actions', () => {
  const output = JSON.parse(modelJson);
  output.events = [{ ...output.events[0], storyTime: '深夜' }, { ...output.events[0], id: 'untimed' }];
  const first = createFloorDelta(input, JSON.stringify(output));
  output.events = [{ ...output.events[0], storyTime: '清晨' }];
  const next = createFloorDelta({ ...input, previousDelta: first }, JSON.stringify(output));
  expect(next.upsertEvents[0].id).toBe(first.upsertEvents[1].id);
});

describe('structured extraction', () => {
  it('limits all-scene extraction to lasting outcomes with restrained entities and quotes', () => {
    const system = buildExtractionPrompt(input)[0].content;
    for (const constraint of [
      '仅记跨回合有效的结果、关系/立场转折、持久状态净变化、关键决策、秘密/认知差、伏笔',
      '全场景（日常、移动、战斗、对话、亲密/感官、情绪）连续互动合并为1条结果事件，禁逐段/逐拍记账',
      '省略动作、招式/体位、感官反应、环境修辞、铺垫过渡、无后效瞬时数值',
      '单楼通常1~3条，仅多个独立转折/承诺/认知变化才增',
      '无新事实的描写/重复互动允许0~1条或仅更新STATE',
      '实体限持续剧情对象，排除临时路人、杂物、身体部位、动作',
      'verbatimQuotes仅支撑关键承诺/反转/披露，限0~1短句，普通描写留空',
      'salience：0.8~1.0主线转折/持久状态/关键秘密伏笔，0.5~0.7常规推进，<0.4琐碎过程合并或省略',
    ]) expect(system).toContain(constraint);
  });

  it('requires resolved epistemic gaps to be invalidated and includes their floors and nonempty details', () => {
    const output = JSON.parse(modelJson);
    output.edges = [
      { id: 'unaware', kind: 'UNAWARE_OF', fromId: 'person', toId: 'event', label: '不知道钥匙位置', detail: '林尚未听到第二格的线索' },
      { id: 'mistaken', kind: 'MISBELIEVES', fromId: 'person', toId: 'event', label: '误以为钥匙丢失', detail: '' },
      { id: 'concealed', kind: 'CONCEALS', fromId: 'person', toId: 'event', label: '隐瞒钥匙位置' },
    ];
    const delta = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [delta]);
    const prompt = buildExtractionPrompt({ ...input, floorId: 1, graph });
    expect(prompt[0].content).toContain('状态变迁加 STATE；认知差用 UNAWARE_OF/MISBELIEVES/CONCEALS 连人物与事件；状态更新或真相揭露/误解消除/隐瞒戳破时均须在 invalidateEdgeIds 标记旧边（仅正文表明已获知事实时加 KNOWS），永不删除历史');
    expect(JSON.parse(prompt[1].content).existingEdges).toEqual(delta.upsertEdges.map(({ id, kind, fromId, toId, label, sourceFloor, detail }) => ({
      id, kind, fromId, toId, label, sourceFloor, ...(detail ? { detail } : {}),
    })));
  });

  it.each([
    ['  第2天·深夜  ', '第2天·深夜'],
    ['', undefined], ['   ', undefined], [null, undefined], [1926, undefined], [undefined, undefined],
  ])('extracts storyTime only from a nonblank string: %j', (storyTime, expected) => {
    const output = JSON.parse(modelJson); output.events[0].storyTime = storyTime;
    const delta = createFloorDelta(input, JSON.stringify(output));
    if (expected === undefined) expect(delta.upsertEvents[0]).not.toHaveProperty('storyTime');
    else expect(delta.upsertEvents[0].storyTime).toBe(expected);
  });
  it('passes known event floors and story times for anchoring relative times and flashbacks', () => {
    const output = JSON.parse(modelJson); output.events[0].storyTime = '1926年秋';
    const delta = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [delta]);
    const prompt = buildExtractionPrompt({ ...input, floorId: 1, graph });
    expect(JSON.parse(prompt[1].content).existingEvents[0]).toMatchObject({ floorId: 0, storyTime: '1926年秋' });
    expect(prompt[0].content).toContain('严禁硬编公历日期');
    expect(prompt[0].content).toContain('atom/openLoop');
    expect(prompt[0].content).toContain('事件实际发生时间');
  });

  it('strips zero-width output armor before parsing model JSON', () => {
    expect(parseModelJson('\u200B```json\n{\u200C"entities":\u200D[],"events":[],"edges":[]\uFEFF}\n```\u200B')).toEqual({ entities: [], events: [], edges: [] });
  });
  it('preserves joined emoji inside JSON strings while stripping zero-width characters outside strings', () => {
    const quote = '她是👩‍🚀。';
    const output = { entities: [], events: [{ id: 'event', modality: 'FACT', actorIds: [], targetIds: [], atom: quote, verbatimQuotes: [quote], salience: 0.8 }], edges: [], note: '引号 " 和反斜杠 \\ 后仍保留👩‍🚀\u200B\u200C\uFEFF' };
    const raw = '\uFEFF\u200B```json\n' + JSON.stringify(output).replace('{"entities":', '{\u200C"entities"\u200B:\u200D') + '\uFEFF\n```\u200B';
    expect(parseModelJson(raw)).toEqual(output);
    const delta = createFloorDelta({ ...input, cleanedProse: quote }, raw);
    expect(delta.upsertEvents[0].verbatimQuotes).toEqual([quote]);
    expect(delta.evidenceSpans[0].text).toBe(quote);
  });
  it('strips fences at the raw boundary, generates stable IDs and verifies literal quotes', () => {
    const delta = createFloorDelta(input, `模型返回：\n\`\`\`json\n${modelJson}\n\`\`\``);
    const retry = createFloorDelta({ ...input, mvuSnapshot: { key: 'desk' } }, modelJson);
    expect(delta.key).toBe(retry.key);
    expect(delta.inputHash).not.toBe(retry.inputHash);
    expect(delta.upsertEntities[0].id).toBe(retry.upsertEntities[0].id);
    expect(delta.upsertEvents[0].verbatimQuotes).toEqual(['钥匙在第二格。']);
    expect(delta.evidenceSpans[0].text).toBe(input.cleanedProse);
    expect(() => parseModelJson('{"a":')).toThrow('未闭合');
    expect(() => createFloorDelta(input, '{}')).toThrow('entities');
  });
  it('reuses canonical entity IDs and embeds entities, events and evidence in one batch', async () => {
    const output = JSON.parse(modelJson); output.events[0].storyTime = '第2天·深夜';
    const timedModelJson = JSON.stringify(output);
    const first = createFloorDelta(input, timedModelJson);
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [first]);
    const llm = new LlmClient(new HostBridge(), vi.fn(async () => Response.json({ choices: [{ message: { content: timedModelJson } }] })));
    const embed = vi.fn(async (_preset: unknown, texts: string[]) => texts.map(() => [1, 0]));
    const { EmbeddingClient } = await import('../src/core/llmClient');
    const embeddings = new EmbeddingClient(); embeddings.embed = embed;
    const { createDefaultEmbeddingPreset } = await import('../src/types/settings');
    const extracted = await new Extractor(llm, embeddings).extract({ ...input, floorId: 1, graph }, { ...createDefaultLlmPreset(), stream: false }, createDefaultEmbeddingPreset());
    expect(extracted.upsertEntities[0].id).toBe(first.upsertEntities[0].id);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls[0][1]).toContain('林把钥匙藏进抽屉。  第2天·深夜');
    expect(extracted.evidenceSpans[0].embedding).toEqual([1, 0]);
  });
});
function fixture(extractor?: Extractor) {
  const settings = createDefaultSettings(); settings.llmPresets = [{ ...createDefaultLlmPreset(), stream: false }]; settings.activeExtractPresetId = settings.llmPresets[0].id; settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false;
  const callbacks = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = { chatId: 'chat', chat: [{ mes: input.cleanedProse, name: '林' }, { mes: '抽屉在哪？', is_user: true }], chatMetadata: {}, extensionSettings: { memograph: settings }, setExtensionPrompt: vi.fn(), eventSource: { on: (name, callback) => { callbacks.set(name, callback); }, off: name => { callbacks.delete(name); } } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const storage = new GraphStorage('runtime-test', new IDBFactory());
  const llm = new LlmClient(new HostBridge(), vi.fn(async () => Response.json({ choices: [{ message: { content: modelJson } }] })));
  const controller = new MemoGraphRuntimeController(new HostBridge(), storage, { llm, extractor });
  return { controller, context, storage, callbacks };
}
describe('runtime controller', () => {
  it('extracts idempotently, locks corrections, recalls and trims only the send copy', async () => {
    const { controller, context, storage } = fixture();
    await controller.ready;
    const first = controller.extractFloor(0), duplicate = controller.extractFloor(0);
    expect(duplicate).toBe(first);
    await first;
    expect((await storage.getDeltas('default::chat::chat'))).toHaveLength(1);
    expect(controller.getState().chronicle[0].status).toBe('ok');
    const entityId = [...controller.getState().projectedGraph!.entities.keys()][0];
    await controller.applyManualOverride({ type: 'patch_entity', entityId, patch: { name: '手工姓名' } });
    await controller.applyManualOverride({ type: 'toggle_lock_entity', entityId });
    await controller.reextractFloor(0);
    expect(controller.getState().projectedGraph!.entities.get(entityId)!.name).toBe('手工姓名');
    const original = JSON.stringify(context.chat);
    const copy = structuredClone(context.chat!);
    await controller.generateInterceptor(copy);
    expect(copy).toHaveLength(1);
    expect(JSON.stringify(context.chat)).toBe(original);
    expect(controller.getState().lastRecall!.activatedEventIds).toContain([...controller.getState().projectedGraph!.events.keys()][0]);
    expect(context.setExtensionPrompt).toHaveBeenLastCalledWith('memograph', expect.stringContaining('MemoGraph Wire v1'), 1, 1, false, 0);
    const json = await controller.exportChatMemoryJson();
    await controller.importChatMemoryJson(json);
    expect(controller.getState().projectedGraph!.entities.size).toBe(1);
    controller.dispose(); await storage.close();
  });
  it('marks edited data stale, excludes old facts and inactive swipes', async () => {
    const { controller, context, storage, callbacks } = fixture();
    await controller.ready; await controller.extractFloor(0);
    context.chat![0].mes = '修改后的新正文';
    callbacks.get('MESSAGE_EDITED')!(0);
    await controller.runRecallPreview();
    expect(controller.getState().chronicle[0].status).toBe('stale_edit');
    expect(controller.getState().projectedGraph!.events.size).toBe(0);
    context.chat![0].mes = input.cleanedProse; context.chat![0].swipe_id = 1;
    callbacks.get('MESSAGE_SWIPED')!(0);
    await controller.runRecallPreview();
    expect(controller.getState().projectedGraph!.events.size).toBe(0);
    expect(controller.getState().chronicle[0].status).toBe('unextracted');
    controller.dispose(); await storage.close();
  });
  it('rejects cancelled jobs even when an external client delivers a late result', async () => {
    let release!: (value: ReturnType<typeof createFloorDelta>) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<ReturnType<typeof createFloorDelta>>(resolve => { release = resolve; });
    const extractor = new Extractor();
    extractor.extract = vi.fn(async () => { entered(); return gate; });
    const { controller, storage } = fixture(extractor);
    await controller.ready;
    const task = controller.extractFloor(0);
    const assertion = expect(task).rejects.toMatchObject({ name: 'AbortError' });
    await started;
    controller.cancelActiveJobs();
    release(createFloorDelta(input, modelJson));
    await assertion;
    expect(await storage.getDeltas('default::chat::chat')).toHaveLength(0);
    expect(controller.getState().activeJobs).toHaveLength(0);
    controller.dispose(); await storage.close();
  });
  it('preserves locked nodes omitted by re-extraction on the same floor and swipe', async () => {
    const extractor = new Extractor();
    let response = modelJson;
    extractor.extract = vi.fn(async currentInput => createFloorDelta(currentInput, response));
    const { controller, storage } = fixture(extractor);
    await controller.ready; await controller.extractFloor(0);
    const graph = controller.getState().projectedGraph!;
    const entityId = [...graph.entities.keys()][0];
    const eventId = [...graph.events.keys()][0];
    await controller.applyManualOverride({ type: 'toggle_lock_entity', entityId });
    await controller.applyManualOverride({ type: 'toggle_lock_event', eventId });
    response = '{"entities":[],"events":[],"edges":[]}';
    await controller.reextractFloor(0);
    expect(controller.getState().projectedGraph!.entities.get(entityId)!.locked).toBe(true);
    expect(controller.getState().projectedGraph!.events.get(eventId)!.atom).toBe('林把钥匙藏进抽屉。');
    controller.dispose(); await storage.close();
  });
  it('records first extraction failures in the chronicle', async () => {
    const extractor = new Extractor();
    extractor.extract = vi.fn(async () => { throw new Error('模型 JSON 无效'); });
    const { controller, storage } = fixture(extractor);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await controller.ready;
    await expect(controller.extractFloor(0)).rejects.toThrow('模型 JSON 无效');
    expect(controller.getState().chronicle[0]).toMatchObject({ status: 'error', errorMessage: 'Error: 模型 JSON 无效' });
    controller.dispose(); await storage.close(); log.mockRestore();
  });
  it('works outside the host', async () => {
    vi.unstubAllGlobals();
    const controller = new MemoGraphRuntimeController(); await controller.ready;
    expect(controller.getState().initialized).toBe(true);
    expect(controller.getState().chatId).toBeNull();
    controller.dispose();
  });
});

it('matches reordered events/edges one-to-one and never reuses removed slots for unrelated facts', () => {
  const parsed = JSON.parse(modelJson);
  const firstEvent = { ...parsed.events[0], id: 'a', atom: '林把钥匙藏进抽屉。' };
  const secondEvent = { ...parsed.events[0], id: 'b', atom: '林承诺明天归还钥匙。' };
  const removedEvent = { ...parsed.events[0], id: 'c', atom: '林在湖边采集红色蘑菇。' };
  const edge = { id: 'r', kind: 'CAUSES', fromId: 'a', toId: 'b', label: '因此承诺' };
  const first = createFloorDelta(input, JSON.stringify({ ...parsed, events: [firstEvent, secondEvent, removedEvent], edges: [edge] }));
  const unrelated = { ...parsed.events[0], id: 'z', atom: '林驾驶飞机越过大海。' };
  const retry = createFloorDelta({ ...input, previousDelta: first }, JSON.stringify({ ...parsed, events: [secondEvent, unrelated, firstEvent], edges: [edge] }));
  const idByAtom = (delta: typeof first, atom: string) => delta.upsertEvents.find(event => event.atom === atom)!.id;
  expect(idByAtom(retry, firstEvent.atom)).toBe(idByAtom(first, firstEvent.atom)); expect(idByAtom(retry, secondEvent.atom)).toBe(idByAtom(first, secondEvent.atom));
  expect(first.upsertEvents.map(event => event.id)).not.toContain(idByAtom(retry, unrelated.atom));
  expect(retry.upsertEdges[0].id).toBe(first.upsertEdges[0].id);
  expect(retry.upsertEdges[0].fromId).toBe(idByAtom(first, firstEvent.atom));
  const overrides = createEmptyManualOverrides(); overrides.eventPatches[idByAtom(first, removedEvent.atom)] = { atom: '只锁被删除的旧事件', locked: true };
  const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [retry], overrides);
  expect(graph.events.get(idByAtom(retry, unrelated.atom))!.atom).toBe(unrelated.atom);
});

it('binds reordered same-bag events to their own IDs, prioritizing normalized exact text and character bigrams', () => {
  const make = (atoms: string[]) => JSON.stringify({ entities: [], events: atoms.map((atom, index) => ({ id: `tmp${index}`, modality: 'FACT', actorIds: [], targetIds: [], atom, verbatimQuotes: [] })), edges: [] });
  const first = createFloorDelta(input, make(['Bell before alarm', 'Alarm before bell']));
  const reversed = createFloorDelta({ ...input, previousDelta: first }, make(['  ALARM   before bell  ', 'bell before alarm']));
  expect(reversed.upsertEvents.map(event => event.id)).toEqual([first.upsertEvents[1].id, first.upsertEvents[0].id]);
  const fuzzy = createFloorDelta({ ...input, previousDelta: first }, make(['Alarm before bell rings', 'Bell before alarm rings']));
  expect(fuzzy.upsertEvents.map(event => event.id)).toEqual([first.upsertEvents[1].id, first.upsertEvents[0].id]);
});

it('preserves Anna/Aria event IDs across reversed output order, punctuation and ordered fuzzy variants', () => {
  const input = { chatId: 'chat', floorId: 0, swipeId: 0, cleanedProse: '', previousProse: [], mvuSnapshot: null, graph: projectGraph('chat', [], []), role: 'assistant' as const, speaker: '' };
  const model = (atoms: string[]) => JSON.stringify({ entities: [], events: atoms.map((atom, i) => ({ id: `event-${i}`, modality: 'FACT', actorIds: [], targetIds: [], atom, verbatimQuotes: [] })), edges: [] });
  const first = createFloorDelta(input, model(['Anna before Aria', 'Aria before Anna']));
  for (const atoms of [
    ['Aria before Anna.', 'Anna before Aria.'],
    ['  “ARIA   before Anna。” ', '《Anna before ARIA！》'],
    ['Aria before Anna arrives.', 'Anna before Aria arrives.'],
  ]) {
    const next = createFloorDelta({ ...input, previousDelta: first }, model(atoms));
    expect(next.upsertEvents.map(event => event.id)).toEqual([first.upsertEvents[1].id, first.upsertEvents[0].id]);
  }
});

it('assigns a new ID when the only re-extraction candidate reverses Anna and Aria', () => {
  const model = (atom: string) => JSON.stringify({ entities: [], events: [{ id: 'event', modality: 'FACT', actorIds: [], targetIds: [], atom, verbatimQuotes: [] }], edges: [] });
  const first = createFloorDelta(input, model('Anna before Aria.'));
  const reversed = createFloorDelta({ ...input, previousDelta: first }, model('Aria before Anna!'));
  expect(reversed.upsertEvents[0].id).not.toBe(first.upsertEvents[0].id);
});

it('skips invalid historical references while retaining valid entities, events and patches', () => {
  const prior = JSON.parse(modelJson);
  prior.events[0].openLoop = { description: '交还钥匙', triggerCondition: '见面' };
  prior.events.push({ ...prior.events[0], id: 'no-loop', atom: '林看向门外', openLoop: undefined });
  prior.edges = [{ id: 'state', kind: 'STATE', fromId: 'person', toId: 'event', label: '保管' }];
  const previous = createFloorDelta(input, JSON.stringify(prior));
  const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [previous]);
  const logger = new DevLogger({ mirrorToConsole: false });
  const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ ...JSON.parse(modelJson),
    invalidateEdgeIds: [{ edgeId: 'missing-edge' }, { edgeId: previous.upsertEdges[0].id }],
    resolveLoopIds: [{ eventId: 'missing-event', status: 'resolved' }, { eventId: previous.upsertEvents[1].id, status: 'broken' }, { eventId: previous.upsertEvents[0].id, status: 'resolved' }],
  }), undefined, logger);
  expect(next).toMatchObject({ status: 'ok', upsertEntities: [expect.any(Object)], upsertEvents: [expect.any(Object)],
    invalidateEdgeIds: [{ edgeId: previous.upsertEdges[0].id, invalidAtFloor: 1 }],
    resolveLoopIds: [{ eventId: previous.upsertEvents[0].id, status: 'resolved', resolvedAtFloor: 1 }],
  });
  expect(logger.getEntries().filter(entry => entry.level === 'warn')).toHaveLength(3);
});

it.each([new DOMException('embedding timeout', 'TimeoutError'), new Error('API HTTP 403'), new Error('embedding unavailable')])('saves the extracted Delta without vectors after Embedding fails: %s', async error => {
  const logger = new DevLogger({ mirrorToConsole: false });
  const llm = new LlmClient(new HostBridge(), vi.fn(async () => Response.json({ choices: [{ message: { content: modelJson } }] })), logger);
  const embeddings = new EmbeddingClient();
  vi.spyOn(embeddings, 'embed').mockRejectedValue(error);
  const { controller, storage } = fixture(new Extractor(llm, embeddings, logger));
  try {
    await controller.ready;
    const preset = createDefaultEmbeddingPreset();
    await controller.updateSettings(settings => ({ ...settings, embeddingPresets: [preset], activeEmbeddingPresetId: preset.id }));
    await controller.extractFloor(0);
    const [saved] = await storage.getDeltas('default::chat::chat');
    expect(saved).toMatchObject({ status: 'ok', upsertEntities: [expect.any(Object)], upsertEvents: [expect.any(Object)], evidenceSpans: [expect.any(Object)] });
    for (const node of [...saved.upsertEntities, ...saved.upsertEvents, ...saved.evidenceSpans]) expect(node).not.toHaveProperty('embedding');
    expect(controller.getState().chronicle[0].status).toBe('ok');
    expect(logger.getEntries().at(-1)).toMatchObject({ level: 'warn', scope: 'extract', message: 'Embedding 失败，保留无向量抽取结果' });
  } finally { controller.dispose(); await storage.close(); }
});

it('embeds only nonempty texts, preserves vector alignment and skips empty batches', async () => {
  const llm = new LlmClient(); vi.spyOn(llm, 'complete').mockResolvedValue(modelJson);
  const embeddings = new EmbeddingClient();
  const embed = vi.spyOn(embeddings, 'embed').mockImplementation(async (_preset, texts) => texts.map((_, index) => [index, 1]));
  const extractor = new Extractor(llm, embeddings);
  const delta = await extractor.extract({ ...input, cleanedProse: '  ' }, createDefaultLlmPreset(), createDefaultEmbeddingPreset());
  expect(embed.mock.calls[0][1]).toHaveLength(2);
  expect(embed.mock.calls[0][1].every(text => text.trim())).toBe(true);
  expect(delta.upsertEntities[0].embedding).toEqual([0, 1]); expect(delta.upsertEvents[0].embedding).toEqual([1, 1]);
  expect(delta.evidenceSpans[0]).not.toHaveProperty('embedding');
  vi.mocked(llm.complete).mockResolvedValue('{"entities":[],"events":[],"edges":[]}');
  await extractor.extract({ ...input, cleanedProse: '' }, createDefaultLlmPreset(), createDefaultEmbeddingPreset());
  expect(embed).toHaveBeenCalledTimes(1);
});

it('keeps explicit cancellation during Embedding from returning a successful Delta', async () => {
  const llm = new LlmClient(); vi.spyOn(llm, 'complete').mockResolvedValue(modelJson);
  const abort = new AbortController(), embeddings = new EmbeddingClient();
  vi.spyOn(embeddings, 'embed').mockImplementation(async () => { abort.abort(); throw abort.signal.reason; });
  await expect(new Extractor(llm, embeddings).extract(input, createDefaultLlmPreset(), createDefaultEmbeddingPreset(), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

it('rejects reordered-token permutation events even inside long shared context and avoids copying merged aliases into later deltas', () => {
  const baseGraph = projectGraph('chat', [], []);
  const first = createFloorDelta(
    { ...input, graph: baseGraph, floorId: 0, swipeId: 0 },
    JSON.stringify({
      entities: [{ id: 'E_a', name: 'Anna', kind: 'character', aliases: ['A1'], summary: 's' }],
      events: [{ id: 'ev1', modality: 'FACT', actorIds: ['E_a'], targetIds: [], atom: 'At dawn Anna arrived before Aria at the station.', verbatimQuotes: [] }],
      edges: [],
    }),
  );
  const reversed = createFloorDelta(
    { ...input, graph: baseGraph, floorId: 0, swipeId: 0 },
    JSON.stringify({
      entities: [{ id: 'E_a', name: 'Anna', kind: 'character', aliases: [], summary: 's' }],
      events: [{ id: 'ev1', modality: 'FACT', actorIds: ['E_a'], targetIds: [], atom: 'At dawn Aria arrived before Anna at the station!', verbatimQuotes: [] }],
      edges: [],
    }),
    first,
  );
  expect(reversed.upsertEvents[0].id).not.toBe(first.upsertEvents[0].id);

  // Subsequent floor extracting Anna with empty aliases must not bake earlier/merged aliases into the floor 2 delta.
  const floor1Beta = createFloorDelta(
    { ...input, graph: baseGraph, floorId: 1, swipeId: 0 },
    JSON.stringify({ entities: [{ id: 'E_b', name: 'Beta', kind: 'character', aliases: ['OLD_ALIAS'], summary: 'b' }], events: [], edges: [] }),
  );
  const overrides = { ...projectGraph('chat', [], []).manualOverrides, mergedEntities: { [floor1Beta.upsertEntities[0].id]: first.upsertEntities[0].id } };
  const mergedGraph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }], [first, floor1Beta], overrides);
  expect(mergedGraph.entities.get(first.upsertEntities[0].id)?.aliases).toEqual(expect.arrayContaining(['Beta', 'OLD_ALIAS']));

  const floor2Anna = createFloorDelta(
    { ...input, graph: mergedGraph, floorId: 2, swipeId: 0 },
    JSON.stringify({ entities: [{ id: first.upsertEntities[0].id, name: 'Anna', kind: 'character', aliases: [], summary: 'updated' }], events: [], edges: [] }),
  );
  expect(floor2Anna.upsertEntities[0].aliases).toEqual([]);

  // Switching floor 1 to unextracted swipe 1 removes Beta/OLD_ALIAS completely while preserving floor 0's A1.
  const switched = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 1 }, { floorId: 2, swipeId: 0 }], [first, floor1Beta, floor2Anna], overrides);
  expect(switched.entities.get(first.upsertEntities[0].id)?.aliases).toEqual(['A1']);
});

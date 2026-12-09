import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildExtractionPrompt, createFloorDelta, Extractor, parseModelJson, type ExtractionInput } from '../src/core/extractor';
import { createEmptyManualOverrides } from '../src/types/graph';
import { projectGraph } from '../src/core/ledger';
import { EmbeddingClient, LlmClient } from '../src/core/llmClient';
import { DevLogger } from '../src/core/devLogger';
import { estimateTokens } from '../src/core/wireEncoder';
import { GraphStorage } from '../src/core/storage';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createDefaultEmbeddingPreset, createDefaultLlmPreset, createDefaultSettings } from '../src/types/settings';
const modelJson = JSON.stringify({ entities: [{ id: 'person', name: '林', kind: 'character', aliases: [], summary: '持钥匙的人' }], events: [{ id: 'event', modality: 'FACT', actorIds: ['person'], targetIds: [], atom: '林把钥匙藏进抽屉。', verbatimQuotes: ['钥匙在第二格。', '编造的原句'], salience: 0.9 }], edges: [], invalidateEdgeIds: [], resolveLoopIds: [] });
const input: ExtractionInput = { chatId: 'chat', floorId: 0, swipeId: 0, cleanedProse: '林说：钥匙在第二格。', previousProse: ['他收到钥匙。'], mvuSnapshot: { key: 'drawer' }, mvuDiff: 'key: hand -> drawer', graph: projectGraph('chat', [], []), role: 'assistant', speaker: '林' };
afterEach(() => { vi.unstubAllGlobals(); });
it('keeps action IDs stable when only the floor time mark changes', () => {
  const output = JSON.parse(modelJson);
  output.timeMark = { slot: '晨' };
  const first = createFloorDelta(input, JSON.stringify(output));
  output.timeMark = { days: 2, slot: '夜' };
  const next = createFloorDelta({ ...input, previousDelta: first }, JSON.stringify(output));
  expect(next.upsertEvents[0].id).toBe(first.upsertEvents[0].id);
  expect(next.timeMark).toEqual({ days: 2, slot: '夜' });
});

it('matches distinct actions across reordered re-extraction independently of the floor clock', () => {
  const output = JSON.parse(modelJson);
  output.events = [
    { ...output.events[0], id: 'lock', atom: '林把仓库的大门锁上了' },
    { ...output.events[0], id: 'unlock', atom: '林把仓库的大门打开了' },
  ];
  const first = createFloorDelta(input, JSON.stringify(output));
  output.events.reverse(); output.timeMark = { jump: '数年后' };
  const next = createFloorDelta({ ...input, previousDelta: first }, JSON.stringify(output));
  expect(next.upsertEvents.map(event => event.id)).toEqual([first.upsertEvents[1].id, first.upsertEvents[0].id]);
});

describe('structured extraction', () => {
  it('uses positive think-then-execute instructions without prohibition wording across extraction rules', () => {
    const system = buildExtractionPrompt(input)[0].content;
    for (const constraint of [
      '采用“先思考、后执行”形式',
      '先在顶层首字段 "thought" 写简明思考与逐项核对，再输出其余执行字段完成落库',
      '专注抽取 currentProse（含 pairedUserMessage）带来的新增结果、关系或立场转折、持久状态净变化、关键决策、秘密认知差与伏笔',
      '将同一场景（日常/移动/战斗/对话/亲密/情绪）连续互动收束为 1 条结果事件',
      '单楼常规 1~3 条事件，多个独立转折/承诺/认知变化时相应增加',
      '实体收录跨回合持续参与剧情的对象，已有对象复用 entityRegistry 的 id',
      '实体 name 填唯一专有规范名，aliases 仅填唯一专有别称/字号',
      'verbatimQuotes 逐字摘自 currentProse，仅支撑关键承诺/反转/披露（每条 0~1 句，普通留空 []）',
      'salience：0.8~1.0 主线转折/持久状态/关键秘密伏笔，0.5~0.7 常规推进，0.4 以下并入结果事件',
    ]) expect(system).toContain(constraint);
    expect(system).not.toMatch(/禁|严禁|勿|绝非|不要|不得/);
  });

  it('requires resolved epistemic gaps and active openLoops to be checked affirmatively in thought and execution', () => {
    const output = JSON.parse(modelJson);
    output.edges = [
      { id: 'unaware', kind: 'UNAWARE_OF', fromId: 'person', toId: 'event', label: '不知道钥匙位置', detail: '林尚未听到第二格的线索' },
      { id: 'mistaken', kind: 'MISBELIEVES', fromId: 'person', toId: 'event', label: '误以为钥匙丢失', detail: '' },
      { id: 'concealed', kind: 'CONCEALS', fromId: 'person', toId: 'event', label: '隐瞒钥匙位置' },
    ];
    const delta = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [delta]);
    const prompt = buildExtractionPrompt({ ...input, floorId: 1, graph });
    for (const constraint of [
      'UNAWARE_OF/MISBELIEVES/CONCEALS 连人物与事件，仅记楼尾仍成立的认知差',
      '已向某方揭露的事实时，仅对仍蒙在鼓里的其他角色连 UNAWARE_OF；仍在继续隐瞒的秘密才连 CONCEALS',
      'KNOWS 仅在正文明确交代角色在场目击或获报并知晓完整事实时建立',
      '异地/切视角段落（如 <平行世界>）仅对实际在场或获报角色建 KNOWS',
      '将对应旧边 id 填入 invalidateEdgeIds（格式 {"edgeId":"旧边id"}），以时间区间保留历史',
      '②伏笔核对：若输入含 openLoops，逐条列出每条 eventId 并对照 currentProse 判定去留',
      '严格按 thought ② 的核对结论填写 resolveLoopIds',
    ]) expect(prompt[0].content).toContain(constraint);
    expect(JSON.parse(prompt[1].content).existingEdges).toEqual(delta.upsertEdges.map(({ id, kind, fromId, toId, label, sourceFloor, detail }) => ({
      id, kind, fromId, toId, label, sourceFloor, ...(detail ? { detail } : {}),
    })));
  });

  it('strips leading <think> blocks containing JSON snippets and logs explicit thought and execution output without persisting thought', () => {
    const output = JSON.parse(modelJson);
    output.events[0].openLoop = { description: '院中对峙', triggerCondition: '危机解除' };
    const prior = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const logger = new DevLogger({ mirrorToConsole: false });
    const raw = `<think>草稿提及 {"slot":"午"} 不应抢占正文 JSON</think>\n${JSON.stringify({
      thought: '①时间：无推进\n②伏笔核对：EV_0 已落幕 -> resolved',
      entities: [],
      events: [],
      edges: [],
      resolveLoopIds: [{ eventId: prior.upsertEvents[0].id, status: 'resolved' }],
    })}`;
    const next = createFloorDelta({ ...input, floorId: 1, graph }, raw, undefined, logger);
    expect(next).not.toHaveProperty('thought');
    expect(next.resolveLoopIds).toEqual([{ eventId: prior.upsertEvents[0].id, status: 'resolved', resolvedAtFloor: 1 }]);
    const traceLog = logger.getEntries().find(entry => entry.message === '抽取结果与 ID 匹配');
    expect(traceLog).toBeDefined();
    expect(traceLog!.level).toBe('info');
    expect(traceLog!.detail).toMatchObject({
      floorId: 1,
      swipeId: 0,
      thought: '草稿提及 {"slot":"午"} 不应抢占正文 JSON\n\n①时间：无推进\n②伏笔核对：EV_0 已落幕 -> resolved',
      inputOpenLoops: [{ eventId: prior.upsertEvents[0].id, floorId: 0, description: '院中对峙', triggerCondition: '危机解除' }],
      appliedResolveLoops: [{ eventId: prior.upsertEvents[0].id, status: 'resolved', resolvedAtFloor: 1 }],
    });
    expect((traceLog!.detail as Record<string, any>).output).not.toHaveProperty('thought');
  });

  it.each([
    ['zero-width prefix', `\u200B<think>{"slot":"午"}</think>\n${modelJson}`],
    ['fenced thinking', `\`\`\`json\n<think>{"slot":"午"}</think>\n${modelJson}\n\`\`\``],
    ['same-name nested thinking', `<think><think>x</think>{"draft":1}</think>\n${modelJson}`],
    ['interleaved whitespace and zero-width inside fence', `\`\`\`json\n\u200B \n<think>{"draft":1}</think>\n${modelJson}\n\`\`\``],
    ['nested analysis tag', `<think><analysis>x</analysis>{"draft":1}</think>\n${modelJson}`],
    ['prefill brace before full JSON', `{<think>x</think>\n${modelJson}`],
    ['prefill brace continued after think', `{<think>x</think>${modelJson.slice(1)}`],
    ['prefill brace with zero-width before think', `{\u200B<think>x</think>\n${modelJson}`],
  ])('parses execution JSON after leading thinking blocks (%s)', (_label, raw) => {
    const parsed = parseModelJson(raw);
    expect(parsed.entities).toHaveLength(1);
    expect(parsed.events).toHaveLength(1);
  });

  it('redacts secrets spanning the 6000-char boundary and multi-escaped nested apiKey before truncating rawOutput on failure', async () => {
    const { registerSecrets } = await import('../src/core/devLogger');
    const boundarySecret = 'TEST_BOUNDARY_SECRET_9876543210';
    registerSecrets([boundarySecret]);
    const tripleEscaped = JSON.stringify(JSON.stringify(JSON.stringify({ apiKey: 'DUMMY_PRIVATE_VALUE' })));
    const prefix = `<think>${tripleEscaped}</think>`;
    const raw = `${prefix}${'x'.repeat(6000 - prefix.length - 10)}${boundarySecret}invalid`;
    expect(raw.indexOf(boundarySecret)).toBeLessThan(6000);
    expect(raw.indexOf(boundarySecret) + boundarySecret.length).toBeGreaterThan(6000);
    const llm = new LlmClient(new HostBridge(), vi.fn(async () => Response.json({ choices: [{ message: { content: raw } }] })));
    const logger = new DevLogger({ mirrorToConsole: false });
    await expect(new Extractor(llm, new EmbeddingClient(), logger).extract(input, { ...createDefaultLlmPreset(), stream: false })).rejects.toThrow();
    const errLog = logger.getEntries().find(entry => entry.level === 'error' && entry.message === '抽取 JSON 校验失败');
    expect(errLog).toBeDefined();
    const logged = JSON.stringify(errLog!.detail);
    expect(logged).not.toContain('DUMMY_PRIVATE_VALUE');
    expect(logged).not.toContain(boundarySecret.slice(0, 10));
    expect(logged).toContain('[REDACTED]');
  });

  it('surfaces active openLoops at top level using eventId and omits closed or absent loops', () => {
    const output = JSON.parse(modelJson);
    output.events[0].openLoop = { description: '交还钥匙', triggerCondition: '再次见面' };
    output.events.push({ ...output.events[0], id: 'no-loop', atom: '林离开房间', openLoop: undefined });
    const prior = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const context = JSON.parse(buildExtractionPrompt({ ...input, floorId: 1, graph })[1].content);
    expect(context.openLoops).toEqual([{
      eventId: prior.upsertEvents[0].id,
      floorId: 0,
      description: '交还钥匙',
      triggerCondition: '再次见面',
    }]);
    expect(context.existingEvents).toHaveLength(2);
    expect(context.existingEvents.every((event: Record<string, unknown>) => !('openLoop' in event))).toBe(true);
    const resolved = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({
      entities: [], events: [], edges: [], resolveLoopIds: [{ eventId: prior.upsertEvents[0].id, status: 'resolved' }],
    }));
    const closedGraph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }], [prior, resolved]);
    const nextContext = JSON.parse(buildExtractionPrompt({ ...input, floorId: 2, graph: closedGraph })[1].content);
    expect(nextContext).not.toHaveProperty('openLoops');
  });

  it('caps openLoops at 30 when one recent floor contains 40 open loops', () => {
    const output = JSON.parse(modelJson);
    output.events = Array.from({ length: 40 }, (_, index) => ({
      ...output.events[0],
      id: `event-${index}`,
      atom: `林承诺完成第 ${index} 项任务`,
      openLoop: { description: `任务 ${index}`, triggerCondition: `完成任务 ${index}` },
    }));
    const prior = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    expect([...graph.events.values()].filter(event => event.openLoop?.status === 'open')).toHaveLength(40);
    const payload = JSON.parse(buildExtractionPrompt({ ...input, floorId: 1, graph })[1].content);
    expect(payload.openLoops).toHaveLength(30);
  });

  it('preserves all selected history when Chinese prose alone exceeds 6500 tokens', () => {
    const output = JSON.parse(modelJson);
    output.events[0].openLoop = { description: '交还钥匙', triggerCondition: '再次见面' };
    output.edges = [{ id: 'knows-key', kind: 'KNOWS', fromId: 'person', toId: 'event', label: '知道钥匙位置', detail: '亲手藏入抽屉' }];
    const prior = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const longInput = { ...input, floorId: 1, graph, cleanedProse: '林继续寻找钥匙。'.repeat(400), previousProse: ['他仍然守着抽屉。'.repeat(400)] };
    const baseMessages = buildExtractionPrompt({ ...longInput, graph: projectGraph('chat', [], []) });
    expect(baseMessages.reduce((sum, message) => sum + estimateTokens(message.content), 0)).toBeGreaterThan(6500);
    const payload = JSON.parse(buildExtractionPrompt(longInput)[1].content);
    expect(payload.currentProse).toBe(longInput.cleanedProse);
    expect(payload.previousProse).toEqual(longInput.previousProse);
    expect(payload.entityRegistry).toEqual(prior.upsertEntities.map(({ id, name, aliases, kind }) => ({ id, name, aliases, kind })));
    expect(payload.openLoops).toEqual([{
      eventId: prior.upsertEvents[0].id, floorId: 0, description: '交还钥匙', triggerCondition: '再次见面',
    }]);
    expect(payload.existingEvents).toEqual(prior.upsertEvents.map(({ id, floorId, atom }) => ({ id, floorId, atom })));
    expect(payload.existingEdges).toEqual(prior.upsertEdges.map(({ id, kind, fromId, toId, label, sourceFloor, detail }) => ({
      id, kind, fromId, toId, label, sourceFloor, ...(detail ? { detail } : {}),
    })));
  });

  it.each(['event', 'loop'])('normalizes a resolved loop referenced by its %s ID', reference => {
    const output = JSON.parse(modelJson);
    output.events[0].openLoop = { description: '交还钥匙', triggerCondition: '再次见面' };
    const prior = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const event = prior.upsertEvents[0];
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [], events: [], edges: [],
      resolveLoopIds: [{ eventId: reference === 'event' ? event.id : event.openLoop!.id, status: reference === 'event' ? 'resolved' : 'broken' }],
    }));
    expect(next.resolveLoopIds).toEqual([{ eventId: event.id, status: reference === 'event' ? 'resolved' : 'broken', resolvedAtFloor: 1 }]);
  });

  it.each(['loop', 'event'])('keeps only the first loop resolution when repeated via its %s ID', reference => {
    const output = JSON.parse(modelJson);
    output.events[0].openLoop = { description: '交还钥匙', triggerCondition: '再次见面' };
    const prior = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const event = prior.upsertEvents[0];
    const logger = new DevLogger({ mirrorToConsole: false });
    const resolutions = [
      { eventId: event.id, status: 'resolved' },
      { eventId: reference === 'loop' ? event.openLoop!.id : event.id, status: 'broken' },
    ];
    const nextInput = { ...input, floorId: 1, graph };
    const next = createFloorDelta(nextInput, JSON.stringify({ entities: [], events: [], edges: [], resolveLoopIds: resolutions }), undefined, logger);
    expect(next.resolveLoopIds).toEqual([{ eventId: event.id, status: 'resolved', resolvedAtFloor: 1 }]);
    expect(logger.getEntries().filter(entry => entry.level === 'warn')).toHaveLength(1);
    resolutions[1].status = 'open';
    expect(() => createFloorDelta(nextInput, JSON.stringify({ entities: [], events: [], edges: [], resolveLoopIds: resolutions }), undefined, logger)).toThrow('无效伏笔回收记录');
  });

  it.each(['resolved', 'broken'] as const)('ignores later resolutions of a loop already %s', status => {
    const output = JSON.parse(modelJson);
    output.events[0].openLoop = { description: '交还钥匙', triggerCondition: '再次见面' };
    const prior = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const event = prior.upsertEvents[0];
    const closed = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [], events: [], edges: [], resolveLoopIds: [{ eventId: event.id, status }] }));
    const floors = [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }];
    const closedGraph = projectGraph('chat', floors, [prior, closed]);
    const logger = new DevLogger({ mirrorToConsole: false });
    const next = createFloorDelta({ ...input, floorId: 2, graph: closedGraph }, JSON.stringify({ entities: [], events: [], edges: [], resolveLoopIds: [{ eventId: event.id, status: status === 'resolved' ? 'broken' : 'resolved' }] }), undefined, logger);
    expect(next.resolveLoopIds).toEqual([]);
    expect(logger.getEntries().filter(entry => entry.level === 'warn')).toHaveLength(1);
    const projected = projectGraph('chat', [...floors, { floorId: 2, swipeId: 0 }], [prior, closed, next]);
    expect(projected.events.get(event.id)!.openLoop).toMatchObject({ status, resolvedAtFloor: 1 });
  });

  it('skips ambiguous loop IDs and prefers a direct event ID over loop IDs', () => {
    const output = JSON.parse(modelJson);
    output.events[0].openLoop = { description: '交还钥匙', triggerCondition: '再次见面' };
    output.events.push({ ...output.events[0], id: 'other', atom: '林答应修好门锁' });
    const prior = createFloorDelta(input, JSON.stringify(output));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    for (const event of graph.events.values()) event.openLoop!.id = prior.upsertEvents[0].id;
    const logger = new DevLogger({ mirrorToConsole: false });
    const model = (eventId: string) => JSON.stringify({ entities: [], events: [], edges: [], resolveLoopIds: [{ eventId, status: 'resolved' }] });
    expect(createFloorDelta({ ...input, floorId: 1, graph }, model(prior.upsertEvents[0].id), undefined, logger).resolveLoopIds)
      .toEqual([{ eventId: prior.upsertEvents[0].id, status: 'resolved', resolvedAtFloor: 1 }]);
    for (const event of graph.events.values()) event.openLoop!.id = 'shared-loop';
    expect(createFloorDelta({ ...input, floorId: 1, graph }, model('shared-loop'), undefined, logger).resolveLoopIds).toEqual([]);
    expect(logger.getEntries().filter(entry => entry.level === 'warn')).toHaveLength(1);
  });

  it('reuses a character when the new aliases contain its canonical name and retains the new name as an alias', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: [{ id: 'emperor', name: '朱由检', kind: 'character', aliases: [] }], events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [{ id: 'tmp', name: '路易', kind: 'character', aliases: ['崇祯', ' 朱由检 ', '崇祯', ''] }], events: [], edges: [] }));
    expect(next.upsertEntities).toHaveLength(1);
    expect(next.upsertEntities[0]).toMatchObject({ id: prior.upsertEntities[0].id, name: '朱由检', aliases: ['崇祯', '路易'] });
  });

  it('keeps a new character separate when only its alias matches an existing generic alias', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: [{ id: 'chongzhen', name: '朱由检', kind: 'character', aliases: ['皇帝'] }], events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [{ id: 'tmp', name: '努尔哈赤', kind: 'character', aliases: ['皇帝'] }], events: [], edges: [] }));
    expect(next.upsertEntities).toHaveLength(1);
    expect(next.upsertEntities[0]).toMatchObject({ name: '努尔哈赤', aliases: ['皇帝'] });
    expect(graph.entities.has(next.upsertEntities[0].id)).toBe(false);
  });

  it('prefers a canonical name in new aliases over an existing generic alias matching the new name', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: [
      { id: 'chongzhen', name: '朱由检', kind: 'character', aliases: ['皇帝'] },
      { id: 'nurhaci', name: '努尔哈赤', kind: 'character', aliases: [] },
    ], events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [{ id: 'tmp', name: '皇帝', kind: 'character', aliases: ['努尔哈赤'] }], events: [], edges: [] }));
    expect(next.upsertEntities).toHaveLength(1);
    expect(next.upsertEntities[0]).toMatchObject({ id: prior.upsertEntities[1].id, name: '努尔哈赤', aliases: [] });
  });

  it('allocates a deterministic new ID when canonical names are ambiguous and the base ID is occupied', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: ['Alice', 'ALICE'].map(name => ({ id: name, name, kind: 'character', aliases: [] })), events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const nextInput = { ...input, floorId: 1, graph };
    const raw = JSON.stringify({ entities: [{ id: 'tmp', name: 'Alice', kind: 'character', aliases: [] }], events: [], edges: [] });
    const next = createFloorDelta(nextInput, raw);
    expect(next.upsertEntities).toHaveLength(1);
    expect(next.upsertEntities[0]).toMatchObject({ id: `${prior.upsertEntities[0].id}_1`, name: 'Alice', aliases: [] });
    expect(graph.entities.has(next.upsertEntities[0].id)).toBe(false);
    expect(createFloorDelta(nextInput, raw).upsertEntities).toEqual(next.upsertEntities);
  });

  it('keeps an ambiguous generic name separate when multiple characters share that alias', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: ['朱由检', '努尔哈赤'].map(name => ({ id: name, name, kind: 'character', aliases: ['皇帝'] })), events: [], edges: [] }));
    expect(prior.upsertEntities.map(entity => entity.aliases)).toEqual([['皇帝'], ['皇帝']]);
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [{ id: 'tmp', name: '皇帝', kind: 'character', aliases: [] }], events: [], edges: [] }));
    expect(next.upsertEntities).toHaveLength(1);
    expect(next.upsertEntities[0]).toMatchObject({ name: '皇帝', aliases: [] });
    expect(graph.entities.has(next.upsertEntities[0].id)).toBe(false);
  });

  it.each(['后者摘要', ''])('merges same-floor aliases for one canonical entity with summary %j', summary => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: [{ id: 'original', name: '甲', kind: 'character', aliases: [] }], events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [
      { id: 'second', name: '乙', kind: 'character', aliases: ['甲', '共同别名'], summary: '前者摘要' },
      { id: 'third', name: '丙', kind: 'character', aliases: ['甲', '共同别名'], summary },
    ], events: [], edges: [] }));
    expect(next.upsertEntities).toHaveLength(1);
    expect(next.upsertEntities[0]).toMatchObject({ id: prior.upsertEntities[0].id, name: '甲', aliases: ['共同别名', '乙', '丙'], summary: summary || '前者摘要', firstFloor: 0, lastFloor: 1 });
    const projected = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }], [prior, next]);
    expect(projected.entities.get(prior.upsertEntities[0].id)!.aliases).toEqual(['共同别名', '乙', '丙']);
  });

  it('deduplicates evidence entities and links unquoted events through merged aliases', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: [{ id: 'original', name: '甲', kind: 'character', aliases: [] }], events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph, cleanedProse: '乙改称丙，丙答应归还钥匙。' }, JSON.stringify({ entities: [
      { id: 'second', name: '乙', kind: 'character', aliases: ['甲'] },
      { id: 'third', name: '丙', kind: 'character', aliases: ['甲'] },
    ], events: [{ id: 'promise', modality: 'FACT', actorIds: ['third'], targetIds: [], atom: '丙答应归还钥匙。', verbatimQuotes: [] }], edges: [] }));
    expect(next.upsertEntities).toHaveLength(1);
    expect(next.upsertEvents[0].actorIds).toEqual([prior.upsertEntities[0].id]);
    expect(next.upsertEvents[0].verbatimQuotes).toEqual([]);
    expect(next.evidenceSpans[0].entityIds).toEqual([prior.upsertEntities[0].id]);
    expect(next.evidenceSpans[0].eventIds).toEqual([next.upsertEvents[0].id]);
  });

  it('links evidence and unquoted events through a historical alias omitted from the current extraction', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: [{ id: 'person', name: '林', kind: 'character', aliases: ['黑鸦'] }], events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph, cleanedProse: '黑鸦归还钥匙' }, JSON.stringify({
      entities: [{ id: 'person', name: '林', kind: 'character', aliases: [] }],
      events: [{ id: 'return', modality: 'FACT', actorIds: ['person'], targetIds: [], atom: '林归还钥匙', verbatimQuotes: [] }], edges: [],
    }));
    expect(next.upsertEntities[0].aliases).toEqual([]);
    expect(next.evidenceSpans[0].entityIds).toEqual([prior.upsertEntities[0].id]);
    expect(next.evidenceSpans[0].eventIds).toEqual([next.upsertEvents[0].id]);
  });

  it.each(['actorIds', 'targetIds'] as const)('links unquoted evidence through a historical entity referenced only by %s', field => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: [{ id: 'person', name: '林', kind: 'character', aliases: ['黑鸦'] }], events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const personId = prior.upsertEntities[0].id;
    const next = createFloorDelta({ ...input, floorId: 1, graph, cleanedProse: '黑鸦归还钥匙' }, JSON.stringify({
      entities: [],
      events: [{ id: 'return', modality: 'FACT', actorIds: [], targetIds: [], [field]: [personId, personId], atom: '林归还钥匙', verbatimQuotes: [] }], edges: [],
    }));
    expect(next.upsertEntities).toEqual([]);
    expect(next.evidenceSpans[0].entityIds).toEqual([personId]);
    expect(next.evidenceSpans[0].eventIds).toEqual([next.upsertEvents[0].id]);
  });

  it('does not backfill a reported name claimed by another historical character alias', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: [
      { id: 'lin', name: '林', kind: 'character', aliases: ['黑鸦'] },
      { id: 'shen', name: '沈', kind: 'character', aliases: [] },
    ], events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const shenId = prior.upsertEntities[1].id;
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [
      { id: shenId, name: '黑鸦', kind: 'character', aliases: [] },
    ], events: [], edges: [] }));
    expect(next.upsertEntities).toHaveLength(1);
    expect(next.upsertEntities[0]).toMatchObject({ id: shenId, name: '沈', aliases: [] });
    expect(graph.entities.get(prior.upsertEntities[0].id)!.aliases).toEqual(['黑鸦']);
  });

  it.each(['name', 'alias'] as const)('blocks shared same-floor backfill names but retains explicit aliases (%s)', field => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: ['林', '沈'].map(name => ({ id: name, name, kind: 'character', aliases: [] })), events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: prior.upsertEntities.map(entity => ({
      id: entity.id, name: field === 'name' ? '赤羽' : entity.name, kind: entity.kind, aliases: field === 'alias' ? ['皇帝'] : [],
    })), events: [], edges: [] }));
    expect(next.upsertEntities.map(({ id, name, aliases }) => ({ id, name, aliases }))).toEqual(
      prior.upsertEntities.map(({ id, name }) => ({ id, name, aliases: field === 'alias' ? ['皇帝'] : [] })),
    );
  });

  it('keeps an entity separate when its aliases match multiple canonical names of the same kind', () => {
    const prior = createFloorDelta(input, JSON.stringify({ entities: ['甲', '乙'].map(name => ({ id: name, name, kind: 'character', aliases: [] })), events: [], edges: [] }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ entities: [{ id: 'tmp', name: '新角色', kind: 'character', aliases: ['甲', '乙'] }], events: [], edges: [] }));
    expect(next.upsertEntities[0]).toMatchObject({ name: '新角色', aliases: ['甲', '乙'] });
    expect(graph.entities.has(next.upsertEntities[0].id)).toBe(false);
  });

  it.each(['夜', [], { days: '2' }, { days: -1 }, { days: 'abc' }, { days: 1.5 }, { slot: '14:00' }, { jump: 2 }, { anchor: 123 }, { slot: 123 }])('rejects invalid time marks %j', timeMark => {
    expect(() => createFloorDelta(input, JSON.stringify({ ...JSON.parse(modelJson), timeMark }))).toThrow('timeMark');
  });
  it.each([
    [{ slot: '晨', days: null }, { slot: '晨' }],
    [{ days: 0, slot: '午' }, { slot: '午' }],
    [{ days: 0 }, undefined],
    [{ anchor: 'D1=崇祯七年七月初六日' }, { anchor: '崇祯七年七月初六日' }],
    [{ anchor: 'D6=D3=崇祯七年七月初六日' }, undefined],
    [{ anchor: 'D3=' }, undefined],
    [{ days: 1, slot: '' }, { days: 1 }],
    [{ days: 1, slot: '   ' }, { days: 1 }],
    [{ jump: '数年后', anchor: null }, { jump: '数年后' }],
    [{ days: null, slot: null, jump: null, anchor: null }, undefined],
    [{ days: undefined, slot: undefined, jump: undefined, anchor: undefined }, undefined],
  ])('omits empty optional time mark fields %j', (timeMark, expected) => {
    const delta = createFloorDelta(input, JSON.stringify({ ...JSON.parse(modelJson), timeMark }));
    expect(delta.timeMark).toEqual(expected);
    expect(delta.status).toBe('ok');
    expect(delta.upsertEvents).toHaveLength(1);
  });
  it.each([
    ['D3=七月初六', undefined],
    ['七月初六', undefined],
    ['D6=D3=七月初六', undefined],
    ['D6=七月初九', '七月初九'],
    ['七月初九', '七月初九'],
  ])('uses the current timeline to normalize extracted anchors: %s', (anchor, expected) => {
    const prior = createFloorDelta(input, JSON.stringify({ ...JSON.parse(modelJson), timeMark: { days: 2, slot: '晨', anchor: '七月初六' } }));
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [prior]);
    const next = createFloorDelta({ ...input, floorId: 1, graph }, JSON.stringify({ ...JSON.parse(modelJson), timeMark: { days: 3, anchor } }));
    expect(next.timeMark).toEqual({ days: 3, ...(expected ? { anchor: expected } : {}) });
    const timeline = projectGraph('chat', [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }], [prior, next]).timeline!;
    expect(timeline.currentClock).toBe('D6');
    expect(timeline.currentAnchor).toBe(expected ? `D6=${expected}` : 'D3=七月初六');
  });

  it('passes a protected story clock and anchor while keeping events timeless', () => {
    const output = JSON.parse(modelJson); output.timeMark = { slot: '晨', anchor: '1926年秋' };
    output.events[0].storyTime = '旧字段';
    const delta = createFloorDelta(input, JSON.stringify(output));
    expect(delta.upsertEvents[0]).not.toHaveProperty('storyTime');
    const graph = projectGraph('chat', [{ floorId: 0, swipeId: 0 }], [delta]);
    const prompt = buildExtractionPrompt({ ...input, floorId: 1, graph });
    expect(JSON.parse(prompt[1].content).storyClock).toEqual({ current: 'D1·晨', anchor: 'D1=1926年秋' });
    expect(JSON.parse(prompt[1].content).existingEvents[0]).not.toHaveProperty('storyTime');
    for (const constraint of [
      '回忆/倒叙在 atom 注明背景，时钟仅随本楼实际剧情向前走',
      'days 仅填相对 storyClock 新跨过的正整数天（次日填 1）',
      '开场首日及同日仅变时段（D3·晨→D3·午）只写 {"slot":"午"}，省略 days',
      'anchor 仅首次确立或历法变更时填正文原样纯历法日期（如 "崇祯七年七月初六"）',
      '原样保留纪年体系，省略时钟前缀',
    ]) expect(prompt[0].content).toContain(constraint);
  });

  it('strips zero-width output armor before parsing model JSON', () => {
    expect(parseModelJson('\u200B```json\n{\u200C"entities":\u200D[],"events":[],"edges":[]\uFEFF}\n```\u200B')).toEqual({ entities: [], events: [], edges: [] });
  });
  it('strips a thinking block after a self-closing thinking tag', () => {
    expect(parseModelJson(`<think/><analysis>{"draft":1}</analysis>${modelJson}`)).toEqual(JSON.parse(modelJson));
  });
  it('restores a leading brace after thinking and fenced JSON continuation', () => {
    expect(parseModelJson(`{<think>x</think>\n\`\`\`json\n${modelJson.slice(1)}\n\`\`\``)).toEqual(JSON.parse(modelJson));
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
    const output = JSON.parse(modelJson); output.timeMark = { days: 1, slot: '夜' };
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
    expect(embed.mock.calls[0][1]).toContain('林把钥匙藏进抽屉。');
    expect(extracted.evidenceSpans[0].embedding).toEqual([1, 0]);
  });
});
function fixture(extractor?: Extractor) {
  const settings = createDefaultSettings(); settings.llmPresets = [{ ...createDefaultLlmPreset(), stream: false }]; settings.activeExtractPresetId = settings.llmPresets[0].id; settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false;
  const callbacks = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = { chatId: 'chat', chat: [{ mes: input.cleanedProse, name: '林' }, { mes: '抽屉在哪？', is_user: true }], chatMetadata: {}, extensionSettings: { memograph: settings }, setExtensionPrompt: vi.fn(), eventSource: { on: (name, callback) => { callbacks.set(name, callback); }, off: name => { callbacks.delete(name); } } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const storage = new GraphStorage();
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
  it('keeps edited memory valid until manual re-extraction and isolates inactive swipes', async () => {
    const { controller, context, storage, callbacks } = fixture();
    await controller.ready; await controller.extractFloor(0);
    context.chat![0].mes = '修改后的新正文';
    callbacks.get('MESSAGE_EDITED')!(0);
    await controller.runRecallPreview();
    expect(controller.getState().chronicle[0].status).toBe('ok');
    expect(controller.getState().chronicle[0].previewText).toBe('修改后的新正文');
    expect(controller.getState().projectedGraph!.events.size).toBe(1);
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

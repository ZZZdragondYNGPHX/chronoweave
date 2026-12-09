import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { projectGraph } from '../src/core/ledger';
import { recall, prepareRecallCandidates } from '../src/core/recall';
import { decideRecallSelection, selectDecisionCandidates } from '../src/core/recallDecider';
import { EmbeddingClient, LlmClient } from '../src/core/llmClient';
import { Extractor, createFloorDelta } from '../src/core/extractor';
import { GraphStorage } from '../src/core/storage';
import { DevLogger } from '../src/core/devLogger';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createDefaultSettings, createDefaultLlmPreset, createDefaultEmbeddingPreset } from '../src/types/settings';
import type { EventNode, ChapterSummaryNode } from '../src/types/graph';
import type { RecallRequest, RecallDecisionResult } from '../src/types/recall';

const logger = new DevLogger({ debugLogging: true, mirrorToConsole: false, maxLogEntries: 100 });
const event = (id: string, floorId = 1): EventNode => ({ id, floorId, swipeId: 0, modality: 'FACT', atom: `铜钥匙 ${id}`, actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 });
const decision = (value: Partial<RecallDecisionResult> = {}): RecallDecisionResult => ({ skipFarRecall: false, selectedEventIds: [], selectedChapterIds: [], triggeredLoopIds: [], rationale: '保留关键事实', latencyMs: 4, ...value });
const request = (): RecallRequest => ({ queryText: '铜钥匙', recentTexts: ['打开门'], truncationPlan: { totalFloors: 6, sentFloorIds: [5], truncatedFloorIds: [1, 2, 3, 4], bridgeFloorIds: [4], farTruncatedFloorIds: [1, 2, 3], hiddenFloorIds: [], alwaysKeptFloor0: false }, budget: { ...createDefaultSettings().budget, totalTokens: 20000 } });
function fixture() {
  const graph = projectGraph('chat', [], []);
  graph.entities.set('lin', { id: 'lin', name: '林', kind: 'character', aliases: [], summary: '', firstFloor: 1, lastFloor: 4 });
  for (const e of [event('first'), event('second', 2), event('loop', 3), event('bridge', 4), event('sent', 5)]) graph.events.set(e.id, e);
  graph.events.get('loop')!.openLoop = { id: 'loop-info', description: '钥匙秘密', triggerCondition: '打开门', status: 'open' };
  graph.edges.set('gap', { id: 'gap', kind: 'UNAWARE_OF', fromId: 'lin', toId: 'loop', label: '不知道秘密', weight: 1, sourceFloor: 3, sourceSwipeId: 0, validFromFloor: 3 });
  return graph;
}
const chapter = (id: string): ChapterSummaryNode => ({ id, chatId: 'chat', floorStart: 1, floorEnd: 2, title: id, summary: '无关章节'.repeat(100), netStateChanges: ['a', 'b', 'c', 'd', 'e'], keyEntityIds: [], milestoneEventIds: [], status: 'ok', createdAt: 0, swipeSignature: '', sourceDeltaHash: '' });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Decision candidates and model boundary', () => {
  it('excludes bridge/sent floors, protects loops and gaps, clips payloads and bounds candidate count', () => {
    const graph = fixture();
    graph.events.get('loop')!.atom = '字'.repeat(220);
    for (let i = 0; i < 60; i++) graph.events.set(`extra-${i}`, event(`extra-${i}`));
    const req = { ...request(), activeEntityAnchors: [{ entityId: 'lin', weight: 1 }] };
    const pool = selectDecisionCandidates(graph, req, undefined, 10);
    expect(pool.events).toHaveLength(10);
    expect(pool.events[0]).toMatchObject({ id: 'loop', atom: '字'.repeat(180), openLoop: { triggerCondition: '打开门' }, epistemicHint: expect.stringContaining('UNAWARE_OF') });
    expect(pool.events.map(e => e.id)).not.toContain('bridge');
    expect(pool.events.map(e => e.id)).not.toContain('sent');
    expect(selectDecisionCandidates(graph, req, undefined, 100).events).toHaveLength(48);
    expect(selectDecisionCandidates(graph, req, undefined, 1).events).toHaveLength(10);
    const ranked = selectDecisionCandidates(graph, { ...request(), rerankScores: new Map([['extra-59', 1]]) });
    expect(ranked.events[0].id).toBe('extra-59');
    const chapters = selectDecisionCandidates(graph, { ...req, chapters: [chapter('arc')] }).chapters;
    expect(chapters[0]).toMatchObject({ id: 'arc', floorRange: [1, 2], netStateChanges: ['a', 'b', 'c', 'd'] });
    expect(chapters[0].summary.length).toBe(160);
  });
  it('filters hallucinations, deduplicates without reordering, and retains separately triggered loops', async () => {
    const llm = new LlmClient();
    const complete = vi.spyOn(llm, 'complete').mockResolvedValue(JSON.stringify({ skipFarRecall: true, selectedEventIds: ['second', 'ghost', 'first', 'second'], selectedChapterIds: ['arc', 'ghost'], triggeredLoopIds: ['loop', 'first', 'ghost'], rationale: '字'.repeat(90) }));
    try {
      const abort = new AbortController();
      const result = await decideRecallSelection(llm, createDefaultLlmPreset(), { queryText: '开门', recentTexts: [], candidates: selectDecisionCandidates(fixture(), { ...request(), chapters: [chapter('arc')] }) }, abort.signal, logger);
      expect(result).toMatchObject({ selectedEventIds: ['second', 'first'], selectedChapterIds: ['arc'], triggeredLoopIds: ['loop'], skipFarRecall: false, rationale: '字'.repeat(80) });
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(complete.mock.calls[0][2]).toBe(abort.signal);
    } finally { llm.dispose(); }
  });
  it.each([
    'invalid json',
    '{}',
    '{"skipFarRecall":"false"}',
    '[{"skipFarRecall":true},{"skipFarRecall":false}]',
    '裁决结果：[{"skipFarRecall":true}]',
    '{"skipFarRecall":true} {"skipFarRecall":false}',
    '{"skipFarRecall":true} false',
    'null {"skipFarRecall":true}',
    '{"selectedEventIds":12}',
    '{"triggeredLoopIds":[1]}',
    '{"selectedChapterIds":null}',
  ])('rejects malformed model output: %s', async raw => {
    const llm = new LlmClient(); vi.spyOn(llm, 'complete').mockResolvedValue(raw);
    try { await expect(decideRecallSelection(llm, createDefaultLlmPreset(), { queryText: '', recentTexts: [], candidates: { events: [], chapters: [] } }, undefined, logger)).rejects.toThrow(); }
    finally { llm.dispose(); }
  });
  it('accepts omitted arrays as empty and allows skipping only an empty validated selection', async () => {
    const llm = new LlmClient(); vi.spyOn(llm, 'complete').mockResolvedValue('{"skipFarRecall":true,"selectedEventIds":["ghost"]}');
    try { expect(await decideRecallSelection(llm, createDefaultLlmPreset(), { queryText: '', recentTexts: [], candidates: { events: [], chapters: [] } }, undefined, logger)).toMatchObject({ skipFarRecall: true, selectedEventIds: [], rationale: '' }); }
    finally { llm.dispose(); }
  });
});

describe('Decision recall fusion', () => {
  it('puts triggered loops first, records ranks and excludes unselected noise and unaligned spans', () => {
    const graph = fixture();
    for (const [id, floorId] of [['aligned', 2], ['noise', 1]] as const) graph.spans.set(id, { id, floorId, swipeId: 0, role: 'assistant', speaker: '', text: `铜钥匙${id}`, entityIds: [], eventIds: [] });
    const req = { ...request(), decisionResult: decision({ selectedEventIds: ['second', 'loop'], triggeredLoopIds: ['loop'] }), rerankScores: new Map([['second', 0], ['loop', 0], ['first', 1]]) };
    const prepared = prepareRecallCandidates(graph, req);
    const before = [...prepared.protectedEvents];
    const result = recall(graph, req, logger, prepared);
    expect(result.activatedEventIds).toEqual(expect.arrayContaining(['bridge', 'loop', 'second']));
    expect(result.activatedEventIds).not.toContain('first');
    expect(result.seedScores.filter(s => s.decisionRank).map(s => [s.nodeId, s.decisionRank])).toEqual([['loop', 1], ['second', 2]]);
    expect(result.activatedSpanIds).toContain('aligned');
    expect(result.activatedSpanIds).not.toContain('noise');
    expect(result).toMatchObject({ usedDecision: true, decisionLatencyMs: 4, decisionSkippedFar: false });
    expect([...prepared.protectedEvents]).toEqual(before);
  });
  it('skips only far recall, preserves bridge events/entities/state and prevents far edge expansion', () => {
    const graph = fixture(); graph.events.get('bridge')!.actorIds = ['lin'];
    graph.edges.set('bridge-state', { id: 'bridge-state', kind: 'STATE', fromId: 'lin', toId: 'bridge', label: '持有钥匙', weight: 1, sourceFloor: 4, sourceSwipeId: 0, validFromFloor: 4 });
    graph.edges.set('cause', { id: 'cause', kind: 'CAUSES', fromId: 'first', toId: 'bridge', label: '原因', weight: 1, sourceFloor: 4, sourceSwipeId: 0, validFromFloor: 4 });
    const result = recall(graph, { ...request(), chapters: [chapter('arc')], activeEntityAnchors: [{ entityId: 'lin', weight: 1 }], decisionResult: decision({ skipFarRecall: true }), decisionAllowSkipRecall: true }, logger);
    expect(result).toMatchObject({ decisionSkippedFar: true, activatedEventIds: ['bridge'], activatedChapterIds: [], activatedSpanIds: [], activatedEntityIds: ['lin'], activatedEdgeIds: ['bridge-state'] });
    expect(result.wireText).toContain('@BRIDGE');
  });
  it('falls back on empty selection and ignores skipping without opt-in or with valid selections', () => {
    const graph = fixture(); const req = request();
    const baseline = recall(graph, req, logger);
    for (const skipFarRecall of [true, false]) expect(recall(graph, { ...req, decisionResult: decision({ skipFarRecall }) }, logger).activatedEventIds).toEqual(baseline.activatedEventIds);
    expect(recall(graph, { ...req, decisionAllowSkipRecall: true, decisionResult: decision({ skipFarRecall: true, selectedEventIds: ['second'] }) }, logger).activatedEventIds).toContain('second');
  });
  it('respects chapter-only selection and chapter order and omits chapters for event-only selection', () => {
    const graph = fixture(); graph.edges.clear();
    const req = { ...request(), chapters: ['a', 'b', 'c', 'd'].map(chapter) };
    const result = recall(graph, { ...req, decisionResult: decision({ selectedChapterIds: ['d', 'b', 'a', 'c'] }) }, logger);
    expect(result.activatedChapterIds).toEqual(['d', 'b', 'a']);
    expect(result.activatedEventIds).toEqual(['bridge']);
    expect(recall(graph, { ...req, decisionResult: decision({ selectedEventIds: ['second'] }) }, logger).activatedChapterIds).toEqual([]);
  });
  it('does not let bridge causal edges pull back dropped far events or displace triggered loops', () => {
    const graph = fixture();
    graph.edges.set('dropped-cause', { id: 'dropped-cause', kind: 'CAUSES', fromId: 'first', toId: 'bridge', label: '因果', weight: 1, sourceFloor: 4, sourceSwipeId: 0, validFromFloor: 4 });
    const req = { ...request(), decisionResult: decision({ selectedEventIds: ['loop'], triggeredLoopIds: ['loop'] }) };
    const result = recall(graph, req, logger);
    expect(result.activatedEventIds).toContain('loop');
    expect(result.activatedEventIds).toContain('bridge');
    expect(result.activatedEventIds).not.toContain('first');
  });
  it('excludes far entity-to-entity STATE edges when skipFarRecall is active', () => {
    const graph = fixture();
    graph.entities.set('b', { id: 'b', name: '乙', kind: 'character', aliases: [], summary: '', firstFloor: 1, lastFloor: 2 });
    graph.entities.set('c', { id: 'c', name: '丙', kind: 'character', aliases: [], summary: '', firstFloor: 1, lastFloor: 2 });
    graph.events.get('bridge')!.actorIds = ['lin'];
    graph.edges.set('far-st-1', { id: 'far-st-1', kind: 'STATE', fromId: 'lin', toId: 'b', label: '旧盟友', weight: 1, sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, invalidAtFloor: 3 });
    graph.edges.set('far-st-2', { id: 'far-st-2', kind: 'STATE', fromId: 'b', toId: 'c', label: '旧部属', weight: 1, sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2 });
    const result = recall(graph, { ...request(), decisionResult: decision({ skipFarRecall: true }), decisionAllowSkipRecall: true }, logger);
    expect(result.activatedEdgeIds).not.toContain('far-st-1');
    expect(result.activatedEdgeIds).not.toContain('far-st-2');
    expect(result.activatedEntityIds).toEqual(['lin']);
  });
  it('excludes spans explicitly bound to unselected events on the same floor', () => {
    const graph = fixture();
    graph.events.set('omitted-same-floor', event('omitted-same-floor', 2));
    graph.spans.set('omitted-span', { id: 'omitted-span', floorId: 2, swipeId: 0, role: 'assistant', speaker: '林', text: '被淘汰事件原句', entityIds: [], eventIds: ['omitted-same-floor'] });
    graph.spans.set('chosen-span', { id: 'chosen-span', floorId: 2, swipeId: 0, role: 'assistant', speaker: '林', text: '入选事件原句', entityIds: [], eventIds: ['second'] });
    const result = recall(graph, { ...request(), decisionResult: decision({ selectedEventIds: ['second'] }), rerankScores: new Map([['omitted-span', 0], ['chosen-span', 0]]) }, logger);
    expect(result.activatedSpanIds).toContain('chosen-span');
    expect(result.activatedSpanIds).not.toContain('omitted-span');
    expect(result.wireText).not.toContain('被淘汰事件原句');
  });
});

async function runtimeFixture() {
  const saved = createDefaultSettings(); saved.developer.mirrorToConsole = false;
  saved.truncation = { ...saved.truncation, mode: 'interceptor', keepRecentFloors: 2, alwaysKeepFloor0: false };
  saved.budget.bridgeMaxFloors = 1;
  saved.llmPresets = [createDefaultLlmPreset()]; saved.activeExtractPresetId = saved.llmPresets[0].id;
  saved.retrieval.decisionEnabled = true;
  const events = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = { chatId: 'room', chat: [0, 1, 2, 3].map(i => ({ mes: '铜钥匙开门', name: '林', is_user: i === 3 })), chatMetadata: {}, extensionSettings: { memograph: saved }, setExtensionPrompt: vi.fn(), saveSettingsDebounced: vi.fn(), eventSource: { on: (event: string, listener: (...args: unknown[]) => void) => { events.set(event, listener); }, removeListener: vi.fn() } };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const idb = new IDBFactory();
  const host = new HostBridge(), storage = new GraphStorage('decision-runtime', idb), llm = new LlmClient(), extractor = new Extractor(), embeddings = new EmbeddingClient();
  vi.spyOn(extractor, 'extract').mockImplementation(async input => createFloorDelta(input, JSON.stringify({ entities: [], events: [{ id: 'ev', modality: 'FACT', atom: '铜钥匙开门', actorIds: [], targetIds: [], verbatimQuotes: [], salience: 1 }], edges: [] }), undefined, logger));
  const complete = vi.spyOn(llm, 'complete').mockImplementation(async (_preset, messages) => {
    const input = JSON.parse(messages[1].content);
    return JSON.stringify(decision({ selectedEventIds: [input.candidates.events[0].id] }));
  });
  const controller = new MemoGraphRuntimeController(host, storage, { llm, extractor, embeddings });
  await controller.ready; for (const floor of [0, 1, 2]) await controller.extractFloor(floor);
  return { controller, complete, embeddings, context, events, host, idb, storage, finish: async () => { controller.dispose(); await storage.close(); } };
}
async function pendingGeneration(stage: 'embedding' | 'decision') {
  const f = await runtimeFixture();
  const delta = (await f.storage.getDeltas(f.host.chatId!))[0];
  delta.upsertEvents[0].embedding = [1, 0];
  await f.storage.saveDelta(delta);
  const preset = createDefaultEmbeddingPreset();
  await f.controller.updateSettings(s => ({ ...s, embeddingPresets: [preset], activeEmbeddingPresetId: preset.id }));
  let entered!: () => void, release!: () => void, signal!: AbortSignal;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pause = async (pendingSignal?: AbortSignal) => {
    signal = pendingSignal!; entered(); await gate; signal.throwIfAborted();
  };
  const embed = vi.spyOn(f.embeddings, 'embed').mockResolvedValue([[1, 0]]);
  if (stage === 'embedding') embed.mockImplementationOnce(async (_preset, _texts, pendingSignal) => {
    await pause(pendingSignal); return [[1, 0]];
  });
  else {
    const complete = f.complete.getMockImplementation()!;
    f.complete.mockImplementationOnce(async (...args) => { await pause(args[2]); return complete(...args); });
  }
  const generation = f.controller.generateInterceptor(structuredClone(f.context.chat!));
  await started;
  return { ...f, embed, generation, release, signal };
}
describe('Decision controller integration', () => {
  it.each(['embedding', 'decision'] as const)('shares the generation snapshot with a default preview while waiting for %s', async stage => {
    const f = await pendingGeneration(stage);
    try {
      const memory = vi.spyOn(f.host, 'setMemoryPrompt'), save = vi.spyOn(f.storage, 'saveRecall');
      const preview = f.controller.runRecallPreview();
      await Promise.resolve();
      expect(f.signal.aborted).toBe(false);
      expect(f.embed).toHaveBeenCalledOnce();
      expect(f.complete).toHaveBeenCalledTimes(stage === 'decision' ? 1 : 0);
      expect(memory).not.toHaveBeenCalled();
      f.release(); await f.generation;
      const snapshot = await preview;
      expect(snapshot).toBe(f.controller.getState().lastRecall);
      expect(snapshot).toMatchObject({ usedDecision: true, wireText: expect.stringContaining('铜钥匙') });
      expect(f.embed).toHaveBeenCalledOnce(); expect(f.complete).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledOnce(); expect(save.mock.calls[0][0]).toBe(snapshot);
      expect(memory).toHaveBeenCalledExactlyOnceWith(snapshot!.wireText, f.controller.getState().settings);
    } finally { f.release(); await f.generation; await f.finish(); }
  });
  it.each(['embedding', 'decision'] as const)('runs a custom preview independently while generation waits for %s', async stage => {
    const f = await pendingGeneration(stage);
    try {
      const memory = vi.spyOn(f.host, 'setMemoryPrompt');
      const preview = await f.controller.runRecallPreview('自定义查询');
      expect(preview).toMatchObject({ queryText: '自定义查询', usedDecision: true });
      const previewSignal = f.embed.mock.calls[1][2]!;
      expect(previewSignal).not.toBe(f.signal);
      expect(previewSignal.aborted).toBe(false); expect(f.signal.aborted).toBe(false);
      expect(memory).not.toHaveBeenCalled();
      f.release(); await f.generation;
      const snapshot = f.controller.getState().lastRecall!;
      expect(snapshot).toMatchObject({ queryText: '铜钥匙开门', usedDecision: true, wireText: expect.stringContaining('铜钥匙') });
      expect(memory).toHaveBeenCalledExactlyOnceWith(snapshot.wireText, f.controller.getState().settings);
      expect(f.embed).toHaveBeenCalledTimes(2); expect(f.complete).toHaveBeenCalledTimes(2);
      expect(f.signal.aborted).toBe(false); expect(previewSignal.aborted).toBe(false);
    } finally { f.release(); await f.generation; await f.finish(); }
  });
  it.each([
    ['embedding', 'preview'], ['decision', 'preview'], ['embedding', 'CHAT_CHANGED'], ['decision', 'CHAT_CHANGED'],
  ] as const)('cancels a preview waiting for generation at %s immediately on %s', async (stage, replacement) => {
    const f = await pendingGeneration(stage);
    try {
      const memory = vi.spyOn(f.host, 'setMemoryPrompt');
      const preview = f.controller.runRecallPreview();
      await Promise.resolve();
      const removeListener = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
      const nextPreview = replacement === 'preview' ? f.controller.runRecallPreview('新查询') : null;
      if (replacement === 'CHAT_CHANGED') { f.context.chatId = 'other-room'; f.events.get('CHAT_CHANGED')!(); }
      // Generation stays behind its gate until after the waiting preview returns.
      await expect(preview).resolves.toBeNull();
      expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(f.signal.aborted).toBe(replacement === 'CHAT_CHANGED');
      if (nextPreview) await expect(nextPreview).resolves.toMatchObject({ queryText: '新查询', usedDecision: true });
      f.release(); await f.generation;
      if (replacement === 'preview') {
        const snapshot = f.controller.getState().lastRecall!;
        expect(snapshot).toMatchObject({ queryText: '铜钥匙开门', usedDecision: true });
        expect(memory).toHaveBeenCalledExactlyOnceWith(snapshot.wireText, f.controller.getState().settings);
        expect(f.embed).toHaveBeenCalledTimes(2); expect(f.complete).toHaveBeenCalledTimes(2);
      } else expect(memory.mock.calls.every(([text]) => text === '')).toBe(true);
    } finally { f.release(); await f.generation; await f.finish(); }
  });
  it.each([false, true])('shares generation from its refresh phase and settles the preview on refresh failure: %s', async fails => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const error = new Error('generation refresh failed');
    try {
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      const reads = vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async (...args) => {
        entered(); await gate;
        if (fails) throw error;
        return getDeltas(...args);
      });
      const generation = f.controller.generateInterceptor(structuredClone(f.context.chat!));
      const assertion = fails ? expect(generation).rejects.toBe(error) : expect(generation).resolves.toBeUndefined();
      await started;
      const preview = f.controller.runRecallPreview();
      await Promise.resolve();
      expect(reads).toHaveBeenCalledOnce();
      release(); await assertion;
      const snapshot = await preview;
      if (fails) expect(snapshot).toBeNull();
      else expect(snapshot).toBe(f.controller.getState().lastRecall);
      expect(f.complete).toHaveBeenCalledTimes(fails ? 0 : 1);
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'error')).toEqual([]);
    } finally { release(); await f.finish(); }
  });
  it('shares the generation refresh and snapshot when opening the xray workbench before previewing', async () => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let pending: Promise<unknown> | undefined;
    try {
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      const reads = vi.spyOn(f.storage, 'getDeltas')
        .mockRejectedValue(new Error('competing workbench refresh failed'))
        .mockImplementationOnce(async (...args) => { entered(); await gate; return getDeltas(...args); });
      const generation = f.controller.generateInterceptor(structuredClone(f.context.chat!));
      await started;
      const memory = vi.spyOn(f.host, 'setMemoryPrompt');
      f.controller.openWorkbench('xray');
      const preview = f.controller.runRecallPreview();
      const results = Promise.allSettled([generation, preview]);
      pending = results;
      await Promise.resolve();
      expect(reads).toHaveBeenCalledOnce();
      release();
      expect(await results).toMatchObject([
        { status: 'fulfilled', value: undefined },
        { status: 'fulfilled', value: { usedDecision: true, wireText: expect.stringContaining('铜钥匙') } },
      ]);
      const snapshot = await preview;
      expect(snapshot).toBe(f.controller.getState().lastRecall);
      expect(reads).toHaveBeenCalledOnce();
      expect(f.complete).toHaveBeenCalledOnce();
      expect(memory).toHaveBeenCalledExactlyOnceWith(snapshot!.wireText, f.controller.getState().settings);
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'error')).toEqual([]);
    } finally { release(); await pending; await f.finish(); }
  });
  it('reuses the generation refresh for a custom preview without competing reads or skipped memory injection', async () => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let pending: Promise<unknown> | undefined;
    try {
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      const reads = vi.spyOn(f.storage, 'getDeltas')
        .mockRejectedValue(new Error('competing preview refresh failed'))
        .mockImplementationOnce(async (...args) => { entered(); await gate; return getDeltas(...args); });
      const generation = f.controller.generateInterceptor(structuredClone(f.context.chat!));
      await started;
      const memory = vi.spyOn(f.host, 'setMemoryPrompt');
      const preview = f.controller.runRecallPreview('自定义查询');
      const results = Promise.allSettled([generation, preview]);
      pending = results;
      await Promise.resolve();
      expect(reads).toHaveBeenCalledOnce();
      release();
      expect(await results).toMatchObject([
        { status: 'fulfilled', value: undefined },
        { status: 'fulfilled', value: { queryText: '自定义查询', usedDecision: true } },
      ]);
      expect(reads).toHaveBeenCalledOnce();
      expect(f.complete).toHaveBeenCalledTimes(2);
      expect(f.complete.mock.calls.map(([, messages]) => JSON.parse(messages[1].content).queryText).sort()).toEqual(['自定义查询', '铜钥匙开门'].sort());
      expect(memory).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('铜钥匙'), f.controller.getState().settings);
    } finally { release(); await pending; await f.finish(); }
  });
  it.each(['preview', 'CHAT_CHANGED'] as const)('cancels a custom preview waiting for the generation refresh immediately on %s', async replacement => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let generation: Promise<void> | undefined, nextPreview: ReturnType<typeof f.controller.runRecallPreview> | undefined;
    try {
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      const reads = vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async (...args) => { entered(); await gate; return getDeltas(...args); });
      generation = f.controller.generateInterceptor(structuredClone(f.context.chat!));
      await started;
      const preview = f.controller.runRecallPreview('自定义查询');
      await Promise.resolve();
      const removeListener = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
      if (replacement === 'preview') nextPreview = f.controller.runRecallPreview();
      else { f.context.chatId = 'other-room'; f.events.get('CHAT_CHANGED')!(); }
      await expect(preview).resolves.toBeNull();
      expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
      if (replacement === 'preview') expect(reads).toHaveBeenCalledOnce();
      release(); await generation;
      if (nextPreview) await expect(nextPreview).resolves.toMatchObject({ queryText: '铜钥匙开门', usedDecision: true });
    } finally { release(); await generation; await nextPreview; await f.finish(); }
  });
  it.each(['interceptor', 'disabled'] as const)('cancels generation during its initial refresh when MESSAGE_SENT appends a message in %s mode', async mode => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let pending: Promise<unknown> | undefined;
    try {
      if (mode === 'disabled') await f.controller.updateSettings(s => ({ ...s, truncation: { ...s.truncation, mode } }));
      const getDeltas = f.storage.getDeltas.bind(f.storage);
      vi.spyOn(f.storage, 'getDeltas').mockImplementationOnce(async (...args) => { entered(); await gate; return getDeltas(...args); });
      const memory = vi.spyOn(f.host, 'setMemoryPrompt'), save = vi.spyOn(f.storage, 'saveRecall');
      const chatCopy = structuredClone(f.context.chat!), originalCopy = structuredClone(chatCopy);
      const generation = f.controller.generateInterceptor(chatCopy);
      const result = Promise.allSettled([generation]);
      pending = result;
      await started;
      const generationAbort = f.controller['recallLanes'].generation.abort;
      const activeGeneration = f.controller['activeGeneration']!;
      const preview = f.controller.runRecallPreview();
      await Promise.resolve();
      f.context.chat!.push({ mes: '消息 B：改查银锁', name: '林', is_user: true });
      f.events.get('MESSAGE_SENT')!(f.context.chat!.length - 1);
      expect(generationAbort?.signal.aborted).toBe(true);
      expect(f.controller['activeGeneration']).toBeUndefined();
      await expect(activeGeneration.promise).resolves.toBeNull();
      await expect(preview).resolves.toBeNull();
      release();
      expect(await result).toEqual([{ status: 'fulfilled', value: undefined }]);
      expect(chatCopy).toEqual(originalCopy);
      expect(f.complete).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
      expect(memory.mock.calls.every(([text]) => text === '')).toBe(true);
      expect(f.controller.getState().lastRecall).toBeNull();
      expect(f.controller.getState().toasts.filter(toast => toast.level === 'error')).toEqual([]);
    } finally { release(); await pending; await f.finish(); }
  });
  it('runs decision with fallback preset, stores metadata and gracefully falls back on errors', async () => {
    const f = await runtimeFixture();
    try {
      expect(await f.controller.runRecallPreview()).toMatchObject({ usedDecision: true, decisionRationale: '保留关键事实' });
      expect(f.complete).toHaveBeenCalledOnce();
      expect(f.complete.mock.calls[0][0].id).toBe(createDefaultLlmPreset().id);
      f.complete.mockRejectedValueOnce(new Error('decision failure'));
      expect(await f.controller.runRecallPreview()).toMatchObject({ usedDecision: false, wireText: expect.stringContaining('铜钥匙') });
      expect(f.controller.getState().toasts.some(t => t.level === 'warning' && t.message.includes('Recall Decision'))).toBe(true);
    } finally { await f.finish(); }
  });
  it('normalizes updates and cleans the decision preset on deletion', async () => {
    const f = await runtimeFixture();
    try {
      for (const [input, expected] of [[2, 10], [100, 48], [20.9, 20], [NaN, 30]] as const) {
        await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, decisionMaxCandidates: input, decisionPresetId: '', decisionAllowSkipRecall: undefined as unknown as boolean } }));
        expect(f.controller.getState().settings.retrieval).toMatchObject({ decisionMaxCandidates: expected, decisionPresetId: null, decisionAllowSkipRecall: false });
      }
      await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, decisionPresetId: createDefaultLlmPreset().id } }));
      await f.controller.deleteLlmPreset(createDefaultLlmPreset().id);
      expect(f.controller.getState().settings.retrieval.decisionPresetId).toBeNull();
    } finally { await f.finish(); }
  });
  it.each(['cancel', 'chat-switch', 'message-appended', 'in-place-mes-edit', 'non-last-replaced-during-save'] as const)('discards a late decision after %s without persisting the recall', async mode => {
    const f = await runtimeFixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let signal: AbortSignal | undefined;
    let saveSignal: AbortSignal | undefined;
    try {
      if (mode === 'non-last-replaced-during-save') {
        const origSave = f.storage.saveRecall.bind(f.storage);
        vi.spyOn(f.storage, 'saveRecall').mockImplementationOnce(async (snap, pendingSignal) => {
          saveSignal = pendingSignal;
          entered();
          await gate;
          if (pendingSignal?.aborted) throw new DOMException('已取消', 'AbortError');
          return origSave(snap, pendingSignal);
        });
      } else {
        f.complete.mockImplementationOnce(async (_preset, messages, pendingSignal) => { signal = pendingSignal; entered(); await gate; return JSON.stringify(decision({ selectedEventIds: [JSON.parse(messages[1].content).candidates.events[0].id] })); });
      }
      const save = mode === 'non-last-replaced-during-save' ? null : vi.spyOn(f.storage, 'saveRecall');
      const pending = f.controller.runRecallPreview(); await started;
      if (mode === 'cancel') await f.controller.updateSettings(s => ({ ...s, retrieval: { ...s.retrieval, decisionEnabled: false } }));
      else if (mode === 'chat-switch') f.context.chatId = 'other-room';
      else if (mode === 'message-appended') {
        f.context.chat!.push({ mes: '新追加消息', name: '林', is_user: true });
        f.events.get('MESSAGE_SENT')?.(f.context.chat!.length - 1);
      } else if (mode === 'in-place-mes-edit') {
        f.context.chat!.at(-1)!.mes = '原地修改的新查询';
        f.events.get('MESSAGE_SENT')?.(f.context.chat!.length - 1);
      } else {
        f.context.chat![1] = { mes: '替换的非末条消息', name: '林', is_user: false };
        f.events.get('MESSAGE_RECEIVED')?.(1);
      }
      release();
      expect(await pending).toBeNull();
      if (save) expect(save).not.toHaveBeenCalled();
      if (mode === 'cancel' || mode === 'message-appended' || mode === 'in-place-mes-edit') expect(signal?.aborted).toBe(true);
      if (mode === 'non-last-replaced-during-save') {
        expect(saveSignal?.aborted).toBe(true);
        expect(await f.storage.getLatestRecall(f.host.chatId!)).toBeNull();
      }
    } finally { release(); await f.finish(); }
  });
  it('aborts or rolls back real saveRecall and restores evicted snapshots when chat mutates post-commit', async () => {
    const f = await runtimeFixture();
    try {
      const chatId = f.host.chatId!;
      const seedSnap = (id: string, timestamp: number) => ({
        id, timestamp, chatId, queryText: id, usedEmbedding: false,
        truncationPlan: f.controller.getState().truncationPlan!,
        seedScores: [], activatedEntityIds: [], activatedEventIds: [], activatedEdgeIds: [], activatedSpanIds: [], bridgeEventIds: [], highlightedPaths: [], wireText: id, humanReadableSummary: id,
        tokenUsage: { totalBudget: 1000, totalUsed: 0, bridgeUsed: 0, graphUsed: 0, quoteUsed: 0, headerUsed: 0 },
      });
      await f.storage.saveRecall(seedSnap('r1', 1000));
      await f.storage.saveRecall(seedSnap('r2', 2000));
      await f.storage.saveRecall(seedSnap('r3', 3000));
      const origSave = f.storage.saveRecall.bind(f.storage);
      vi.spyOn(f.storage, 'saveRecall').mockImplementationOnce(async (snap, signal, shouldAbort) => {
        const evicted = await origSave(snap, signal, shouldAbort);
        // Simulate mutation occurring right after commit before controller resumes.
        f.context.chat![1] = { mes: '提交后替换的消息', name: '林', is_user: false };
        return evicted;
      });
      expect(await f.controller.runRecallPreview()).toBeNull();
      const latest = await f.storage.getLatestRecall(chatId);
      expect(latest?.id).toBe('r3');
      // Verify r1 was also restored (all 3 prior snapshots intact).
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = f.idb.open('decision-runtime');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const tx = db.transaction('recalls', 'readonly');
      const all = await new Promise<Array<{ id: string }>>((resolve, reject) => {
        const req = tx.objectStore('recalls').index('chatId').getAll(chatId);
        req.onsuccess = () => resolve(req.result as Array<{ id: string }>);
        req.onerror = () => reject(req.error);
      });
      db.close();
      expect(all.map(r => r.id).sort()).toEqual(['r1', 'r2', 'r3']);
    } finally { await f.finish(); }
  });
  it('treats string "false" in persisted retrieval flags as false', async () => {
    const f = await runtimeFixture();
    try {
      await f.controller.updateSettings(s => ({
        ...s,
        retrieval: { ...s.retrieval, decisionEnabled: 'false' as unknown as boolean, decisionAllowSkipRecall: 'false' as unknown as boolean },
      }));
      expect(f.controller.getState().settings.retrieval).toMatchObject({ decisionEnabled: false, decisionAllowSkipRecall: false });
    } finally { await f.finish(); }
  });
});

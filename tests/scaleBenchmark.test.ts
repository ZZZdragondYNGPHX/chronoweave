import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { selectEntitiesForContext, selectEntityContext, selectExtractionContext } from '../src/core/contextSelector';
import { buildExtractionPrompt, createFloorDelta, type ExtractionInput } from '../src/core/extractor';
import { captureLockedSnapshot, projectGraph } from '../src/core/ledger';
import { planRecallQueries } from '../src/core/queryPlanner';
import { prepareRecallCandidates, recall, selectRerankCandidates } from '../src/core/recall';
import { cosineSimilarity } from '../src/core/bm25';
import { BM25FIndex } from '../src/core/bm25f';
import * as ppr from '../src/core/ppr';
import * as retrievalIndex from '../src/core/retrievalIndex';
import * as epistemic from '../src/core/epistemic';
import { MvuObserver } from '../src/st/mvuObserver';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { estimateTokens } from '../src/core/wireEncoder';
import { EmbeddingClient, LlmClient, RerankClient } from '../src/core/llmClient';
import { DevLogger } from '../src/core/devLogger';
import { hashText } from '../src/core/hash';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createEmptyManualOverrides, type EntityNode, type EventNode, type FloorDelta } from '../src/types/graph';
import { createDefaultEmbeddingPreset, createDefaultLlmPreset, createDefaultRerankPreset, createDefaultSettings } from '../src/types/settings';
import type { RecallSnapshot } from '../src/types/recall';

const chatId = 'alice::chat::scale';
const logger = new DevLogger({ debugLogging: false, mirrorToConsole: false, maxLogEntries: 10 });
const entity = (id: number): EntityNode => ({ id: `p${id}`, name: `人物${id}`, aliases: [`Alias${id}`], kind: 'character', summary: id === 0 ? '早期主角' : '配角', firstFloor: id, lastFloor: id });
const paths = Array.from({ length: 1000 }, (_, floorId) => ({ floorId, swipeId: 0 }));
function dataset(): FloorDelta[] {
  return paths.map(({ floorId }) => ({
    key: `${chatId}::${floorId}::0`, chatId, floorId, swipeId: 0, inputHash: '', proseHash: hashText('正文'), mvuHash: '', extractedAt: floorId, status: 'ok',
    upsertEntities: floorId < 250 ? [entity(floorId)] : [],
    upsertEvents: Array.from({ length: 3 }, (_, i) => ({
      id: `v${floorId}_${i}`, floorId, swipeId: 0, modality: 'FACT', actorIds: floorId === 1 && i === 0 ? ['p0', 'p1'] : ['p0'], targetIds: [], atom: floorId === 50 ? '远期陨石线索' : '继续旅程', verbatimQuotes: [], salience: 1,
      ...(i === 0 && (floorId === 1 || floorId % 29 === 0) ? { openLoop: { id: `l${floorId}`, description: '等待归还', triggerCondition: '重逢', status: 'open' as const } } : {}),
    })),
    upsertEdges: Array.from({ length: 5 }, (_, i) => ({
      id: `g${floorId}_${i}`, kind: floorId === 1 && i === 4 ? 'STATE' : 'CAUSES', fromId: `p${floorId % 250}`, toId: floorId === 500 && i === 4 ? 'v10_0' : `v${floorId}_${i % 3}`, label: '关联', validFromFloor: floorId, sourceFloor: floorId, sourceSwipeId: 0, weight: 1,
      ...(i < 3 ? { invalidAtFloor: floorId + 1 } : {}),
    })),
    invalidateEdgeIds: [], resolveLoopIds: [],
    evidenceSpans: Array.from({ length: 4 }, (_, i) => ({ id: `s${floorId}_${i}`, floorId, swipeId: 0, role: 'assistant', speaker: '旁白', text: '继续旅程', entityIds: ['p0'], eventIds: [`v${floorId}_${i % 3}`] })),
  }));
}
function extractionInput(deltas = dataset()): ExtractionInput {
  return { chatId, floorId: 1000, swipeId: 0, cleanedProse: 'ALIAS1带回远期陨石线索', pairedUserMessage: { floorId: 999, speaker: '玩家', cleanedProse: '与人物2重逢' }, previousProse: ['人物3赶来', '继续旅程'], graph: projectGraph(chatId, paths, deltas), mvuSnapshot: null, role: 'assistant', speaker: '旁白' };
}
const budget = { ...createDefaultSettings().budget, totalTokens: 2000 };
function snapshot(graph = extractionInput().graph): RecallSnapshot {
  return recall(graph, { queryText: '主角 旅程', recentTexts: [], truncationPlan: { totalFloors: 1000, sentFloorIds: [999], truncatedFloorIds: paths.slice(0, -1).map(path => path.floorId), bridgeFloorIds: [998], farTruncatedFloorIds: paths.slice(0, -2).map(path => path.floorId), hiddenFloorIds: [], alwaysKeptFloor0: false }, budget }, logger);
}
function deltaAt(floorId: number, swipeId = 0): FloorDelta {
  return { key: `${chatId}::${floorId}::${swipeId}`, chatId, floorId, swipeId, inputHash: '', proseHash: hashText('正文'), mvuHash: '', extractedAt: floorId, status: 'ok', upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [], invalidateEdgeIds: [], resolveLoopIds: [] };
}
function openLoop(id: string, floorId: number, actorIds: string[], atom = '等待兑现承诺'): EventNode {
  return { id, floorId, swipeId: 0, modality: 'FACT', actorIds, targetIds: [], atom, verbatimQuotes: [], salience: 1, openLoop: { id: `loop-${id}`, description: '等待兑现', triggerCondition: '重逢', status: 'open' } };
}
async function runtimeFixture(deltas: FloorDelta[], count = 60) {
  const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false;
  const events = new Map<string, (...args: unknown[]) => void>();
  const context: StContext = { eventSource: { on: (name, callback) => { events.set(name, callback); }, off: name => { events.delete(name); } }, currentUser: { handle: 'alice' }, chatId: 'scale', chat: Array.from({ length: count }, () => ({ mes: '正文' })), extensionSettings: { memograph: settings }, chatMetadata: {} };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const storage = new GraphStorage('scale-regressions', new IDBFactory());
  const host = new HostBridge();
  const controller = new MemoGraphRuntimeController(host, storage);
  await controller.ready;
  await storage.saveDeltas(deltas);
  controller['deltas'] = deltas;
  return { context, storage, controller, host, events };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('M1 thousand-floor benchmark', () => {
  it('selects literal aliases, recent mentions, BM25 matches and frequent residents in that order', () => {
    const graph = projectGraph(chatId, [{ floorId: 100, swipeId: 0 }], []);
    for (let i = 0; i < 6; i++) graph.entities.set(`p${i}`, entity(i));
    graph.entities.get('p2')!.summary = 'meteor expedition';
    graph.events.set('recent', { id: 'recent', floorId: 100, swipeId: 0, modality: 'FACT', actorIds: ['p5'], targetIds: [], atom: '抵达', verbatimQuotes: [], salience: 1 });
    for (let i = 0; i < 20; i++) graph.events.set(`old${i}`, { id: `old${i}`, floorId: 10, swipeId: 0, modality: 'FACT', actorIds: ['p0'], targetIds: [], atom: '旅程', verbatimQuotes: [], salience: 1 });
    expect(selectEntitiesForContext(graph, ['ALIAS1 meteor'], { maxEntities: 4 }).map(entity => entity.id)).toEqual(['p1', 'p5', 'p2', 'p0']);
    const { entityWeights } = selectEntityContext(graph, ['ALIAS1 meteor'], { maxEntities: 4 });
    expect([entityWeights.get('p1'), entityWeights.get('p5'), entityWeights.get('p2'), entityWeights.get('p0')]).toEqual([100, 10, 5, 1]);
    expect(selectEntitiesForContext(graph, [], { maxEntities: 0 })).toEqual([]);
    expect(selectEntitiesForContext(graph, [], { recentFloors: 0, maxEntities: 1 })[0].id).toBe('p0');
  });

  it('bounds extraction history counts while preserving priority context and full-graph validation', () => {
    const input = extractionInput();
    expect([input.graph.entities.size, input.graph.events.size, input.graph.edges.size, input.graph.spans.size]).toEqual([250, 3000, 5000, 4000]);
    const started = performance.now();
    const context = selectExtractionContext(input.graph, input);
    expect(context.entities.length).toBeLessThanOrEqual(100);
    expect(context.entities.map(entity => entity.id)).toEqual(expect.arrayContaining(['p249', 'p1', 'p2', 'p3']));
    expect(context.edges.length).toBeLessThanOrEqual(120);
    expect(context.edges.every(edge => edge.invalidAtFloor === undefined)).toBe(true);
    expect(context.edges.map(edge => edge.id)).toContain('g1_4');
    expect(context.events.length).toBeLessThanOrEqual(60);
    expect(context.events.filter(event => event.openLoop?.status === 'open')).toHaveLength(30);
    expect(context.events.map(event => event.id)).toEqual(expect.arrayContaining(['v1_0', 'v999_0', 'v50_0']));
    input.graph.timeline = { active: true, floorClocks: new Map(), milestones: [], currentClock: 'P2·D3·晨', currentAnchor: 'P2·D1=承平元年' };
    const prompt = buildExtractionPrompt(input);
    const tokens = estimateTokens(prompt.map(message => message.content).join(''));
    const payload = JSON.parse(prompt[1].content);
    expect(payload.entityRegistry.length).toBeLessThanOrEqual(100);
    expect(payload.openLoops.length).toBeLessThanOrEqual(30);
    expect(payload.existingEvents.length).toBeLessThanOrEqual(60);
    expect(payload.existingEdges.length).toBeLessThanOrEqual(120);
    expect(payload.entityRegistry.map((entity: EntityNode) => entity.id)).toEqual(expect.arrayContaining(['p1', 'p2']));
    expect(payload.storyClock).toEqual({ current: 'P2·D3·晨', anchor: 'P2·D1=承平元年' });
    expect(context.entityTiers.get('p3')).toBe(2);
    // Recent entities and state edges are tier 2; focused open loops retain tier 1 under pressure.
    expect(context.entityTiers.get('p249')).toBe(2);
    expect(context.edgeTiers.get('g1_4')).toBe(2);
    expect(payload.existingEvents.map((event: { id: string }) => event.id)).toContain('v1_0');
    expect(payload.existingEdges.every((edge: { invalidAtFloor?: number }) => edge.invalidAtFloor === undefined)).toBe(true);
    const omittedEvent = [...input.graph.events.keys()].find(id => !payload.existingEvents.some((event: { id: string }) => event.id === id))!;
    const omittedEdge = [...input.graph.edges.keys()].find(id => !payload.existingEdges.some((edge: { id: string }) => edge.id === id))!;
    const delta = createFloorDelta(input, JSON.stringify({ entities: [], events: [], edges: [{ id: 'new', kind: 'KNOWS', fromId: 'p0', toId: omittedEvent, label: '知晓' }], invalidateEdgeIds: [{ edgeId: omittedEdge }], resolveLoopIds: [{ eventId: 'v0_0', status: 'resolved' }] }), undefined, logger);
    expect(delta.upsertEdges[0].toId).toBe(omittedEvent);
    expect(delta.invalidateEdgeIds[0].edgeId).toBe(omittedEdge);
    expect(delta.resolveLoopIds[0].eventId).toBe('v0_0');
    console.info(`M1 extraction: ${tokens} estimated tokens, ${(performance.now() - started).toFixed(1)}ms; selected ${context.entities.length}/${context.events.length}/${context.edges.length} entities/events/edges`);
  });

  it('keeps the early frequent protagonist in the 80-entity planner registry and ranks relevant loops', async () => {
    const graph = extractionInput().graph;
    const llm = new LlmClient();
    const complete = vi.spyOn(llm, 'complete').mockResolvedValue('{"queries":["旅程"],"entityIds":["p0"],"loopIds":["v1_0"]}');
    try {
      const result = await planRecallQueries(llm, createDefaultLlmPreset(), { recentTexts: ['远期陨石'], shortContinue: false, graph }, undefined, logger);
      const payload = JSON.parse(complete.mock.calls[0][1][1].content);
      expect(payload.entityRegistry).toHaveLength(80);
      expect(result.entityIds).toEqual(['p0']);
      expect(payload.openLoops).toHaveLength(25);
      expect(payload.openLoops[0].eventId).toBe('v1_0');
      // No lexical match: frequency alone still recovers the early protagonist.
      expect(selectEntitiesForContext(graph, [], { recentFloors: 0, maxEntities: 80 }).map(entity => entity.id)).toContain('p0');
    } finally { llm.dispose(); }
  });

  it('bounds entity propagation, stops at a newer definition and preserves distant strong references in one write', async () => {
    const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false;
    const context: StContext = { currentUser: { handle: 'alice' }, chatId: 'scale', chat: paths.map(() => ({ mes: '正文' })), extensionSettings: { memograph: settings }, chatMetadata: {} };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const storage = new GraphStorage('scale-runtime', new IDBFactory());
    const controller = new MemoGraphRuntimeController(new HostBridge(), storage);
    try {
      await controller.ready;
      const deltas = dataset();
      deltas[10].upsertEntities = [{ ...entity(0), lastFloor: 10 }];
      await storage.saveDeltas(deltas);
      controller['deltas'] = deltas;
      expect([...controller['affectedFloors'](10)]).toEqual([10, 11, 12, 500]);
      const previous = structuredClone(deltas[10]);
      for (const patch of [{ name: '改名' }, { kind: 'faction' as const }, { aliases: ['新别名'] }, { summary: '修订摘要' }]) {
        const updated = { ...previous, upsertEntities: [{ ...previous.upsertEntities[0], ...patch }] };
        const affected = controller['affectedFloors'](10, [previous, updated]);
        expect(affected.has(30)).toBe(true); expect(affected.has(31)).toBe(false);
      }
      const introduced = { ...previous, upsertEntities: [{ ...entity(250), firstFloor: 10, lastFloor: 10 }] };
      deltas[15].upsertEvents[0].targetIds = ['p250'];
      expect(controller['affectedFloors'](10, [introduced]).has(15)).toBe(true);
      deltas[15].upsertEvents[0].targetIds = [];
      deltas[10].upsertEntities[0].summary = '新摘要';
      const changed = controller['affectedFloors'](10, [previous, deltas[10]]);
      expect(changed.has(30)).toBe(true); expect(changed.has(31)).toBe(false); expect(changed.has(500)).toBe(true);
      deltas[15].upsertEntities = [{ ...previous.upsertEntities[0], lastFloor: 15 }];
      expect(controller['affectedFloors'](10, [previous, deltas[10]]).has(30)).toBe(true);
      deltas[18].upsertEntities = [{ ...entity(0), summary: '更晚定义', lastFloor: 18 }];
      const bounded = controller['affectedFloors'](10, [previous, deltas[10]]);
      expect(bounded.has(18)).toBe(true); expect(bounded.has(19)).toBe(false); expect(bounded.has(500)).toBe(true);
      const single = vi.spyOn(storage, 'saveDelta'), batch = vi.spyOn(storage, 'updateDeltaStatuses');
      const started = performance.now();
      await controller['markDownstreamStale'](10, [previous, deltas[10]]);
      expect(batch).toHaveBeenCalledTimes(1); expect(single).not.toHaveBeenCalled();
      const stale = (await storage.getDeltas(chatId)).filter(delta => delta.status === 'stale_edit').map(delta => delta.floorId);
      expect(stale).toEqual([...Array.from({ length: 8 }, (_, i) => i + 11), 500]);
      console.info(`M1 stale propagation: ${stale.length} downstream floors, ${(performance.now() - started).toFixed(1)}ms (1 transaction)`);
    } finally { controller.dispose(); await storage.close(); }
  });

  it('marks only referenced downstream swipes and isolates the default source to the active chat and swipe', async () => {
    const source = deltaAt(10); source.upsertEvents = [openLoop('v', 10, [])];
    const unselectedSource = deltaAt(10, 1); unselectedSource.upsertEvents = [openLoop('inactive-v', 10, [])];
    const foreignSource = { ...deltaAt(10), key: 'other::10::0', chatId: 'other', upsertEvents: [openLoop('foreign-v', 10, [])] };
    const reference = (floorId: number, swipeId: number, eventId: string) => ({ ...deltaAt(floorId, swipeId), resolveLoopIds: [{ eventId, status: 'resolved' as const, resolvedAtFloor: floorId }] });
    const deltas = [source, unselectedSource, foreignSource, deltaAt(11), deltaAt(11, 1), deltaAt(12), deltaAt(40), reference(40, 1, 'v'), reference(50, 0, 'v'), deltaAt(50, 1), reference(51, 0, 'inactive-v'), reference(52, 0, 'foreign-v')];
    const { controller, storage } = await runtimeFixture(deltas);
    try {
      await controller['markDownstreamStale'](10);
      const staleKeys = deltas.filter(delta => delta.status === 'stale_edit').map(delta => delta.key);
      expect(staleKeys).toEqual([[11, 0], [11, 1], [12, 0], [40, 1], [50, 0]].map(([floor, swipe]) => `${chatId}::${floor}::${swipe}`));
      expect(deltas.find(delta => delta.floorId === 50 && delta.swipeId === 1)!.status).toBe('ok');
      expect((await storage.getDeltas(chatId)).filter(delta => delta.status === 'stale_edit').map(delta => delta.key).sort()).toEqual([...staleKeys].sort());
    } finally { controller.dispose(); await storage.close(); }
  });

  it('keeps merged aliases and invalid definitions from cutting propagation short, with field and swipe-specific cutoffs', async () => {
    const { controller, storage } = await runtimeFixture([]);
    try {
      const original = { ...entity(0), aliases: [], summary: '旧摘要' };
      for (const scenario of ['aliases', 'stale_edit', 'prose_hash', 'paired_hash', 'inactive', 'valid', 'stale_mvu', 'partial'] as const) {
        const earlier = deltaAt(1); earlier.upsertEntities = [original];
        const source = deltaAt(10); source.upsertEntities = [{ ...original, ...(scenario === 'aliases' ? { aliases: ['新别名'] } : { summary: '新摘要' }), lastFloor: 10 }];
        const previous = { ...source, upsertEntities: [{ ...original, lastFloor: 10 }] };
        const override = deltaAt(15, scenario === 'inactive' ? 1 : 0);
        override.upsertEntities = [{ ...original, summary: scenario === 'aliases' || scenario === 'partial' ? '旧摘要' : '独立摘要', ...(scenario === 'partial' ? { name: '改名' } : {}), lastFloor: 15 }];
        if (scenario === 'stale_edit' || scenario === 'stale_mvu') override.status = scenario;
        if (scenario === 'prose_hash') override.proseHash = hashText('编辑前正文');
        if (scenario === 'paired_hash') override.pairedUserProseHash = '编辑前联读哈希';
        const sameFloor = deltaAt(15, scenario === 'inactive' ? 0 : 1); sameFloor.upsertEvents = [openLoop('same-floor', 15, ['p0'])];
        const next = deltaAt(16); next.upsertEvents = [openLoop('next', 16, ['p0'])];
        const outside = deltaAt(31); outside.upsertEvents = [openLoop('outside', 31, ['p0'])];
        controller['deltas'] = [earlier, source, override, sameFloor, next, outside];
        await storage.saveDeltas(controller['deltas']);
        const affected = controller['affectedDownstreamDeltas'](10, [previous, source]).map(delta => delta.key);
        expect(affected, scenario).toContain(sameFloor.key);
        expect(affected.includes(next.key), scenario).toBe(scenario !== 'valid' && scenario !== 'stale_mvu');
        expect(affected, scenario).not.toContain(outside.key);
        if (scenario === 'aliases' || scenario === 'prose_hash' || scenario === 'stale_edit') {
          await controller['markDownstreamStale'](10, [previous, source]);
          expect(next.status, scenario).toBe('stale_edit');
        }
      }
      const introduced = deltaAt(10); introduced.upsertEntities = [{ ...entity(250), firstFloor: 10, lastFloor: 10 }];
      const next = deltaAt(16); next.upsertEvents = [openLoop('introduced-reference', 16, ['p250'])];
      controller['deltas'] = [introduced, next];
      expect(controller['affectedFloors'](10, [introduced, structuredClone(introduced)]).has(16)).toBe(false);
    } finally { controller.dispose(); await storage.close(); }
  });

  it('retries every stale write after a failed batch without mutating memory before persistence succeeds', async () => {
    const source = deltaAt(10); source.upsertEvents = [openLoop('v', 10, [])];
    const distant = deltaAt(40, 1); distant.resolveLoopIds = [{ eventId: 'v', status: 'resolved', resolvedAtFloor: 40 }];
    const deltas = [source, deltaAt(11), deltaAt(12), distant, deltaAt(50)];
    const { controller, storage } = await runtimeFixture(deltas);
    try {
      const save = vi.spyOn(storage, 'updateDeltaStatuses').mockRejectedValueOnce(new Error('batch write failed'));
      await expect(controller['markDownstreamStale'](10)).rejects.toThrow('batch write failed');
      expect(deltas.every(delta => delta.status === 'ok')).toBe(true);
      expect((await storage.getDeltas(chatId)).every(delta => delta.status === 'ok')).toBe(true);
      expect(save.mock.calls[0][0]).toHaveLength(3);
      expect(save.mock.calls[0][0][0]).not.toBe(deltas[1]);
      await controller['markDownstreamStale'](10);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]);
      expect((await storage.getDeltas(chatId)).filter(delta => delta.status === 'stale_edit').map(delta => delta.key).sort()).toEqual([deltas[1].key, deltas[2].key, distant.key].sort());
      expect(deltas.map(delta => delta.status)).toEqual(['ok', 'stale_edit', 'stale_edit', 'stale_edit', 'ok']);
    } finally { controller.dispose(); await storage.close(); }
  });

  it("keeps Alice's only loop ahead of thirty loops shared by two resident supporting characters in extraction and planning", async () => {
    const input = { ...extractionInput([]), cleanedProse: 'Alice returns', previousProse: [], pairedUserMessage: undefined };
    for (const [index, name] of ['Alice', 'Bob', 'Carol'].entries()) input.graph.entities.set(`p${index}`, { ...entity(index), name, aliases: [] });
    const aliceLoop = openLoop('alice-only', 1, ['p0']); input.graph.events.set(aliceLoop.id, aliceLoop);
    for (let i = 0; i < 30; i++) { const event = openLoop(`resident-${i}`, 50 + i, ['p1', 'p2']); input.graph.events.set(event.id, event); }
    const { entityWeights } = selectEntityContext(input.graph, [input.cleanedProse]);
    expect([...entityWeights]).toEqual(expect.arrayContaining([['p0', 100], ['p1', 1], ['p2', 1]]));
    const selected = selectExtractionContext(input.graph, input);
    expect(selected.events).toHaveLength(30);
    expect(selected.events[0].id).toBe(aliceLoop.id);
    expect(JSON.parse(buildExtractionPrompt(input)[1].content).existingEvents.map((event: { id: string }) => event.id)).toContain(aliceLoop.id);
    const llm = new LlmClient();
    const complete = vi.spyOn(llm, 'complete').mockResolvedValue('{"queries":["Alice promise"],"entityIds":["p0"],"loopIds":["alice-only"]}');
    try {
      const plan = await planRecallQueries(llm, createDefaultLlmPreset(), { recentTexts: [input.cleanedProse], shortContinue: false, graph: input.graph }, undefined, logger);
      const payload = JSON.parse(complete.mock.calls[0][1][1].content);
      expect(payload.openLoops).toHaveLength(25);
      expect(payload.openLoops[0].eventId).toBe(aliceLoop.id);
      expect(plan.loopIds).toEqual([aliceLoop.id]);
    } finally { llm.dispose(); }
  });

  it('preserves all selected entities and a long current-character loop without token trimming', () => {
    const input = { ...extractionInput([]), cleanedProse: 'Alice returns', previousProse: [], pairedUserMessage: undefined };
    input.graph.entities.set('p0', { ...entity(0), name: 'Alice', aliases: [] });
    for (let i = 1; i <= 20; i++) input.graph.entities.set(`p${i}`, { ...entity(i), name: `配角${i}${'无'.repeat(75)}`, aliases: [] });
    const event = openLoop('alice-long-loop', 1, ['p0'], '承诺'.repeat(700)); input.graph.events.set(event.id, event);
    const context = selectExtractionContext(input.graph, input);
    expect(context.entities).toHaveLength(21);
    expect(context.entityTiers.get('p0')).toBe(1);
    expect(context.entityTiers.get('p1')).toBe(3);
    expect(context.eventTiers.get(event.id)).toBe(1);
    const prompt = buildExtractionPrompt(input), payload = JSON.parse(prompt[1].content);
    expect(estimateTokens(prompt.map(message => message.content).join(''))).toBeGreaterThan(6500);
    expect(payload.entityRegistry).toHaveLength(21);
    expect(payload.entityRegistry).toEqual(context.entities.map(({ id, name, aliases, kind }) => ({ id, name, aliases, kind })));
    expect(payload.entityRegistry.map((entity: { id: string }) => entity.id)).toContain('p0');
    expect(payload.existingEvents).toHaveLength(1);
    expect(payload.existingEvents[0]).toEqual({ id: event.id, floorId: event.floorId, atom: event.atom });
    expect(payload.openLoops).toEqual([{ eventId: event.id, floorId: event.floorId, description: event.openLoop!.description, triggerCondition: event.openLoop!.triggerCondition }]);
  });

  it('retains only three snapshots per chat with at most 60 scores and records the full candidate count', async () => {
    const factory = new IDBFactory(), storage = new GraphStorage('scale-recalls', factory);
    try {
      const started = performance.now(), saved = snapshot();
      expect(saved.totalCandidateCount).toBe(7243);
      expect(saved.seedScores).toHaveLength(60);
      const scores = [...saved.seedScores, ...saved.seedScores];
      await storage.saveRecall({ ...saved, id: 'other', chatId: 'other' });
      // Out-of-order timestamps exercise retention by time rather than insertion.
      for (let i = 9; i >= 0; i--) await storage.saveRecall({ ...saved, id: `r${i}`, timestamp: i, seedScores: scores });
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open('scale-recalls', 2); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      try {
        const rows = await new Promise<RecallSnapshot[]>((resolve, reject) => { const request = db.transaction('recalls').objectStore('recalls').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        expect(rows.filter(row => row.chatId === chatId).map(row => row.id).sort()).toEqual(['r7', 'r8', 'r9']);
        expect(rows.every(row => row.seedScores.length <= 60)).toBe(true);
        expect(rows.find(row => row.id === 'other')).toBeDefined();
      } finally { db.close(); }
      expect(scores).toHaveLength(120);
      expect((await storage.getLatestRecall(chatId))!.timestamp).toBe(9);
      console.info(`M1 recall + 10 writes: ${(performance.now() - started).toFixed(1)}ms; ${saved.totalCandidateCount} candidates, 60 stored scores, 3 snapshots/chat`);
    } finally { await storage.close(); }
  });

  it('exports compact lightweight/full backups without mutating stored embeddings and round-trips both', async () => {
    const storage = new GraphStorage('scale-export', new IDBFactory());
    try {
      const deltas = dataset(), embedding = Array.from({ length: 128 }, (_, i) => Math.fround((i + 1) / 129));
      for (const delta of deltas) for (const node of [...delta.upsertEntities, ...delta.upsertEvents, ...delta.evidenceSpans]) node.embedding = embedding;
      const overrides = createEmptyManualOverrides();
      overrides.entityPatches.p0 = { summary: '人工摘要', embedding };
      overrides.eventPatches.v0_0 = { atom: '人工事件', embedding };
      overrides.lockedSnapshots!.entities.p0 = { ...deltas[0].upsertEntities[0], locked: true };
      overrides.lockedSnapshots!.events.v0_0 = { ...deltas[0].upsertEvents[0], locked: true };
      await storage.saveDeltas(deltas); await storage.saveOverrides(chatId, overrides);
      const started = performance.now();
      const light = await storage.exportJson(chatId), full = await storage.exportJson(chatId, { includeEmbeddings: true });
      expect(light).not.toContain('"embedding"'); expect(light).not.toContain('\n'); expect(full).not.toContain('\n');
      const lightBytes = new TextEncoder().encode(light).length, fullBytes = new TextEncoder().encode(full).length;
      expect(lightBytes).toBeLessThan(fullBytes * 0.3);
      expect(parseExportBundle(full).manualOverrides.lockedSnapshots!.events.v0_0.embedding).toEqual(embedding);
      for (const [json, target] of [[light, 'light'], [full, 'full']]) {
        await storage.importJson(json, target);
        const roundtrip = parseExportBundle(await storage.exportJson(target, { includeEmbeddings: true }));
        const original = parseExportBundle(json);
        expect(roundtrip.deltas).toEqual(original.deltas.map(delta => ({ ...delta, chatId: target, key: `${target}::${delta.floorId}::${delta.swipeId}` })));
        expect(roundtrip.manualOverrides).toEqual(original.manualOverrides);
      }
      expect((await storage.getDeltas(chatId))[0].upsertEntities[0].embedding).toEqual(embedding);
      expect((await storage.getOverrides(chatId)).entityPatches.p0.embedding).toEqual(embedding);
      console.info(`M1 compact export: ${lightBytes} / ${fullBytes} bytes lightweight/full (${(100 * (1 - lightBytes / fullBytes)).toFixed(1)}% smaller), ${(performance.now() - started).toFixed(1)}ms including both round-trips`);
    } finally { await storage.close(); }
  }, 15000);

  it('keeps current-turn character loop ahead of two characters mentioned in previous prose', async () => {
    const input = { ...extractionInput([]), cleanedProse: 'Alice returns', previousProse: ['Bob meets Carol'], pairedUserMessage: undefined };
    for (const [index, name] of ['Alice', 'Bob', 'Carol'].entries()) input.graph.entities.set(`p${index}`, { ...entity(index), name, aliases: [] });
    const aliceLoop = openLoop('alice-only', 1, ['p0']); input.graph.events.set(aliceLoop.id, aliceLoop);
    for (let i = 0; i < 30; i++) { const event = openLoop(`prev-${i}`, 50 + i, ['p1', 'p2']); input.graph.events.set(event.id, event); }
    expect(selectExtractionContext(input.graph, input).events[0].id).toBe(aliceLoop.id);
    const llm = new LlmClient();
    const complete = vi.spyOn(llm, 'complete').mockResolvedValue('{"queries":["Alice"],"entityIds":["p0"],"loopIds":["alice-only"]}');
    try {
      await planRecallQueries(llm, createDefaultLlmPreset(), { recentTexts: ['Bob meets Carol', 'Alice returns'], shortContinue: false, graph: input.graph }, undefined, logger);
      expect(JSON.parse(complete.mock.calls[0][1][1].content).openLoops[0].eventId).toBe(aliceLoop.id);
    } finally { llm.dispose(); }
  });

  it('handles edited target swipe, restored downstream prose, lazy thousand-floor edits, and legacy oversized recalls', async () => {
    const alice = { ...entity(0), name: 'Alice', aliases: [] };
    const s0 = deltaAt(10, 0); s0.upsertEntities = [alice]; s0.upsertEvents = [openLoop('ev10', 10, ['p0'])];
    const s1 = deltaAt(10, 1); s1.upsertEntities = [alice]; s1.proseHash = hashText('old swipe 1');
    const ref25 = deltaAt(25, 0); ref25.upsertEvents = [openLoop('ev25', 25, ['p0'])];
    const ref30 = deltaAt(30, 0); ref30.resolveLoopIds = [{ eventId: 'ev10', status: 'resolved', resolvedAtFloor: 30 }];
    const { controller, storage, context } = await runtimeFixture([s0, s1, ref25, ref30]);
    const chat = context.chat!;
    try {
      await storage.saveDeltas([s0, s1, ref25, ref30]);
      await controller['refresh']();
      // Switching into an edited swipe 1 whose cached proseHash no longer matches marks floor 25 stale.
      chat[10].swipe_id = 1; chat[10].mes = 'Alice gone';
      expect(controller['affectedDownstreamDeltas'](10, [s0, s1]).map(delta => delta.floorId)).toContain(25);
      // Temporarily editing floor 30 does not prevent upstream invalidation from persisting stale_edit to DB.
      chat[30].mes = 'temporary edit';
      await controller['refresh']();
      expect(controller['deltas'].find(delta => delta.key === ref30.key)!.status).toBe('stale_edit');
      await controller['markDownstreamStale'](10, [s0]);
      chat[30].mes = 'floor 30';
      await controller['refresh']();
      expect((await storage.getDeltas(chatId)).find(delta => delta.key === ref30.key)!.status).toBe('stale_edit');
      // Lazy edit check at floor 997 on a 1000-floor chat avoids cleaning all 1000 floors.
      const cleanSpy = vi.spyOn(controller, 'previewTagCleaning');
      expect(controller['affectedDownstreamDeltas'](997)).toEqual([]);
      expect(cleanSpy).not.toHaveBeenCalled();
    } finally { controller.dispose(); await storage.close(); }
    // Legacy oversized recall snapshots are trimmed during cursor cleanup on next save.
    const factory = new IDBFactory(), legacyStorage = new GraphStorage('legacy-recalls', factory);
    try {
      const base = snapshot(), bigScores = Array.from({ length: 120 }, (_, i) => ({ ...base.seedScores[0], nodeId: `n${i}` }));
      const db = await legacyStorage['open']();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('recalls', 'readwrite');
        for (let i = 1; i <= 4; i++) tx.objectStore('recalls').put({ ...base, id: `old-${i}`, timestamp: i, seedScores: bigScores });
        tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      });
      await legacyStorage.saveRecall({ ...base, id: 'new-5', timestamp: 5, seedScores: bigScores });
      const rows = await new Promise<RecallSnapshot[]>((resolve, reject) => {
        const req = db.transaction('recalls').objectStore('recalls').getAll();
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      });
      expect(rows.map(row => row.id).sort()).toEqual(['new-5', 'old-3', 'old-4']);
      expect(rows.every(row => row.seedScores.length === 60)).toBe(true);
    } finally { await legacyStorage.close(); }
  });
});

const idbResult = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
});
const idbDone = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error);
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(success => { resolve = success; });
  return { promise, resolve };
}

describe('M2 storage and thousand-floor benchmarks', () => {
  it('upgrades v1 atomically, separates Float32 buffers, and never opens embeddings for lightweight reads or export', async () => {
    const factory = new IDBFactory(), name = 'm2-v1-upgrade';
    const legacy = factory.open(name, 1);
    legacy.onupgradeneeded = () => {
      legacy.result.createObjectStore('deltas', { keyPath: 'key' }).createIndex('chatId', 'chatId');
      legacy.result.createObjectStore('overrides', { keyPath: 'chatId' });
      legacy.result.createObjectStore('recalls', { keyPath: 'id' }).createIndex('chatId', 'chatId');
    };
    const oldDb = await idbResult(legacy), delta = dataset()[0];
    for (const node of [...delta.upsertEntities, ...delta.upsertEvents, ...delta.evidenceSpans]) node.embedding = [1 / 129, 1, 0];
    const tx = oldDb.transaction(['deltas', 'overrides'], 'readwrite'), written = idbDone(tx);
    tx.objectStore('deltas').put(delta);
    tx.objectStore('overrides').put({ chatId, value: createEmptyManualOverrides() });
    await written; oldDb.close();
    const storage = new GraphStorage(name, factory);
    try {
      const restored = await storage.getDeltas(chatId), db = await storage['open']();
      expect(db.version).toBe(2);
      expect(restored[0].upsertEntities[0].embedding).toEqual([Math.fround(1 / 129), 1, 0]);
      expect(await idbResult(db.transaction('chapters').objectStore('chapters').getAll())).toEqual([]);
      const stored = await idbResult<FloorDelta[]>(db.transaction('deltas').objectStore('deltas').getAll());
      expect(JSON.stringify(stored)).not.toContain('"embedding"');
      const rows = await idbResult<Array<{ key: string; floorKey: string; dim: number; buffer: ArrayBuffer }>>(db.transaction('embeddings').objectStore('embeddings').getAll());
      expect(rows).toHaveLength(8);
      expect(rows[0]).toMatchObject({ floorKey: JSON.stringify([chatId, delta.floorId, delta.swipeId]), extractedAt: delta.extractedAt, dim: 3 });
      expect(rows.every(row => row.buffer instanceof ArrayBuffer && row.buffer.byteLength === 12)).toBe(true);
      expect(JSON.parse(rows[0].key).slice(0, 3)).toEqual([chatId, 0, 0]);
      const accesses = vi.spyOn(db, 'transaction');
      expect((await storage.getDeltas(chatId, { includeEmbeddings: false }))[0].upsertEntities[0]).not.toHaveProperty('embedding');
      expect(await storage.exportJson(chatId)).not.toContain('"embedding"');
      expect(accesses.mock.calls.every(([stores]) => ![stores].flat().includes('embeddings'))).toBe(true);
      // The fallback also handles an inline record written by an old client after upgrade.
      const inlineTx = db.transaction('deltas', 'readwrite'), inlineDone = idbDone(inlineTx);
      const inline = { ...deltaAt(9), upsertEvents: [{ ...openLoop('legacy-inline', 9, []), embedding: [0, 1] }] };
      inlineTx.objectStore('deltas').put(inline); await inlineDone;
      accesses.mockClear();
      expect((await storage.getDeltas(chatId, { includeEmbeddings: false })).find(d => d.floorId === 9)!.upsertEvents[0]).not.toHaveProperty('embedding');
      expect(accesses.mock.calls.every(([stores]) => ![stores].flat().includes('embeddings'))).toBe(true);
      expect((await storage.getEmbeddingsForChat(chatId)).get('9::0::event::legacy-inline')).toEqual({ vector: new Float32Array([0, 1]), extractedAt: inline.extractedAt });
      expect((await storage.getDeltas(chatId)).find(d => d.floorId === 9)!.upsertEvents[0].embedding).toEqual([0, 1]);
      const inlineLight = (await storage.getDeltas(chatId, { includeEmbeddings: false })).find(d => d.floorId === 9)!;
      await storage.updateDeltaStatuses([{ key: inlineLight.key, expectedExtractedAt: inlineLight.extractedAt, status: 'stale_edit' }]);
      expect((await storage.getEmbeddingsForChat(chatId)).get('9::0::event::legacy-inline')).toEqual({ vector: new Float32Array([0, 1]), extractedAt: inline.extractedAt });
      expect(delta.upsertEntities[0].embedding).toEqual([1 / 129, 1, 0]);
    } finally { await storage.close(); }
  });

  it('replaces floor vectors without orphans, preserves them on status writes, and clears all target-chat data on import', async () => {
    const storage = new GraphStorage('m2-replacement', new IDBFactory());
    try {
      const original = dataset()[0], otherSwipe = deltaAt(0, 1);
      original.upsertEvents[0].embedding = [1, 0]; original.evidenceSpans[0].embedding = [0, 1];
      otherSwipe.upsertEntities = [{ ...entity(0), embedding: [1, 1] }];
      await storage.saveDeltas([original, otherSwipe]);
      const light = (await storage.getDeltas(chatId, { includeEmbeddings: false })).find(d => d.swipeId === 0)!;
      await storage.updateDeltaStatuses([{ key: light.key, expectedExtractedAt: light.extractedAt, status: 'stale_edit' }]);
      expect((await storage.getEmbeddingsForChat(chatId)).size).toBe(3);
      const replaced = { ...original, evidenceSpans: [], upsertEvents: [{ ...original.upsertEvents[0], embedding: [0, 1] }] };
      await storage.saveDelta(replaced);
      expect([...(await storage.getEmbeddingsForChat(chatId)).keys()].sort()).toEqual(['0::0::event::v0_0', '0::1::entity::p0']);
      await storage.saveRecall(snapshot(projectGraph(chatId, [], [])));
      const bundle = { version: 1, exportedAt: 0, chatId, deltas: [otherSwipe], manualOverrides: createEmptyManualOverrides() };
      await storage.importJson(JSON.stringify(bundle));
      expect(await storage.getDeltas(chatId)).toEqual([otherSwipe]);
      expect([...(await storage.getEmbeddingsForChat(chatId)).keys()]).toEqual(['0::1::entity::p0']);
      expect(await storage.getLatestRecall(chatId)).toBeNull();
      await storage.importJson(JSON.stringify({ ...bundle, deltas: [] }));
      expect((await storage.getEmbeddingsForChat(chatId)).size).toBe(0);
    } finally { await storage.close(); }
  });

  it('reuses message cleaning and hashes across a 1000-floor refresh while keeping vectors out of runtime state', async () => {
    const f = await runtimeFixture([], 1000);
    try {
      const body = '人物0继续旅程，寻找归还的钥匙。'.repeat(500);
      for (const [id, message] of f.context.chat!.entries()) message.mes = `<think>推理${id}</think>${body}<UpdateVariable>隐藏状态</UpdateVariable>`;
      const deltas = dataset(), embedding = Array.from({ length: 128 }, (_, i) => Math.fround((i + 1) / 129));
      for (const delta of deltas) {
        delta.proseHash = hashText(body);
        for (const node of [...delta.upsertEntities, ...delta.upsertEvents, ...delta.evidenceSpans]) node.embedding = embedding;
      }
      await f.storage.saveDeltas(deltas);
      const cleaning = vi.spyOn(f.controller, 'previewTagCleaning'), vectors = vi.spyOn(f.storage, 'getEmbeddingsForChat');
      const start = performance.now(); await f.controller['refresh'](); const coldMs = performance.now() - start;
      expect(cleaning).toHaveBeenCalledTimes(1000); cleaning.mockClear();
      const warmStart = performance.now(); await f.controller['refresh'](); const warmMs = performance.now() - warmStart;
      expect(cleaning).not.toHaveBeenCalled(); expect(vectors).not.toHaveBeenCalled();
      expect(warmMs).toBeLessThan(coldMs * 0.8);
      expect(f.controller.getState().chronicle).toHaveLength(1000);
      expect([...f.controller.getState().projectedGraph!.events.values()].every(node => !Object.hasOwn(node, 'embedding'))).toBe(true);
      expect(f.controller['observer']['tracked'].size).toBe(12);
      f.context.chat![999].mes += '\u200B';
      await f.controller['refresh'](); expect(cleaning).toHaveBeenCalledTimes(1);
      cleaning.mockClear();
      await f.controller.updateSettings(settings => ({ ...settings, compatibility: { ...settings.compatibility, stripInvisibleChars: false } }));
      expect(cleaning).toHaveBeenCalledTimes(1000);
      const stored = await f.storage.getEmbeddingsForChat(chatId);
      const vectorBytes = [...stored.values()].reduce((sum, record) => sum + record.vector.byteLength, 0);
      expect(vectorBytes).toBe(7250 * 128 * 4);
      console.info(`M2 1000-floor refresh: cold=${coldMs.toFixed(1)}ms, cached=${warmMs.toFixed(1)}ms; cleaning=1000->0; Float32 payload=${vectorBytes} bytes vs Float64=${vectorBytes * 2} bytes (50% reduction); runtime vectors=0`);
    } finally { f.controller.dispose(); await f.storage.close(); }
  }, 15000);

  it('limits MVU event scans to twelve recent floors plus explicit tracking and waiters', async () => {
    vi.useFakeTimers();
    const events = new Map<string, (...args: unknown[]) => void>();
    const context: StContext = { chatId: 'm2-mvu', chat: paths.map(() => ({ mes: '正文' })), eventSource: { on: (name, callback) => { events.set(name, callback); }, off: name => { events.delete(name); } } };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    const read = vi.fn((_options: { type: 'message'; message_id: number }) => ({ stat_data: { x: 1 } })); vi.stubGlobal('Mvu', { getMvuData: read });
    const host = new HostBridge(), observer = new MvuObserver(host, () => 0, vi.fn(), error => { throw error; }, logger);
    try {
      observer.start();
      for (let id = 0; id < 1000; id++) await observer.track(host.chatId!, id, 0);
      expect(observer['tracked'].size).toBe(12); read.mockClear();
      events.get('VARIABLE_UPDATE_ENDED')!(); await vi.advanceTimersByTimeAsync(300);
      expect(read).toHaveBeenCalledTimes(49);
      expect(read.mock.calls.filter(([options]) => options.message_id < 988).map(([options]) => options.message_id)).toEqual([0]);
      await observer.track(host.chatId!, 0, 0);
      const waiting = observer.waitForUpdate(host.chatId!, 1, 0, 1000);
      for (let id = 2; id < 20; id++) await observer.track(host.chatId!, id, 0);
      read.mockClear(); events.get('VARIABLE_UPDATE_ENDED')!(); await vi.advanceTimersByTimeAsync(300); await waiting;
      expect(observer.hasCompletedUpdate(host.chatId!, 1, 0)).toBe(true);
      expect(observer['tracked'].size).toBeLessThanOrEqual(25);
      expect(read.mock.calls.some(([options]) => options.message_id === 1)).toBe(true);
      console.info('M2 MVU: 1000 floors, 49 reads/event (12 floors × 4 confirmation passes + 1 historical baseline)');
    } finally { observer.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('scores BM25 and PPR once through Rerank and repeated controller budget contraction', async () => {
    const f = await runtimeFixture([], 1000);
    try {
      const deltas = dataset(); f.context.chat![999].mes = '远期陨石线索'; deltas[999].proseHash = hashText('远期陨石线索');
      await f.storage.saveDeltas(deltas);
      const preset = createDefaultRerankPreset();
      await f.controller.updateSettings(settings => ({ ...settings, retrieval: { ...settings.retrieval, queryRewriteEnabled: false }, activeRerankPresetId: preset.id, rerankPresets: [preset], truncation: { ...settings.truncation, mode: 'interceptor', alwaysKeepFloor0: false, keepRecentFloors: 1 }, budget: { ...settings.budget, totalTokens: 8000, bridgeMaxFloors: 1 } }));
      const rerank = vi.spyOn(RerankClient.prototype, 'rerank').mockImplementation(async (_preset, _query, documents) => documents.map((_, index) => ({ index, relevanceScore: 0.9 })));
      const count = vi.spyOn(f.host, 'countTokens').mockImplementation(async text => estimateTokens(text)).mockResolvedValueOnce(16000).mockResolvedValueOnce(16000);
      const lookup = vi.spyOn(retrievalIndex, 'getOrBuildRetrievalIndexWithStatus');
      const lexical = vi.spyOn(BM25FIndex.prototype, 'search'), rank = vi.spyOn(ppr, 'directedPersonalizedPageRank');
      const start = performance.now(), result = await f.controller.runRecallPreview('远期陨石线索');
      expect(result?.usedRerank).toBe(true); expect(rerank).toHaveBeenCalledOnce(); expect(rank).toHaveBeenCalledOnce();
      expect(lookup).toHaveBeenCalledOnce();
      expect(lexical.mock.contexts.filter(index => index === lookup.mock.results[0].value.index.bm25f)).toHaveLength(1);
      expect(count.mock.calls.length).toBeGreaterThan(1);
      expect(result!.seedScores.some(score => score.rerankScore === 0.9)).toBe(true);
      expect(result!.tokenUsage.totalUsed).toBeLessThanOrEqual(8000);
      console.info(`M2 1000-floor recall with rerank + ${count.mock.calls.length - 1} budget contractions: ${(performance.now() - start).toFixed(1)}ms; BM25=1, PPR=1`);
    } finally { f.controller.dispose(); await f.storage.close(); }
  });

  it.each([false, true])('keeps a 500-floor character preview below 500ms of synchronous work and checks each sent floor only once (2500 edges=%s)', async withEdges => {
    const f = await runtimeFixture([], 500);
    try {
      const deltas = Array.from({ length: 500 }, (_, floorId) => ({
        ...deltaAt(floorId),
        upsertEntities: floorId === 0 ? [entity(0), entity(1)] : [],
        upsertEvents: [
          { ...openLoop(`public-${floorId}`, floorId, ['p0'], '公开旅程'), openLoop: undefined },
          { ...openLoop(`secret-${floorId}`, floorId, ['p1'], '秘密旁支'), openLoop: undefined },
          ...(withEdges ? [{ ...openLoop(`public-next-${floorId}`, floorId, ['p0'], '公开归程'), openLoop: undefined }] : []),
        ],
        upsertEdges: withEdges ? [
          { id: `knows-${floorId}`, kind: 'KNOWS' as const, fromId: 'p0', toId: `public-${floorId}`, label: '知情', sourceFloor: floorId, sourceSwipeId: 0, validFromFloor: floorId, weight: 1 },
          { id: `conceals-${floorId}`, kind: 'CONCEALS' as const, fromId: 'p1', toId: `secret-${floorId}`, label: '隐瞒', sourceFloor: floorId, sourceSwipeId: 0, validFromFloor: floorId, weight: 1 },
          { id: `state-${floorId}`, kind: 'STATE' as const, fromId: 'p0', toId: 'p1', label: '同行', sourceFloor: floorId, sourceSwipeId: 0, validFromFloor: floorId, weight: 1 },
          { id: `causes-${floorId}`, kind: 'CAUSES' as const, fromId: `public-${floorId}`, toId: `public-next-${floorId}`, label: '因果', sourceFloor: floorId, sourceSwipeId: 0, validFromFloor: floorId, weight: 1 },
          { id: `enables-${floorId}`, kind: 'ENABLES' as const, fromId: 'p0', toId: `public-next-${floorId}`, label: '促成', sourceFloor: floorId, sourceSwipeId: 0, validFromFloor: floorId, weight: 1 },
        ] : [],
      }));
      await f.storage.saveDeltas(deltas);
      await f.controller.updateSettings(settings => ({ ...settings, retrieval: { ...settings.retrieval, queryRewriteEnabled: false, decisionEnabled: false },
        truncation: { ...settings.truncation, mode: 'interceptor', alwaysKeepFloor0: false, keepRecentFloors: 3 },
        budget: { ...settings.budget, bridgeMaxFloors: 1 } }));
      const graph = f.controller.getState().projectedGraph!;
      expect(graph.events.size).toBe(withEdges ? 1500 : 1000);
      expect(graph.edges.size).toBe(withEdges ? 2500 : 0);
      expect([...graph.edges.values()].filter(edge => edge.kind === 'KNOWS' || edge.kind === 'CONCEALS')).toHaveLength(withEdges ? 1000 : 0);
      const computeRecall = f.controller['computeRecall'].bind(f.controller);
      let synchronousMs = -1;
      vi.spyOn(f.controller as unknown as { computeRecall: typeof computeRecall }, 'computeRecall').mockImplementation((...args) => {
        const start = performance.now(), pending = computeRecall(...args);
        synchronousMs = performance.now() - start;
        return pending;
      });
      const perspective = vi.spyOn(epistemic, 'filterByPerspective');
      const snapshot = await f.controller.runRecallPreview('从人物0的视角回忆公开旅程');
      expect(snapshot!.wireText).toContain('POV: "p0" (restricted)');
      expect(snapshot!.wireText).not.toContain('秘密旁支');
      expect(snapshot!.truncationPlan.sentFloorIds).toEqual([497, 498, 499]);
      const floorChecks = perspective.mock.calls.flatMap(([, , input]) => input.spans?.filter(span => span.id.startsWith('recent:')).map(span => span.floorId) ?? []);
      expect(floorChecks).toEqual([497, 498, 499]);
      expect(synchronousMs).toBeGreaterThan(0);
      expect(synchronousMs).toBeLessThan(500);
      console.info(`500-floor character preview (${graph.events.size} events, ${graph.edges.size} edges): ${synchronousMs.toFixed(1)}ms synchronous; ${floorChecks.length} sent-floor checks`);
    } finally { f.controller.dispose(); await f.storage.close(); }
  });

  it('reuses the BM25 index for the same graph and floor set and preserves prepared scores across encodings', () => {
    const graph = extractionInput().graph, plan = snapshot(graph).truncationPlan;
    const request = { queryText: '旅程', recentTexts: [], truncationPlan: plan, budget };
    const lookup = vi.spyOn(retrievalIndex, 'getOrBuildRetrievalIndexWithStatus');
    const lexical = vi.spyOn(BM25FIndex.prototype, 'search');
    const prepared = prepareRecallCandidates(graph, request), before = structuredClone(prepared.seedScores);
    selectRerankCandidates(graph, request, prepared);
    recall(graph, { ...request, rerankScores: new Map([['v1_0', 0.9]]) }, logger, prepared);
    recall(graph, { ...request, budget: { ...budget, totalTokens: 500 } }, logger, prepared);
    expect(lookup).toHaveBeenCalledOnce();
    expect(lexical.mock.contexts.filter(index => index === lookup.mock.results[0].value.index.bm25f)).toHaveLength(1);
    expect(prepared.seedScores).toEqual(before);
    prepareRecallCandidates(graph, { ...request, queryText: '其他查询' });
    expect(lookup.mock.results[1].value.index).toBe(lookup.mock.results[0].value.index);
    expect(lookup.mock.results[1].value.cacheHit).toBe(true);
    prepareRecallCandidates(graph, { ...request, truncationPlan: { ...plan, truncatedFloorIds: [0, 1] } });
    expect(lookup.mock.results[2].value.index).not.toBe(lookup.mock.results[0].value.index);
    expect(lookup.mock.results[2].value.cacheHit).toBe(false);
  });

  it('uses the latest active entity vector, isolates swipes, and blocks fallback after manual event text changes', async () => {
    const f = await runtimeFixture([], 20);
    try {
      const early = deltaAt(0), latest = deltaAt(5), inactive = deltaAt(5, 1);
      early.upsertEntities = [{ ...entity(0), embedding: [1, 0] }];
      latest.upsertEntities = [{ ...entity(0), lastFloor: 5, embedding: [0, 1] }];
      latest.upsertEvents = [{ ...openLoop('vector-event', 5, ['p0']), embedding: [0, 1] }];
      inactive.upsertEntities = [{ ...entity(0), lastFloor: 5, embedding: [1, 0] }];
      await f.storage.saveDeltas([early, latest, inactive]);
      const preset = createDefaultEmbeddingPreset();
      const embed = vi.spyOn(EmbeddingClient.prototype, 'embed').mockResolvedValue([[0, 1]]);
      await f.controller.updateSettings(settings => ({ ...settings, activeEmbeddingPresetId: preset.id, embeddingPresets: [preset], retrieval: { ...settings.retrieval, queryRewriteEnabled: false }, truncation: { ...settings.truncation, mode: 'interceptor', alwaysKeepFloor0: false, keepRecentFloors: 1 } }));
      const result = await f.controller.runRecallPreview('陌生查询');
      expect(result?.usedEmbedding).toBe(true); expect(embed).toHaveBeenCalledOnce();
      expect(result!.seedScores.find(score => score.nodeId === 'p0')!.vectorScore).toBe(1);
      expect(result!.seedScores.find(score => score.nodeId === 'vector-event')!.vectorScore).toBe(1);
      await f.controller.applyManualOverride({ type: 'patch_event', eventId: 'vector-event', patch: { atom: '人工修正后的不同事实' } });
      const edited = await f.controller.runRecallPreview('陌生查询');
      expect(edited!.seedScores.find(score => score.nodeId === 'vector-event')!.vectorScore).toBe(0);
      await f.controller.applyManualOverride({ type: 'patch_event', eventId: 'vector-event', patch: { embedding: [0, 1] } });
      expect((await f.controller.runRecallPreview('陌生查询'))!.seedScores.find(score => score.nodeId === 'vector-event')!.vectorScore).toBe(1);
      f.context.chat![5].swipe_id = 1;
      const switched = await f.controller.runRecallPreview('陌生查询');
      expect(switched!.seedScores.some(score => score.nodeId === 'vector-event')).toBe(false);
      expect(f.controller.getState().projectedGraph!.embeddingKeys!.get('p0')).toBe('5::1::entity::p0');
      const graph = projectGraph(chatId, [{ floorId: 5, swipeId: 1 }], [inactive]);
      expect(graph.entities.get('p0')!.embedding).toEqual([1, 0]);
      expect(cosineSimilarity(new Float32Array([0, 1]), [0, 1])).toBe(1);
    } finally { f.controller.dispose(); await f.storage.close(); }
  });

  it('bounds invalidated STATE history to the latest three edges per entity while retaining active, causal and epistemic edges', () => {
    const delta = deltaAt(0); delta.upsertEntities = [entity(0)];
    delta.upsertEvents = [openLoop('history-event', 0, ['p0'], '旅程')];
    delta.upsertEdges = Array.from({ length: 8 }, (_, i) => ({ id: `state-${i}`, kind: 'STATE', fromId: 'p0', toId: 'history-event', label: `状态${i}`, validFromFloor: 0, sourceFloor: i, sourceSwipeId: 0, invalidAtFloor: i + 1, weight: 1 }));
    delta.upsertEdges.push(...(['STATE', 'CAUSES', 'CONCEALS'] as const).map(kind => ({ id: `active-${kind}`, kind, fromId: 'p0', toId: 'history-event', label: kind, validFromFloor: 0, sourceFloor: 0, sourceSwipeId: 0, weight: 1 })));
    const graph = projectGraph(chatId, paths, [delta]);
    const request = { queryText: '旅程', recentTexts: [], truncationPlan: { totalFloors: 1000, sentFloorIds: [999], truncatedFloorIds: paths.slice(0, -1).map(path => path.floorId), bridgeFloorIds: [], farTruncatedFloorIds: paths.slice(0, -1).map(path => path.floorId), hiddenFloorIds: [], alwaysKeptFloor0: false }, budget: { ...budget, totalTokens: 10000 } };
    const result = recall(graph, request, logger);
    expect(result.activatedEdgeIds.filter(id => id.startsWith('state-')).sort()).toEqual(['state-5', 'state-6', 'state-7']);
    expect(result.activatedEdgeIds).toEqual(expect.arrayContaining(['active-STATE', 'active-CAUSES', 'active-CONCEALS']));
    const locked = captureLockedSnapshot('events', graph.events.get('history-event')!, paths, [delta]);
    const overrides = createEmptyManualOverrides(); overrides.lockedSnapshots!.events[locked.id] = { ...locked, atom: '锁定的新正文' };
    const modified = projectGraph(chatId, paths, [delta], overrides);
    const prepared = prepareRecallCandidates(modified, { ...request, queryEmbedding: [1, 0], nodeEmbeddings: new Map([['history-event', new Float32Array([1, 0])]]) });
    expect(prepared.seedScores.find(score => score.nodeId === 'history-event')!.vectorScore).toBe(0);
    graph.events.get('history-event')!.openLoop!.status = 'broken';
    graph.events.get('history-event')!.actorIds.push('not-in-source');
    expect(delta.upsertEvents[0].openLoop!.status).toBe('open'); expect(delta.upsertEvents[0].actorIds).toEqual(['p0']);
  });

  it('detects a middle deletion from message references when MESSAGE_DELETED reports the new length', async () => {
    const f = await runtimeFixture([], 1000);
    try {
      const deltas = paths.map(({ floorId }) => deltaAt(floorId));
      deltas[20].swipeId = 1; deltas[20].key = `${chatId}::20::1`; f.context.chat![20].swipe_id = 1;
      await f.storage.saveDeltas(deltas); await f.controller['refresh']();
      const marked = vi.spyOn(f.controller as unknown as { markDownstreamStale: (floorId: number) => Promise<void> }, 'markDownstreamStale');
      f.context.chat!.splice(20, 1); f.events.get('MESSAGE_DELETED')!(f.context.chat!.length);
      await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(999));
      expect(marked.mock.calls[0][0]).toBe(20);
      const rows = await f.storage.getDeltas(chatId, { includeEmbeddings: false });
      expect(rows.filter(delta => delta.floorId >= 20).every(delta => delta.status === 'stale_edit')).toBe(true);
      expect(rows.filter(delta => delta.floorId < 20).every(delta => delta.status === 'ok')).toBe(true);
      expect(f.controller.getState().chronicle.filter(row => row.floorId > 20).every(row => row.status === 'stale_edit')).toBe(true);
    } finally { f.controller.dispose(); await f.storage.close(); }
  });

  it('excludes deleted and shifted facts from projection and Wire when neighboring prose, swipes and paired hashes match', async () => {
    const f = await runtimeFixture([], 6);
    try {
      const deltas = Array.from({ length: 6 }, (_, floorId) => ({ ...deltaAt(floorId), pairedUserProseHash: '' }));
      deltas[1].upsertEvents = [openLoop('kept-key', 1, [], '保留的银钥匙')];
      deltas[2].upsertEvents = [openLoop('deleted-key', 2, [], '被删除的银钥匙')];
      deltas[2].status = 'stale_edit';
      deltas[3].upsertEvents = [openLoop('shifted-key', 3, [], '错位的银钥匙')];
      const inactive = deltaAt(3, 1);
      await f.storage.saveDeltas([...deltas, inactive]);
      await f.controller.updateSettings(settings => ({ ...settings, retrieval: { ...settings.retrieval, queryRewriteEnabled: false }, truncation: { ...settings.truncation, mode: 'interceptor', alwaysKeepFloor0: false, keepRecentFloors: 1 }, budget: { ...settings.budget, bridgeMaxFloors: 1 } }));
      expect((await f.controller.runRecallPreview('银钥匙'))!.wireText).toContain('被删除的银钥匙');
      f.context.chat!.splice(2, 1); f.events.get('MESSAGE_DELETED')!(f.context.chat!.length);
      await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(5));
      const rows = await f.storage.getDeltas(chatId, { includeEmbeddings: false });
      expect(rows.filter(delta => delta.floorId >= 2).every(delta => delta.status === 'stale_edit' && delta.proseHash === '')).toBe(true);
      expect(rows.filter(delta => delta.floorId < 2).every(delta => delta.proseHash === hashText('正文'))).toBe(true);
      const graph = f.controller.getState().projectedGraph!;
      expect([...graph.events.keys()]).toEqual(['kept-key']);
      expect(projectGraph(chatId, graph.activeFloorSwipes, rows).events.has('deleted-key')).toBe(false);
      const recalled = await f.controller.runRecallPreview('银钥匙');
      expect(recalled!.wireText).toContain('保留的银钥匙');
      expect(recalled!.wireText).not.toMatch(/被删除的银钥匙|错位的银钥匙/);
      expect(recalled!.activatedEventIds).toEqual(['kept-key']);
      await f.storage.saveDelta({ ...deltas[2], status: 'ok', extractedAt: 100, upsertEvents: [openLoop('reextracted-key', 2, [], '重新抽取的银钥匙')] });
      expect((await f.controller.runRecallPreview('银钥匙'))!.wireText).toContain('重新抽取的银钥匙');
    } finally { f.controller.dispose(); await f.storage.close(); }
  });

  it('skips late status writes for replaced or missing deltas and preserves the latest content and vectors', async () => {
    const original = deltaAt(1);
    original.upsertEntities = [{ ...entity(0), embedding: [1, 0] }];
    original.upsertEvents = [{ ...openLoop('old-event', 1, ['p0'], '旧正文'), embedding: [1, 0] }];
    const f = await runtimeFixture([original], 4);
    try {
      const current = { ...original, extractedAt: 100, proseHash: hashText('新版正文'), upsertEntities: [{ ...entity(0), summary: '新版摘要', embedding: [0, 1] }], upsertEvents: [{ ...openLoop('new-event', 1, ['p0'], '新版正文'), embedding: [0, 1] }] };
      await f.storage.saveDelta(current);
      const db = await f.storage['open'](), transactions = vi.spyOn(db, 'transaction');
      await f.controller['markDownstreamStale'](0, undefined, [original], true);
      expect(original.status).toBe('ok');
      expect(await f.storage.updateDeltaStatuses([{ key: deltaAt(2).key, status: 'error' }, { key: original.key, expectedExtractedAt: original.extractedAt, status: 'stale_mvu' }])).toEqual([]);
      expect(transactions.mock.calls).toEqual([['deltas', 'readwrite'], ['deltas', 'readwrite']]);
      expect(await f.storage.getDeltas(chatId)).toEqual([current]);
      expect([...(await f.storage.getEmbeddingsForChat(chatId)).keys()].sort()).toEqual(['1::0::entity::p0', '1::0::event::new-event']);
      await f.storage.updateDeltaStatuses([{ key: original.key, status: 'stale_mvu' }]);
      expect(await f.storage.getDeltas(chatId)).toEqual([{ ...current, status: 'stale_mvu' }]);
      await f.storage.updateDeltaStatuses([{ key: original.key, expectedExtractedAt: current.extractedAt, status: 'stale_edit', invalidateProseHash: true }]);
      expect(await f.storage.getDeltas(chatId)).toEqual([{ ...current, status: 'stale_edit', proseHash: '' }]);
    } finally { f.controller.dispose(); await f.storage.close(); }
  });

  it('never pairs a frozen recall projection with vectors from a reextraction while Query Planner is pending', async () => {
    const f = await runtimeFixture([], 20), entered = deferred<void>(), gate = deferred<void>();
    try {
      const early = deltaAt(0), target = deltaAt(5);
      early.upsertEntities = [{ ...entity(0), embedding: [0, 1] }];
      early.upsertEvents = [{ ...openLoop('unchanged', 0, ['p0'], '不变的线索'), embedding: [0, 1] }];
      target.upsertEntities = [{ ...entity(0), lastFloor: 5, summary: '旧版银钥匙', embedding: [1, 0] }];
      target.upsertEvents = [{ ...openLoop('versioned-event', 5, ['p0'], '旧版银钥匙'), embedding: [1, 0] }];
      target.evidenceSpans = [{ id: 'versioned-span', floorId: 5, swipeId: 0, role: 'assistant', speaker: '', text: '旧版银钥匙', entityIds: ['p0'], eventIds: ['versioned-event'], embedding: [1, 0] }];
      await f.storage.saveDeltas([early, target]);
      const llm = createDefaultLlmPreset(), embedding = createDefaultEmbeddingPreset();
      await f.controller.updateSettings(settings => ({ ...settings, llmPresets: [llm], activeExtractPresetId: llm.id, activeEmbeddingPresetId: embedding.id, embeddingPresets: [embedding], retrieval: { ...settings.retrieval, queryRewriteEnabled: true }, truncation: { ...settings.truncation, mode: 'interceptor', alwaysKeepFloor0: false, keepRecentFloors: 1 }, budget: { ...settings.budget, bridgeMaxFloors: 1 } }));
      vi.spyOn(f.controller['llm'], 'complete').mockImplementation(async () => { entered.resolve(); await gate.promise; return '{"queries":["银钥匙"],"entityIds":[],"loopIds":[]}'; });
      vi.spyOn(f.controller['embeddings'], 'embed').mockResolvedValue([[0, 1]]);
      const pending = f.controller.runRecallPreview('银钥匙'); await entered.promise;
      const updated = structuredClone(target); updated.extractedAt = 100;
      updated.upsertEntities[0].summary = '新版红宝石'; updated.upsertEvents[0].atom = '新版红宝石'; updated.evidenceSpans[0].text = '新版红宝石';
      for (const node of [...updated.upsertEntities, ...updated.upsertEvents, ...updated.evidenceSpans]) node.embedding = [0, 1];
      await f.storage.saveDelta(updated); await f.controller['refresh'](); gate.resolve();
      const result = (await pending)!;
      expect(result.wireText).toContain('旧版银钥匙'); expect(result.wireText).not.toContain('新版红宝石');
      expect(result.seedScores.find(score => score.nodeId === 'unchanged')!.vectorScore).toBe(1);
      for (const id of ['p0', 'versioned-event', 'versioned-span']) expect(result.seedScores.find(score => score.nodeId === id)!.vectorScore, id).toBe(0);
      const fresh = (await f.controller.runRecallPreview('红宝石'))!;
      for (const id of ['p0', 'versioned-event', 'versioned-span']) expect(fresh.seedScores.find(score => score.nodeId === id)!.vectorScore, id).toBe(1);
      expect(fresh.wireText).toContain('新版红宝石');
    } finally { gate.resolve(); f.controller.dispose(); await f.storage.close(); }
  });

  it('compares inherited MVU against the nearest valid snapshot across more than twelve sparse floors', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const f = await runtimeFixture([], 13);
    try {
      f.context.chat![0].variables = { x: 1 };
      f.controller['observer'].reset(); await f.controller['refresh']();
      f.context.chat!.push({ mes: '正文' });
      const observer = f.controller['observer'], finished = vi.fn();
      const waiting = observer.waitForUpdate(chatId, 13, 0, 1000).then(finished);
      await vi.advanceTimersByTimeAsync(0);
      f.context.chat![13].variables = { x: 1 };
      f.events.get('VARIABLE_UPDATE_ENDED')!(); await vi.advanceTimersByTimeAsync(110);
      expect(observer.hasCompletedUpdate(chatId, 13, 0)).toBe(false); expect(finished).not.toHaveBeenCalled();
      f.context.chat![13].variables = { x: 2 };
      await vi.advanceTimersByTimeAsync(11); await waiting;
      expect(finished).toHaveBeenCalledOnce(); expect(observer.hasCompletedUpdate(chatId, 13, 0)).toBe(true);
    } finally { f.controller.dispose(); await f.storage.close(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 2])('does not confirm an unchanged waiting floor for a change on historical MVU floor %i', async firstMvuFloor => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const f = await runtimeFixture([], 15);
    try {
      for (let floorId = firstMvuFloor; floorId < 15; floorId++) f.context.chat![floorId].variables = { x: 1 };
      const read = vi.fn(({ message_id }: { message_id: number }) => f.context.chat![message_id].variables);
      vi.stubGlobal('Mvu', { getMvuData: read });
      const observer = f.controller['observer']; observer.reset(); await f.controller['refresh']();
      const finished = vi.fn(), waiting = observer.waitForUpdate(chatId, 14, 0, 1000).then(finished);
      await vi.advanceTimersByTimeAsync(0); read.mockClear();
      expect([...observer['tracked'].values()].every(item => item.floorId >= 3)).toBe(true);
      f.context.chat![firstMvuFloor].variables = { x: 2 };
      f.events.get('VARIABLE_UPDATE_ENDED')!(); await vi.advanceTimersByTimeAsync(300);
      expect(read).toHaveBeenCalledTimes(49);
      expect(read.mock.calls.filter(([options]) => options.message_id < 3).map(([options]) => options.message_id)).toEqual([firstMvuFloor]);
      expect(observer.hasCompletedUpdate(chatId, 14, 0)).toBe(false); expect(finished).not.toHaveBeenCalled();
      f.context.chat![14].variables = { x: 3 };
      f.events.get('VARIABLE_UPDATE_ENDED')!(); await vi.advanceTimersByTimeAsync(0); await waiting;
      expect(finished).toHaveBeenCalledOnce();
    } finally { f.controller.dispose(); await f.storage.close(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not stale downstream deltas after a semantically identical reextraction with embeddings enabled', async () => {
    const f = await runtimeFixture([], 15);
    try {
      const llm = createDefaultLlmPreset(), embedding = createDefaultEmbeddingPreset();
      await f.controller.updateSettings(settings => ({ ...settings, llmPresets: [llm], activeExtractPresetId: llm.id, embeddingPresets: [embedding], activeEmbeddingPresetId: embedding.id }));
      const extract = vi.spyOn(f.controller['extractor'], 'extract').mockImplementation(async input => {
        const delta = createFloorDelta(input, '{"entities":[{"id":"p0","name":"林","kind":"character","aliases":[],"summary":"保管钥匙"}],"events":[{"id":"key","modality":"FACT","actorIds":["p0"],"targetIds":[],"atom":"林保管银钥匙","verbatimQuotes":[],"salience":1}],"edges":[]}', undefined, logger);
        for (const node of [...delta.upsertEntities, ...delta.upsertEvents, ...delta.evidenceSpans]) node.embedding = [1, 0];
        return delta;
      });
      await f.controller.extractFloor(10);
      const downstream = [deltaAt(11), deltaAt(12)];
      downstream[0].upsertEvents = [openLoop('depends-on-key', 11, [f.controller['deltas'][0].upsertEntities[0].id])];
      await f.storage.saveDeltas(downstream); await f.controller['refresh']();
      const previous = f.controller['deltas'].find(delta => delta.floorId === 10)!;
      expect(previous.upsertEntities[0].embedding).toBeUndefined(); expect(previous.upsertEvents[0].embedding).toBeUndefined();
      const mark = vi.spyOn(f.controller as unknown as { markDownstreamStale: (floorId: number) => Promise<void> }, 'markDownstreamStale');
      await f.controller.reextractFloor(10);
      expect(extract).toHaveBeenCalledTimes(2); expect(mark).not.toHaveBeenCalled();
      expect((await f.storage.getDeltas(chatId)).filter(delta => delta.floorId > 10).every(delta => delta.status === 'ok')).toBe(true);
    } finally { f.controller.dispose(); await f.storage.close(); }
  });

  it('continues BM25 and PPR recall and injects Wire after embedding storage throws UnknownError', async () => {
    const source = deltaAt(0);
    source.upsertEntities = [entity(0)]; source.upsertEvents = [openLoop('saved-key', 0, ['p0'], '林保管银钥匙')];
    const f = await runtimeFixture([source], 5);
    try {
      f.context.chat![4].mes = '银钥匙';
      const embedding = createDefaultEmbeddingPreset();
      await f.controller.updateSettings(settings => ({ ...settings, embeddingPresets: [embedding], activeEmbeddingPresetId: embedding.id, retrieval: { ...settings.retrieval, queryRewriteEnabled: false }, truncation: { ...settings.truncation, mode: 'interceptor', alwaysKeepFloor0: false, keepRecentFloors: 1 }, budget: { ...settings.budget, bridgeMaxFloors: 1 } }));
      const vectors = vi.spyOn(f.storage, 'getEmbeddingsForChat').mockRejectedValue(new DOMException('vectors unavailable', 'UnknownError'));
      const embed = vi.spyOn(f.controller['embeddings'], 'embed'), prompt = vi.spyOn(f.host, 'setMemoryPrompt');
      const lookup = vi.spyOn(retrievalIndex, 'getOrBuildRetrievalIndexWithStatus');
      const lexical = vi.spyOn(BM25FIndex.prototype, 'search'), rank = vi.spyOn(ppr, 'directedPersonalizedPageRank');
      const copy = structuredClone(f.context.chat!);
      await expect(f.controller.generateInterceptor(copy)).resolves.toBeUndefined();
      expect(vectors).toHaveBeenCalledOnce(); expect(embed).not.toHaveBeenCalled(); expect(lookup).toHaveBeenCalledOnce();
      expect(lexical.mock.contexts.filter(index => index === lookup.mock.results[0].value.index.bm25f)).toHaveLength(1); expect(rank).toHaveBeenCalledOnce();
      const result = f.controller.getState().lastRecall!;
      expect(result.usedEmbedding).toBe(false); expect(result.activatedEventIds).toContain('saved-key');
      expect(result.wireText).toContain('林保管银钥匙'); expect(prompt).toHaveBeenLastCalledWith(result.wireText, f.controller.getState().settings);
      expect(copy.length).toBeLessThan(f.context.chat!.length);
      expect(f.context.chat![0].mes).toBe('正文');
      expect(f.controller.getState().toasts.some(toast => toast.level === 'warning' && toast.message.includes('UnknownError'))).toBe(true);
      expect(f.controller.getState().devLogs.some(entry => entry.level === 'warn' && entry.message.includes('向量存储读取失败'))).toBe(true);
    } finally { f.controller.dispose(); await f.storage.close(); }
  });

  it('uses unambiguous embedding and floor tuples for chat and node IDs containing double colons', async () => {
    const storage = new GraphStorage('m2-tuple-collision', new IDBFactory());
    try {
      const a = { ...deltaAt(1), chatId: 'room', key: 'room::1::0' };
      const b = { ...deltaAt(2), chatId: 'room::1::0::event::x', key: 'room::1::0::event::x::2::0' };
      a.upsertEvents = [{ ...openLoop('x::2::0::event::y', 1, []), embedding: [1, 0] }];
      b.upsertEvents = [{ ...openLoop('y', 2, []), embedding: [0, 1] }];
      await storage.saveDeltas([a, b]);
      expect(await storage.getDeltas(a.chatId)).toEqual([a]); expect(await storage.getDeltas(b.chatId)).toEqual([b]);
      const db = await storage['open']();
      const rows = await idbResult<Array<{ key: string; floorKey: string }>>(db.transaction('embeddings').objectStore('embeddings').getAll());
      expect(rows).toHaveLength(2);
      expect(rows.map(row => row.key).sort()).toEqual([a, b].map(delta => JSON.stringify([delta.chatId, delta.floorId, delta.swipeId, 'event', delta.upsertEvents[0].id])).sort());
      expect(rows.map(row => row.floorKey).sort()).toEqual([a, b].map(delta => JSON.stringify([delta.chatId, delta.floorId, delta.swipeId])).sort());
      await storage.saveDelta({ ...a, upsertEvents: [{ ...a.upsertEvents[0], id: 'replacement::node', embedding: [1, 1] }] });
      expect((await storage.getEmbeddingsForChat(a.chatId)).size).toBe(1); expect(await storage.getDeltas(b.chatId)).toEqual([b]);
      await storage.importJson(JSON.stringify({ version: 1, chatId: a.chatId, exportedAt: 0, deltas: [], manualOverrides: createEmptyManualOverrides() }));
      expect((await storage.getEmbeddingsForChat(a.chatId)).size).toBe(0); expect(await storage.getDeltas(b.chatId)).toEqual([b]);
    } finally { await storage.close(); }
  });

  it('copies entity, event and span vectors for each projection without sharing source arrays', () => {
    const first = deltaAt(0), latest = deltaAt(1);
    first.upsertEntities = [{ ...entity(0), embedding: [1, 0] }];
    first.upsertEvents = [{ ...openLoop('vector-copy', 0, ['p0']), embedding: [1, 0] }];
    first.evidenceSpans = [{ id: 'span-copy', floorId: 0, swipeId: 0, role: 'assistant', speaker: '', text: '正文', entityIds: ['p0'], eventIds: ['vector-copy'], embedding: [1, 0] }];
    latest.upsertEntities = [{ ...entity(0), lastFloor: 1, embedding: [0, 1] }];
    const deltas = [first, latest], active = [{ floorId: 0, swipeId: 0 }, { floorId: 1, swipeId: 0 }];
    const a = projectGraph(chatId, active, deltas), b = projectGraph(chatId, active, deltas);
    a.entities.get('p0')!.embedding![0] = 99; a.events.get('vector-copy')!.embedding![0] = 99; a.spans.get('span-copy')!.embedding![0] = 99;
    expect(latest.upsertEntities[0].embedding).toEqual([0, 1]); expect(b.entities.get('p0')!.embedding).toEqual([0, 1]);
    expect(first.upsertEvents[0].embedding).toEqual([1, 0]); expect(b.events.get('vector-copy')!.embedding).toEqual([1, 0]);
    expect(first.evidenceSpans[0].embedding).toEqual([1, 0]); expect(b.spans.get('span-copy')!.embedding).toEqual([1, 0]);
    projectGraph(chatId, active.slice(0, 1), deltas).entities.get('p0')!.embedding![0] = 99;
    expect(first.upsertEntities[0].embedding).toEqual([1, 0]);
    const light = structuredClone(first);
    for (const node of [...light.upsertEntities, ...light.upsertEvents, ...light.evidenceSpans]) delete node.embedding;
    const graph = projectGraph(chatId, active, [light]);
    expect([...graph.entities.values(), ...graph.events.values(), ...graph.spans.values()].every(node => !Object.hasOwn(node, 'embedding'))).toBe(true);
  });
});

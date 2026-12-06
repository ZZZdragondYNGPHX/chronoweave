import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { selectEntitiesForContext, selectEntityContext, selectExtractionContext } from '../src/core/contextSelector';
import { buildExtractionPrompt, createFloorDelta, type ExtractionInput } from '../src/core/extractor';
import { projectGraph } from '../src/core/ledger';
import { planRecallQueries } from '../src/core/queryPlanner';
import { recall } from '../src/core/recall';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { estimateTokens } from '../src/core/wireEncoder';
import { LlmClient } from '../src/core/llmClient';
import { DevLogger } from '../src/core/devLogger';
import { hashText } from '../src/core/hash';
import { MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createEmptyManualOverrides, type EntityNode, type EventNode, type FloorDelta } from '../src/types/graph';
import { createDefaultLlmPreset, createDefaultSettings } from '../src/types/settings';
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
async function runtimeFixture(deltas: FloorDelta[]) {
  const settings = createDefaultSettings(); settings.developer.mirrorToConsole = false;
  const context: StContext = { currentUser: { handle: 'alice' }, chatId: 'scale', chat: Array.from({ length: 60 }, () => ({ mes: '正文' })), extensionSettings: { memograph: settings }, chatMetadata: {} };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const storage = new GraphStorage('scale-regressions', new IDBFactory());
  const controller = new MemoGraphRuntimeController(new HostBridge(), storage);
  await controller.ready;
  controller['deltas'] = deltas;
  return { context, storage, controller };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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

  it('bounds extraction history and prompt tokens while preserving priority context and full-graph validation', () => {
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
    const prompt = buildExtractionPrompt(input);
    const tokens = estimateTokens(prompt.map(message => message.content).join(''));
    const payload = JSON.parse(prompt[1].content);
    expect(tokens).toBeLessThanOrEqual(6500);
    expect(payload.entityRegistry.map((entity: EntityNode) => entity.id)).toEqual(expect.arrayContaining(['p1', 'p2', 'p3']));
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
      const single = vi.spyOn(storage, 'saveDelta'), batch = vi.spyOn(storage, 'saveDeltas');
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
      expect((await storage.getDeltas(chatId)).map(delta => delta.key).sort()).toEqual([...staleKeys].sort());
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
      const save = vi.spyOn(storage, 'saveDeltas').mockRejectedValueOnce(new Error('batch write failed'));
      await expect(controller['markDownstreamStale'](10)).rejects.toThrow('batch write failed');
      expect(deltas.every(delta => delta.status === 'ok')).toBe(true);
      expect(await storage.getDeltas(chatId)).toEqual([]);
      expect(save.mock.calls[0][0]).toHaveLength(3);
      expect(save.mock.calls[0][0][0]).not.toBe(deltas[1]);
      await controller['markDownstreamStale'](10);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]);
      expect((await storage.getDeltas(chatId)).map(delta => delta.key).sort()).toEqual([deltas[1].key, deltas[2].key, distant.key].sort());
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

  it('trims unrelated entities before a long current-character loop under the 6500-token extraction budget', () => {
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
    expect(estimateTokens(prompt.map(message => message.content).join(''))).toBeLessThanOrEqual(6500);
    expect(payload.entityRegistry.length).toBeLessThan(21);
    expect(payload.entityRegistry.map((entity: { id: string }) => entity.id)).toContain('p0');
    expect(payload.existingEvents).toHaveLength(1);
    expect(payload.existingEvents[0]).toMatchObject({ id: event.id, atom: event.atom });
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
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open('scale-recalls', 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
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
      const deltas = dataset(), embedding = Array.from({ length: 128 }, (_, i) => (i + 1) / 129);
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

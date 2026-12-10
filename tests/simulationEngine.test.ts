import { describe, expect, it, vi } from 'vitest';
import { projectGraph } from '../src/core/ledger';
import { evaluateWorldTension } from '../src/core/tensionEngine';
import { applySimulationOverrideAction, buildLocalPulseTick, projectSimulation, reconcileSimulationItem } from '../src/core/simulationLedger';
import { buildSimulationPrompt, parseSimulationResponse, SimulationRunner, type SimulationPromptInput } from '../src/core/simulationRunner';
import { encodeSimulationInjection } from '../src/core/simulationInjector';
import { estimateTokens } from '../src/core/wireEncoder';
import { createDefaultSettings, createDefaultLlmPreset, normalizeQuickButtons, normalizeSimulationSettings } from '../src/types/settings';
import { collectSimulationEntityIds, createDefaultSimulationSettings, createEmptyManualSimulationOverrides, isSimulationEnabledForChat, type SimulationDelta, type SimulationOverrideAction, type SimulationTickRecord, type WorldEventClock } from '../src/types/simulation';
import type { EventNode, FloorDelta } from '../src/types/graph';
import type { LlmClient } from '../src/core/llmClient';
import { DevLogger } from '../src/core/devLogger';

const settings = () => ({ ...createDefaultSimulationSettings(), enabled: true });
const floor = (floorId = 1, swipeId = 0): FloorDelta => ({ key: `c::${floorId}::${swipeId}`, chatId: 'c', floorId, swipeId, inputHash: '', proseHash: 'p', mvuHash: '', extractedAt: 1, status: 'ok', upsertEntities: [], upsertEvents: [], upsertEdges: [], invalidateEdgeIds: [], resolveLoopIds: [], evidenceSpans: [] });
const event = (overrides: Partial<EventNode> = {}): EventNode => ({ id: 'fact', floorId: 1, swipeId: 0, modality: 'FACT', actorIds: ['npc'], targetIds: [], atom: '行动', salience: 0.2, verbatimQuotes: [], ...overrides });
const clock = (overrides: Partial<WorldEventClock> = {}): WorldEventClock => ({ id: 'clock', title: '暴雨', summary: '桥头出现涨水迹象', observableSummary: '桥头出现涨水迹象', status: 'active', visibility: 'surfaced', involvedEntityIds: ['npc'], progress: 20, ...overrides });
const tick = (overrides: Partial<SimulationTickRecord> = {}): SimulationTickRecord => ({ id: 'tick', mode: 'ripple', createdAt: 1, status: 'ok', tension: { value: 0, reasons: [] }, npcAgendas: [], factionStates: [], eventClocks: [clock()], causalBeats: [], triggeredSeedIds: [], ...overrides });
const simDelta = (floorId = 1, swipeId = 0, overrides: Partial<SimulationDelta> = {}): SimulationDelta => ({ key: `c::${floorId}::${swipeId}`, chatId: 'c', floorId, swipeId, ticks: [tick()], ...overrides });
const setup = (deltas: SimulationDelta[] = []) => {
  const config = settings(), paths = [{ floorId: 1, swipeId: 0 }], graph = projectGraph('c', paths, [floor()]);
  const simulation = projectSimulation('c', paths, deltas, createEmptyManualSimulationOverrides(), graph, config);
  return { settings: config, graph, simulation, delta: floor() };
};
const promptInput = (): SimulationPromptInput => ({ ...setup(), chatId: 'c', floorId: 1, swipeId: 0, mode: 'ripple', shockEntityIds: ['npc'], triggeredSeedIds: [], now: 42 });

describe('simulation settings', () => {
  it('preserves independent defaults and existing settings exports', () => {
    const a = createDefaultSettings(), b = createDefaultSettings();
    expect(a.quickButtons).toEqual({ extract: true, reextract: true, simulate: true });
    a.simulation.modules.dynamicEvents = false;
    expect(b.simulation.modules.dynamicEvents).toBe(true);
    expect(b.simulation.enabled).toBe(false);
  });
  it.each([undefined, null, [], 4, 'invalid'])('normalizes invalid inputs %s', value => {
    expect(normalizeSimulationSettings(value)).toEqual(createDefaultSimulationSettings());
    expect(normalizeQuickButtons(value)).toEqual({ extract: true, reextract: true, simulate: true });
  });
  it('normalizes every setting without truthy coercion or shared arrays', () => {
    const normalized = normalizeSimulationSettings({ enabled: 'true', autoEnabled: false, disabledChatIds: ['a', 'a', null, ''], presetId: 'p', sensitivity: 'keen', injectStyle: 'silent', injectTokenBudget: -2, modules: { npcAutonomy: false, dynamicEvents: 'false' } });
    expect(normalized).toMatchObject({ enabled: false, autoEnabled: false, disabledChatIds: ['a'], presetId: 'p', sensitivity: 'keen', injectStyle: 'silent', injectTokenBudget: 0, modules: { npcAutonomy: false, dynamicEvents: true } });
    expect(normalizeQuickButtons({ extract: false, simulate: 'false' })).toEqual({ extract: false, reextract: true, simulate: true });
    expect(normalizeSimulationSettings({ injectTokenBudget: NaN }).injectTokenBudget).toBe(600);
  });
  it('uses a single per-chat enabled predicate', () => {
    const config = settings(); config.disabledChatIds = ['off'];
    expect(isSimulationEnabledForChat(config, 'c')).toBe(true);
    for (const id of [null, '', 'off']) expect(isSimulationEnabledForChat(config, id)).toBe(false);
    config.enabled = false; expect(isSimulationEnabledForChat(config, 'c')).toBe(false);
  });
});

describe('independent manual operation lifecycles', () => {
  it('isolates edits, locks, vetoes and visibility across A/B, including inverse actions', () => {
    const input = setup([simDelta()]), base = [{ floorId: 1, swipeId: 0 }];
    const a = [...base, { floorId: 2, swipeId: 0 }], b = [...base, { floorId: 2, swipeId: 1 }];
    let overrides = createEmptyManualSimulationOverrides();
    const project = (paths: typeof a) => projectSimulation('c', paths, [simDelta()], overrides, input.graph, input.settings);
    const act = (paths: typeof a, action: SimulationOverrideAction) => { overrides = applySimulationOverrideAction(overrides, action, project(paths)); };
    act(a, { type: 'edit', group: 'eventClocks', id: 'clock', patch: { summary: 'A 的内部摘要' } });
    act(a, { type: 'lock', group: 'eventClocks', id: 'clock', locked: true });
    act(a, { type: 'veto', group: 'eventClocks', id: 'clock', vetoed: true });
    act(b, { type: 'lock', group: 'eventClocks', id: 'clock', locked: false });
    act(b, { type: 'veto', group: 'eventClocks', id: 'clock', vetoed: false });
    act(b, { type: 'visibility', group: 'eventClocks', id: 'clock', visibility: 'rumor' });
    expect(project(a).eventClocks.get('clock')).toMatchObject({ summary: 'A 的内部摘要', locked: true, status: 'vetoed', visibility: 'surfaced' });
    expect(project(b).eventClocks.get('clock')).toMatchObject({ summary: clock().summary, locked: false, status: 'active', visibility: 'rumor' });
    expect(project(base).eventClocks.get('clock')).toMatchObject({ summary: clock().summary, status: 'active', visibility: 'surfaced' });
    const operations = [...overrides.patches, ...overrides.lockedSnapshots, ...overrides.vetoes, ...overrides.visibilityOverrides];
    expect(new Set(operations.map(op => op.createdAt)).size).toBe(operations.length);
    expect(overrides.patches[0].sourcePath).toEqual(a);
  });

  it('cancels seeds only on the cancellation branch without changing their creation records', () => {
    const input = setup(), base = input.simulation.activeFloorSwipes;
    let overrides = applySimulationOverrideAction(input.simulation.manualOverrides, { type: 'addSeed', seed: {
      id: 's', instruction: '风暴', involvedEntityIds: [], status: 'pending', visibility: 'latent',
    } }, input.simulation);
    const original = structuredClone(overrides.directorSeeds[0]);
    const a = [...base, { floorId: 2, swipeId: 0 }], b = [...base, { floorId: 2, swipeId: 1 }];
    const project = (paths: typeof a) => projectSimulation('c', paths, [], overrides, input.graph, input.settings);
    overrides = applySimulationOverrideAction(overrides, { type: 'cancelSeed', id: 's' }, project(a));
    expect(overrides.directorSeeds[0]).toEqual(original);
    expect(project(a).directorSeeds[0].status).toBe('cancelled');
    expect(project(b).directorSeeds[0].status).toBe('pending');
    expect(project(base).directorSeeds[0].status).toBe('pending');
  });

  it('gives every independent pulse, ripple and epoch a unique monotonic tick identity', () => {
    const input = promptInput();
    const ticks = [buildLocalPulseTick({ ...input, delta: input.delta! }), buildLocalPulseTick({ ...input, delta: input.delta! }), parseSimulationResponse('{}', input),
      parseSimulationResponse('{}', input), parseSimulationResponse('{}', { ...input, mode: 'epoch' }), parseSimulationResponse('{}', { ...input, mode: 'epoch' })];
    expect(new Set(ticks.map(tick => tick.id)).size).toBe(6);
    for (let index = 1; index < ticks.length; index++) expect(ticks[index].createdAt).toBeGreaterThan(ticks[index - 1].createdAt);
    expect(parseSimulationResponse('{}', { ...input, retryTickId: ticks[2].id }).id).toBe(ticks[2].id);
    expect(buildLocalPulseTick({ ...input, delta: input.delta!, retryTickId: ticks[0].id }).id).toBe(ticks[0].id);
  });

  it.each([true, false])('replays same-floor manual and tick time in creation order (manual first: %s)', manualFirst => {
    const input = promptInput();
    let overrides = createEmptyManualSimulationOverrides();
    let generated: SimulationTickRecord;
    const manual = () => { overrides = applySimulationOverrideAction(overrides, { type: 'timeAdvance', advance: { days: 4 } }, input.simulation); };
    if (manualFirst) manual();
    generated = parseSimulationResponse('{"timeAdvance":{"jump":"多年后","slot":"夜"}}', input);
    if (!manualFirst) manual();
    const projected = projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta(1, 0, { ticks: [generated] })], overrides, input.graph, input.settings);
    expect(projected.effectiveClock).toMatchObject({ phase: 2, day: manualFirst ? 1 : 5 });
    expect(projected.effectiveClock?.slot).toBe(manualFirst ? '夜' : undefined);
  });
});

describe('memory dependency and entity invariants', () => {
  it.each(['PLAN', 'CLAIM'] as const)('uses the active memory projection to close a %s open loop and rolls back on Swipe', modality => {
    const input = setup(), first = floor(), second = floor(2);
    first.upsertEvents = [event({ modality, openLoop: { id: 'loop', description: '', triggerCondition: '', status: 'open' } })];
    const source = simDelta(1, 0, { ticks: [tick({ eventClocks: [clock({ linkedOpenLoopId: 'loop' })] })] });
    const paths = [...input.simulation.activeFloorSwipes, { floorId: 2, swipeId: 0 }];
    for (const [status, expected] of [['resolved', 'resolved'], ['broken', 'diverged']] as const) {
      second.resolveLoopIds = [{ eventId: 'fact', status, resolvedAtFloor: 2 }];
      const graph = projectGraph('c', paths, [first, second]);
      expect(projectSimulation('c', paths, [source], createEmptyManualSimulationOverrides(), graph, input.settings).eventClocks.get('clock')?.status).toBe(expected);
      const other = [paths[0], { floorId: 2, swipeId: 1 }];
      expect(projectSimulation('c', other, [source], createEmptyManualSimulationOverrides(), projectGraph('c', other, [first, second]), input.settings).eventClocks.get('clock')?.status).toBe('active');
    }
  });

  it.each([
    ['FACT', 'CLAIM', 2, 1, 'ref', false],
    ['CLAIM', 'FACT', 1, 2, 'other', true],
    ['CLAIM', 'FACT', 1, 2, 'ref', true],
    ['FACT', 'FACT', 2, 1, 'ref', false],
    ['FACT', 'FACT', 2, 1, 'other', false],
    ['FACT', 'FACT', 1, 2, 'other', true],
    ['FACT', 'FACT', 1, 2, 'ref', true],
    ['FACT', 'FACT', 1, 1, 'other', true],
    ['FACT', 'FACT', 1, 1, 'ref', false],
    ['CLAIM', 'BELIEF', 1, 2, 'other', false],
  ] as const)('judges contradiction %s/%s floors %s/%s from %s as divergence=%s', (refModality, otherModality, refFloor, otherFloor, fromId, diverged) => {
    const { graph } = setup();
    graph.events.set('ref', event({ id: 'ref', modality: refModality, floorId: refFloor }));
    graph.events.set('other', event({ id: 'other', modality: otherModality, floorId: otherFloor }));
    graph.edges.set('x', { id: 'x', kind: 'CONTRADICTS', fromId, toId: fromId === 'ref' ? 'other' : 'ref', label: '', sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2, weight: 1 });
    const item = clock({ sourceEventIds: ['ref'] });
    expect(reconcileSimulationItem(item, graph).status).toBe(diverged ? 'diverged' : 'active');
    expect(reconcileSimulationItem(clock({ sourceEventIds: ['ref', 'other'] }), graph).status).toBe('active');
    graph.edges.get('x')!.invalidAtFloor = 3;
    expect(reconcileSimulationItem(item, graph).status).toBe('active');
  });

  it('keeps structural dependencies through prompt compaction and omitted updates, allowing explicit release', () => {
    const input = promptInput();
    input.graph.edges.set('state', { id: 'state', kind: 'STATE', fromId: 'npc', toId: 'place', label: '在城中', detail: '仍在城中', sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 });
    const original = { ...clock({ id: 'beat', requiredStateEdgeIds: ['state'], sourceEventIds: ['premise'], linkedOpenLoopId: 'loop' }), causeEventIds: ['cause'] };
    const first = tick({ id: 'first', eventClocks: [], causalBeats: [original] });
    const project = (ticks: SimulationTickRecord[]) => projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta(1, 0, { ticks })], createEmptyManualSimulationOverrides(), input.graph, input.settings);
    input.simulation = project([first]);
    const messages = buildSimulationPrompt(input), payload = JSON.parse(messages[1].content);
    expect(payload.causalBeats[0]).toMatchObject({ requiredStateEdgeIds: ['state'], sourceEventIds: ['premise'], causeEventIds: ['cause'], linkedOpenLoopId: 'loop' });
    expect(payload.stateEdges).toEqual([{ id: 'state', fromId: 'npc', toId: 'place', label: '在城中', detail: '仍在城中' }]);
    const update = parseSimulationResponse(JSON.stringify({ causalBeats: [{ id: 'beat', summary: '继续推进', visibility: 'latent', involvedEntityIds: ['npc'] }] }), input);
    expect(project([update, first]).causalBeats.get('beat')).toMatchObject({ requiredStateEdgeIds: ['state'], sourceEventIds: ['premise'], causeEventIds: ['cause'], linkedOpenLoopId: 'loop', summary: '继续推进' });
    input.graph.edges.delete('state');
    expect(project([first, update]).causalBeats.get('beat')?.status).toBe('diverged');
    const release = parseSimulationResponse(JSON.stringify({ causalBeats: [{ id: 'beat', summary: '解除依赖', visibility: 'latent', involvedEntityIds: [], requiredStateEdgeIds: [], sourceEventIds: [], causeEventIds: [], linkedOpenLoopId: '' }] }), input);
    expect(project([first, update, release]).causalBeats.get('beat')).toMatchObject({ status: 'active', requiredStateEdgeIds: [], sourceEventIds: [], causeEventIds: [], linkedOpenLoopId: '' });
  });

  it('matches NPC and faction entityId in tension, ripple selection and injection priority', () => {
    const input = promptInput();
    input.delta!.upsertEvents = [event({ actorIds: ['npc', 'faction'] })];
    input.simulation.npcAgendas.set('zNpc', { ...clock({ id: 'zNpc', involvedEntityIds: [] }), entityId: 'npc', goal: '秘密目标', offstage: true });
    input.simulation.factionStates.set('zFaction', { ...clock({ id: 'zFaction', involvedEntityIds: [] }), entityId: 'faction', stance: '秘密立场' });
    expect(collectSimulationEntityIds(input.simulation.npcAgendas.get('zNpc')!)).toEqual(['npc']);
    expect(evaluateWorldTension({ ...input, delta: input.delta! }).reasons.map(reason => reason.description)).toEqual(['波及离场人物', '牵动势力局势']);
    input.shockEntityIds = ['npc', 'faction'];
    const payload = JSON.parse(buildSimulationPrompt(input)[1].content);
    expect(payload.npcAgendas.map((item: { id: string }) => item.id)).toEqual(['zNpc']);
    expect(payload.factionStates.map((item: { id: string }) => item.id)).toEqual(['zFaction']);
    input.simulation.eventClocks.set('aUnrelated', clock({ id: 'aUnrelated', involvedEntityIds: [] }));
    expect(encodeSimulationInjection({ ...input, activeEntityIds: ['npc', 'faction'] }).injectedItemIds).toEqual(['zFaction', 'zNpc', 'aUnrelated']);
  });

  it.each(['ripple', 'epoch'] as const)('validates only the bounded seeds actually offered in the %s prompt', mode => {
    const input = { ...promptInput(), mode };
    input.simulation.directorSeeds = Array.from({ length: 40 }, (_, index) => ({ id: `s${index}`, instruction: '风暴', status: 'pending', visibility: 'latent', involvedEntityIds: [] }));
    input.triggeredSeedIds = input.simulation.directorSeeds.map(seed => seed.id);
    const ids = JSON.parse(buildSimulationPrompt(input)[1].content).directorSeeds.map((seed: { id: string }) => seed.id);
    expect(ids).toHaveLength(mode === 'epoch' ? 32 : 12);
    expect(parseSimulationResponse(JSON.stringify({ triggeredSeedIds: [...input.triggeredSeedIds, 'invented'] }), input).triggeredSeedIds).toEqual(ids);
  });
});

describe('observable text serialization boundary', () => {
  it.each(['rumor', 'surfaced'] as const)('never falls back to any group internal summary for %s items', visibility => {
    const input = promptInput();
    const common = { id: 'npc', summary: '内部秘密：密谋刺杀', status: 'active', visibility, involvedEntityIds: [] };
    const parsed = parseSimulationResponse(JSON.stringify({
      npcAgendas: [{ ...common, entityId: 'npc', goal: '内部目标', offstage: true }],
      factionStates: [{ ...common, id: 'faction', entityId: 'faction', stance: '内部立场', observableSummary: '  ' }],
      eventClocks: [{ ...common, id: 'event', title: '秘密事件', progress: 20 }],
      causalBeats: [{ ...common, id: 'beat', causeEventIds: [], observableSummary: '  ' }],
    }), input);
    input.simulation = projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta(1, 0, { ticks: [parsed] })], createEmptyManualSimulationOverrides(), input.graph, input.settings);
    expect(encodeSimulationInjection(input)).toMatchObject({ promptText: '', estimatedTokens: 0, injectedItemIds: [] });
    for (const group of ['npcAgendas', 'factionStates', 'eventClocks', 'causalBeats'] as const) {
      for (const item of input.simulation[group].values()) item.observableSummary = '窗外传来脚步声';
    }
    const encoded = encodeSimulationInjection(input);
    expect(encoded.injectedItemIds).toHaveLength(4);
    expect(encoded.promptText).not.toMatch(/内部|秘密|密谋|刺杀/);
    expect(buildSimulationPrompt(input)[0].content).toContain('凡输出 rumor 或 surfaced，必须填写不含内部动机与幕后秘密的 observableSummary');
  });
});

describe('deterministic local tension', () => {
  it('does not accumulate low-salience daily activity or consume existing tension', () => {
    const input = setup(); input.delta.upsertEvents = [event()]; input.simulation.tension.value = 45;
    expect(evaluateWorldTension(input)).toMatchObject({ mode: 'idle', nextTension: { value: 45 }, reasons: [{ kind: 'routine', delta: 0 }] });
    expect(evaluateWorldTension(input)).toEqual(evaluateWorldTension(input));
  });
  it.each([['calm', 75], ['balanced', 50], ['keen', 30]] as const)('applies the %s threshold at %s', (sensitivity, threshold) => {
    const input = setup(); input.settings.sensitivity = sensitivity; input.delta.upsertEvents = [event({ salience: 0.6 })];
    input.simulation.tension.value = threshold - 13; expect(evaluateWorldTension(input).mode).toBe('pulse');
    input.simulation.tension.value++; expect(evaluateWorldTension(input).mode).toBe('ripple');
  });
  it('activates pending director seeds even on quiet floors away from their entities', () => {
    const input = setup();
    input.simulation.directorSeeds = [{ id: 's', instruction: 'world change', involvedEntityIds: ['far'], visibility: 'latent', status: 'pending' }];
    expect(evaluateWorldTension(input)).toMatchObject({ mode: 'pulse', triggeredSeedIds: ['s'], nextTension: { value: 30 } });
  });
  it('high-energy factual shocks cross balanced threshold and ignore recent cooldown', () => {
    const input = setup(); input.delta.upsertEvents = [event({ salience: 1 })]; input.simulation.tension.lastLlmFloorId = 0;
    expect(evaluateWorldTension(input)).toMatchObject({ mode: 'ripple', shockEntityIds: ['npc'], nextTension: { value: 70 } });
    input.delta.upsertEvents[0].modality = 'BELIEF'; expect(evaluateWorldTension(input).nextTension.value).toBe(0);
  });
  it('accumulates moderate changes across floors and damps recent model activity', () => {
    const input = setup(); input.delta.upsertEvents = [event({ salience: 0.6 })];
    for (let i = 0; i < 4; i++) input.simulation.tension = evaluateWorldTension(input).nextTension;
    expect(input.simulation.tension.value).toBe(48); expect(evaluateWorldTension(input).mode).toBe('ripple');
    input.simulation.tension.lastLlmFloorId = 0;
    expect(evaluateWorldTension(input).nextTension.value).toBe(40);
  });
  it.each([{ days: 3 }, { days: 5 }, { jump: '数月以后' }])('directly triggers epoch for %s', timeMark => {
    const input = setup(); input.delta.timeMark = timeMark;
    expect(evaluateWorldTension(input).mode).toBe('epoch');
  });
  it('distinguishes a day from a slot and respects disabled time processing', () => {
    const input = setup(); input.delta.timeMark = { days: 1 }; expect(evaluateWorldTension(input).nextTension.value).toBe(35);
    input.delta.timeMark = { slot: '夜' }; expect(evaluateWorldTension(input).nextTension.value).toBe(8);
    input.settings.modules.timeProgression = false; input.delta.timeMark = { jump: '十年' };
    expect(evaluateWorldTension(input).mode).toBe('idle');
  });
  it('adds state, open-loop, active-event, offstage-NPC, faction and seed resonance', () => {
    const input = setup([simDelta()]); input.delta.upsertEvents = [event({ openLoop: { id: 'l', description: '', triggerCondition: '', status: 'open' } })];
    input.delta.upsertEdges = [{ id: 's', kind: 'STATE', fromId: 'npc', toId: 'place', label: '', sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 }];
    input.simulation.npcAgendas.set('n', { ...clock({ id: 'n' }), entityId: 'npc', goal: 'g', offstage: true });
    input.simulation.factionStates.set('f', { ...clock({ id: 'f' }), entityId: 'faction', stance: 'g' });
    input.simulation.directorSeeds = [{ id: 'seed', instruction: '暗潮', status: 'pending', visibility: 'latent', involvedEntityIds: ['npc'] }];
    const result = evaluateWorldTension(input);
    expect(result.nextTension.value).toBe(100); expect(result.triggeredSeedIds).toEqual(['seed']);
    expect(result.reasons.map(reason => reason.kind)).toEqual(['causal', 'causal', 'resonance', 'resonance', 'resonance', 'seed']);
  });
});

describe('branch-bound projection and manual actions', () => {
  it('replays floors in ascending order, ignores other swipes/chats and error ticks', () => {
    const input = setup(), paths = [{ floorId: 2, swipeId: 0 }, { floorId: 1, swipeId: 0 }];
    const projected = projectSimulation('c', paths, [simDelta(2, 0, { ticks: [tick({ eventClocks: [clock({ summary: 'later' })] })] }), simDelta(), simDelta(1, 1), { ...simDelta(), chatId: 'other' }], createEmptyManualSimulationOverrides(), input.graph, input.settings);
    expect(projected.eventClocks.get('clock')?.summary).toBe('later');
    expect(projected.ticks).toHaveLength(2);
    expect(setup([simDelta(1, 0, { ticks: [tick({ status: 'error' })] })]).simulation.eventClocks.size).toBe(0);
  });
  it('rolls back future deltas when an earlier source Swipe changes', () => {
    const input = setup(), overrides = createEmptyManualSimulationOverrides();
    const later = simDelta(2, 0, { sourcePath: [{ floorId: 1, swipeId: 0 }, { floorId: 2, swipeId: 0 }] });
    const changed = projectSimulation('c', [{ floorId: 1, swipeId: 1 }, { floorId: 2, swipeId: 0 }], [later], overrides, input.graph, input.settings);
    expect(changed.eventClocks.size).toBe(0);
    expect(projectSimulation('c', [], [simDelta(), later], overrides, input.graph, input.settings).ticks).toEqual([]);
  });
  it('locks a snapshot against later ticks and removes it with its original branch', () => {
    const input = setup([simDelta()]);
    const overrides = applySimulationOverrideAction(input.simulation.manualOverrides, { type: 'lock', group: 'eventClocks', id: 'clock', locked: true }, input.simulation);
    const later = simDelta(2, 0, { ticks: [tick({ eventClocks: [clock({ summary: 'overwrite' })] })] });
    const paths = [{ floorId: 1, swipeId: 0 }, { floorId: 2, swipeId: 0 }];
    expect(projectSimulation('c', paths, [simDelta(), later], overrides, input.graph, input.settings).eventClocks.get('clock')).toMatchObject({ summary: clock().summary, locked: true });
    expect(projectSimulation('c', [{ floorId: 1, swipeId: 1 }], [simDelta()], overrides, input.graph, input.settings).eventClocks.size).toBe(0);
    expect(projectSimulation('c', paths, [], overrides, input.graph, input.settings).eventClocks.size).toBe(0);
  });
  it('reverts tick-scoped tension, seed consumption and clocks along with branch state', () => {
    const input = setup(), paths = [{ floorId: 1, swipeId: 1 }, { floorId: 2, swipeId: 0 }];
    const scoped = tick({ sourcePath: [{ floorId: 1, swipeId: 0 }, { floorId: 2, swipeId: 0 }], tension: { value: 90, reasons: [] }, timeAdvance: { days: 9 }, triggeredSeedIds: ['s'] });
    const overrides = createEmptyManualSimulationOverrides();
    overrides.directorSeeds = [{ id: 's', instruction: 'storm', status: 'pending', visibility: 'latent', involvedEntityIds: [] }];
    const projected = projectSimulation('c', paths, [simDelta(2, 0, { ticks: [scoped] })], overrides, input.graph, input.settings);
    expect(projected.eventClocks.size).toBe(0); expect(projected.tension.value).toBe(0);
    expect(projected.effectiveClock).toBeUndefined(); expect(projected.directorSeeds[0].status).toBe('pending');
  });
  it('removes stale locked flags from later local ticks after unlocking', () => {
    const input = setup(), item = clock({ locked: true });
    const projected = projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta(1, 0, { ticks: [tick({ eventClocks: [item] })] })], createEmptyManualSimulationOverrides(), input.graph, input.settings);
    expect(projected.eventClocks.get('clock')?.locked).toBe(false);
  });
  it.each([{ days: -1, slot: '夜' }, { days: 1.5 }, {}])('rejects invalid manual time advances %j', advance => {
    const input = setup();
    expect(() => applySimulationOverrideAction(input.simulation.manualOverrides, { type: 'timeAdvance', advance: advance as never }, input.simulation)).toThrow();
  });
  it('applies edit, visibility, veto and unlock actions without mutating inputs', () => {
    const input = setup([simDelta()]), original = createEmptyManualSimulationOverrides();
    let overrides = applySimulationOverrideAction(original, { type: 'edit', group: 'eventClocks', id: 'clock', patch: { summary: 'edited', id: 'bad' } }, input.simulation);
    overrides = applySimulationOverrideAction(overrides, { type: 'visibility', group: 'eventClocks', id: 'clock', visibility: 'rumor' }, input.simulation);
    overrides = applySimulationOverrideAction(overrides, { type: 'veto', group: 'eventClocks', id: 'clock', vetoed: true }, input.simulation);
    expect(projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta()], overrides, input.graph, input.settings).eventClocks.get('clock')).toMatchObject({ id: 'clock', summary: 'edited', visibility: 'rumor', status: 'vetoed' });
    expect(original).toEqual(createEmptyManualSimulationOverrides());
    overrides = applySimulationOverrideAction(overrides, { type: 'veto', group: 'eventClocks', id: 'clock', vetoed: false }, input.simulation);
    expect(projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta()], overrides, input.graph, input.settings).eventClocks.get('clock')?.status).toBe('active');
    overrides = applySimulationOverrideAction(overrides, { type: 'lock', group: 'eventClocks', id: 'clock', locked: false }, input.simulation);
    expect(overrides.lockedSnapshots.at(-1)).toMatchObject({ locked: false });
  });
  it('creates/cancels branch-scoped seeds and marks only replayed triggers', () => {
    const input = setup();
    let overrides = applySimulationOverrideAction(input.simulation.manualOverrides, { type: 'addSeed', seed: { id: 's', instruction: '风暴', status: 'pending', visibility: 'latent', involvedEntityIds: [] } }, input.simulation);
    expect(() => applySimulationOverrideAction(overrides, { type: 'addSeed', seed: overrides.directorSeeds[0] }, input.simulation)).toThrow('重复');
    const projected = projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta(1, 0, { ticks: [tick({ triggeredSeedIds: ['s'] })] })], overrides, input.graph, input.settings);
    expect(projected.directorSeeds[0].status).toBe('triggered');
    expect(projectSimulation('c', [], [], overrides, input.graph, input.settings).directorSeeds).toEqual([]);
    overrides = applySimulationOverrideAction(overrides, { type: 'cancelSeed', id: 's' }, input.simulation);
    expect(overrides.directorSeeds[0].status).toBe('pending');
    expect(projectSimulation('c', input.simulation.activeFloorSwipes, [], overrides, input.graph, input.settings).directorSeeds[0].status).toBe('cancelled');
  });
  it('lets factual open-loop resolution override locked predictions locally and in projection', () => {
    const input = setup([simDelta(1, 0, { ticks: [tick({ eventClocks: [clock({ linkedOpenLoopId: 'loop' })] })] })]);
    const overrides = applySimulationOverrideAction(input.simulation.manualOverrides, { type: 'lock', group: 'eventClocks', id: 'clock', locked: true }, input.simulation);
    input.graph.events.set('fact', event({ openLoop: { id: 'loop', description: '', triggerCondition: '', status: 'resolved' } }));
    expect(buildLocalPulseTick(input).eventClocks[0].status).toBe('resolved');
    expect(projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta()], overrides, input.graph, input.settings).eventClocks.get('clock')?.status).toBe('resolved');
  });
  it.each(['contradiction', 'invalidState', 'brokenLoop'])('marks %s as diverged, never rewriting memory', kind => {
    const source = clock({ sourceEventIds: ['fact'], requiredStateEdgeIds: kind === 'invalidState' ? ['state'] : [], linkedOpenLoopId: kind === 'brokenLoop' ? 'loop' : undefined });
    const input = setup([simDelta(1, 0, { ticks: [tick({ eventClocks: [source] })] })]);
    if (kind === 'invalidState') {
      input.graph.edges.set('state', { id: 'state', fromId: 'npc', toId: 'place', kind: 'STATE', label: '', sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 });
      input.simulation = projectSimulation('c', input.simulation.activeFloorSwipes, [simDelta(1, 0, { ticks: [tick({ eventClocks: [source] })] })], createEmptyManualSimulationOverrides(), input.graph, input.settings);
      input.graph.edges.delete('state');
    }
    input.graph.events.set('fact', event({ openLoop: { id: 'loop', description: '', triggerCondition: '', status: 'broken' } }));
    if (kind === 'contradiction') {
      input.graph.events.set('counterfact', event({ id: 'counterfact', floorId: 2 }));
      input.graph.edges.set('x', { id: 'x', fromId: 'counterfact', toId: 'fact', kind: 'CONTRADICTS', label: '', sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2, weight: 1 });
    }
    expect(buildLocalPulseTick(input).eventClocks[0]?.status).toBe('diverged');
    expect(input.graph.events.get('fact')?.atom).toBe('行动');
  });
  it('uses manual time offsets until a later explicit prose clock advances', () => {
    const input = setup(), d1 = floor(); d1.timeMark = { slot: '晨' };
    const paths = [{ floorId: 1, swipeId: 0 }, { floorId: 2, swipeId: 0 }];
    const offsets = applySimulationOverrideAction(input.simulation.manualOverrides, { type: 'timeAdvance', advance: { days: 10 } }, input.simulation);
    expect(projectSimulation('c', paths, [], offsets, projectGraph('c', paths, [d1, floor(2)]), input.settings).effectiveClock?.day).toBe(11);
    const d2 = floor(2); d2.timeMark = { days: 1, slot: '午' };
    expect(projectSimulation('c', paths, [], offsets, projectGraph('c', paths, [d1, d2]), input.settings).effectiveClock?.label).toBe('D2·午');
    expect(projectSimulation('c', [], [], offsets, projectGraph('c', [], []), input.settings).effectiveClock).toBeUndefined();
  });
});

describe('module-scoped prompts and response parsing', () => {
  it('includes related cognitive edges and excludes unrelated ripple entities', () => {
    const input = promptInput();
    input.graph.entities.set('npc', { id: 'npc', name: '林', kind: 'character', summary: '', aliases: [], firstFloor: 1, lastFloor: 1 });
    input.graph.entities.set('far', { id: 'far', name: '远人', kind: 'character', summary: '', aliases: [], firstFloor: 1, lastFloor: 1 });
    for (const kind of ['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'] as const) input.graph.edges.set(kind, { id: kind, kind, fromId: 'npc', toId: 'secret', label: kind, sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 });
    const payload = JSON.parse(buildSimulationPrompt(input)[1].content);
    expect(payload.knowledgeGaps.map((edge: { kind: string }) => edge.kind)).toEqual(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
    expect(payload.entities.map((entity: { id: string }) => entity.id)).toEqual(['npc']);
    input.mode = 'epoch'; expect(JSON.parse(buildSimulationPrompt(input)[1].content).entities).toHaveLength(2);
  });
  it.each([['causalRipple', 'causalBeats'], ['npcAutonomy', 'npcAgendas'], ['factionDynamics', 'factionStates'], ['dynamicEvents', 'eventClocks'], ['timeProgression', 'timeAdvance']] as const)('removes all %s module input/output instructions and ignores its response', (module, field) => {
    const input = promptInput(); input.settings.modules[module] = false; input.timeAdvance = { days: 5 };
    const messages = buildSimulationPrompt(input);
    expect(messages.map(message => message.content).join('\n')).not.toContain(`"${field}"`);
    expect(parseSimulationResponse(JSON.stringify({ [field]: 'invalid disabled output' }), input)[field]).toEqual(field === 'timeAdvance' ? undefined : []);
  });
  it('bounds module records and text and excludes stored branch history from model input', () => {
    const input = promptInput();
    for (let index = 0; index < 100; index++) input.simulation.eventClocks.set(String(index), clock({ id: String(index), summary: 'x'.repeat(5000), sourcePath: Array.from({ length: 1000 }, (_, floorId) => ({ floorId, swipeId: 0 })) }));
    const payload = JSON.parse(buildSimulationPrompt(input)[1].content);
    expect(payload.eventClocks).toHaveLength(16); expect(payload.eventClocks[0].summary).toHaveLength(300);
    expect(payload.eventClocks[0]).not.toHaveProperty('sourcePath');
    input.mode = 'epoch'; expect(JSON.parse(buildSimulationPrompt(input)[1].content).eventClocks).toHaveLength(48);
  });
  it('uses current scene actors when explicit active IDs and shocks are absent', () => {
    const input = promptInput(); input.shockEntityIds = [];
    input.graph.events.set('fact', event());
    input.graph.entities.set('npc', { id: 'npc', name: '林', kind: 'character', summary: '', aliases: [], firstFloor: 1, lastFloor: 1 });
    expect(JSON.parse(buildSimulationPrompt(input)[1].content).entities.map((entity: { id: string }) => entity.id)).toEqual(['npc']);
  });
  it('returns no prompt for a disabled chat or all-disabled modules', () => {
    const input = promptInput(); input.settings.disabledChatIds = ['c']; expect(buildSimulationPrompt(input)).toEqual([]);
    input.settings.disabledChatIds = []; for (const key of Object.keys(input.settings.modules) as Array<keyof typeof input.settings.modules>) input.settings.modules[key] = false;
    expect(buildSimulationPrompt(input)).toEqual([]);
  });
  it('parses fenced JSON after thinking, clamps progress and defaults invalid visibility to latent', () => {
    const input = promptInput(), raw = '<think>{fake}</think>\n```json\n' + JSON.stringify({ eventClocks: [{ ...clock(), progress: 200, visibility: 'secret' }] }) + '\n```';
    const parsed = parseSimulationResponse(raw, input);
    expect(parsed.createdAt).toBeGreaterThanOrEqual(42);
    expect(parsed).toMatchObject({ mode: 'ripple', tension: { lastLlmFloorId: 1 }, eventClocks: [{ progress: 100, visibility: 'latent' }] });
    expect(parseSimulationResponse('<thought>分析</thought>' + JSON.stringify({ eventClocks: [{ ...clock(), progress: -2 }] }), input).eventClocks[0].progress).toBe(0);
  });
  it.each(['no json', '{', '{"eventClocks":{}}', '{"eventClocks":[{}]}', JSON.stringify({ eventClocks: [{ ...clock(), progress: '1' }] }), JSON.stringify({ eventClocks: [clock(), clock()] })])('rejects malformed enabled output %s', raw => {
    expect(() => parseSimulationResponse(raw, promptInput())).toThrow();
  });
  it('accepts only eligible seed IDs and records explicit manual epoch time', () => {
    const input = promptInput(); input.mode = 'epoch'; input.timeAdvance = { days: 7 };
    input.simulation.directorSeeds = [{ id: 'seed', instruction: 'storm', status: 'pending', visibility: 'latent', involvedEntityIds: [] }];
    const tick = parseSimulationResponse('{"triggeredSeedIds":["invented","seed"],"timeAdvance":{"days":2},"chronicle":"七日后的变化"}', input);
    expect(tick.timeAdvance).toEqual({ days: 7 }); expect(tick.triggeredSeedIds).toEqual(['seed']);
  });
  it('runs through the injected client and avoids requests for disabled settings or cancellation', async () => {
    const complete = vi.fn().mockResolvedValue('{}'), runner = new SimulationRunner({ complete } as unknown as LlmClient, new DevLogger({ mirrorToConsole: false }));
    const input = promptInput(); expect((await runner.run(input, createDefaultLlmPreset())).status).toBe('ok');
    expect(complete).toHaveBeenCalledOnce(); input.settings.enabled = false;
    await expect(runner.run(input, createDefaultLlmPreset())).rejects.toThrow('未启用');
    await expect(runner.run(promptInput(), createDefaultLlmPreset(), AbortSignal.abort())).rejects.toThrow(); expect(complete).toHaveBeenCalledOnce();
  });
});

describe('injection fog and exact budget', () => {
  it.each(['latent', 'vetoed', 'diverged', 'resolved'])('never exposes %s text', filter => {
    const hidden = clock({ id: 'hidden', summary: '绝密泄漏', ...(filter === 'latent' ? { visibility: 'latent' } : { status: filter as WorldEventClock['status'] }) });
    const input = setup([simDelta(1, 0, { ticks: [tick({ eventClocks: [hidden, clock()] })] })]);
    const result = encodeSimulationInjection({ chatId: 'c', ...input });
    expect(result.promptText).toContain('ChronoWeave World Live'); expect(result.promptText).not.toContain('绝密泄漏');
    expect(result.suppressedLatentCount).toBe(filter === 'latent' ? 1 : 0);
  });
  it.each(['empty', 'disabled', 'perChat', 'silent', 'allLatent', 'budgetZero'])('returns exactly zero token empty text when %s', state => {
    const input = setup(state === 'empty' ? [] : [simDelta()]);
    if (state === 'disabled') input.settings.enabled = false;
    if (state === 'perChat') input.settings.disabledChatIds = ['c'];
    if (state === 'silent') input.settings.injectStyle = 'silent';
    if (state === 'budgetZero') input.settings.injectTokenBudget = 0;
    if (state === 'allLatent') input.simulation.eventClocks.get('clock')!.visibility = 'latent';
    expect(encodeSimulationInjection({ chatId: 'c', ...input })).toMatchObject({ promptText: '', estimatedTokens: 0, injectedItemIds: [] });
  });
  it('prioritizes scene relevance then surfaced evidence and obeys exact token budget', () => {
    const input = setup(), related = clock({ id: 'related', involvedEntityIds: ['here'], summary: '近处潮水' });
    input.simulation.eventClocks.set('unrelated', clock({ id: 'unrelated', summary: '远方暴雨' }));
    input.simulation.eventClocks.set('related', related);
    const one = setup([simDelta(1, 0, { ticks: [tick({ eventClocks: [related] })] })]);
    const single = encodeSimulationInjection({ chatId: 'c', ...one });
    input.settings.injectTokenBudget = single.estimatedTokens;
    const encoded = encodeSimulationInjection({ chatId: 'c', ...input, activeEntityIds: ['here'] });
    expect(encoded.injectedItemIds).toEqual(['related']); expect(encoded.estimatedTokens).toBe(estimateTokens(encoded.promptText));
    input.graph.events.set('scene', event({ id: 'scene', actorIds: ['here'] }));
    expect(encodeSimulationInjection({ chatId: 'c', ...input }).injectedItemIds).toEqual(['related']);
    expect(encoded.estimatedTokens).toBeLessThanOrEqual(input.settings.injectTokenBudget);
  });
  it('injects observable NPC/faction signals while withholding internal goals and stances', () => {
    const input = setup();
    input.simulation.npcAgendas.set('n', { ...clock({ id: 'n', summary: '秘密动机', observableSummary: '门外脚步声' }), entityId: 'npc', goal: '谋杀秘密', offstage: true });
    input.simulation.factionStates.set('f', { ...clock({ id: 'f', summary: '秘密立场', observableSummary: '城门增派守卫' }), entityId: 'f', stance: '密谋' });
    const encoded = encodeSimulationInjection({ chatId: 'c', ...input });
    expect(encoded.promptText).toContain('门外脚步声'); expect(encoded.promptText).toContain('城门增派守卫'); expect(encoded.promptText).not.toMatch(/秘密|谋杀|密谋/);
    input.simulation.npcAgendas.get('n')!.observableSummary = undefined;
    expect(encodeSimulationInjection({ chatId: 'c', ...input }).injectedItemIds).not.toContain('n');
  });
});

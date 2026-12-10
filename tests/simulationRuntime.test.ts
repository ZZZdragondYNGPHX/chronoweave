import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFloorDelta, Extractor } from '../src/core/extractor';
import { MemoryFileTransport } from '../src/core/localFileStore';
import { LlmClient } from '../src/core/llmClient';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { estimateTokens } from '../src/core/wireEncoder';
import { createChronoWeaveController, createMemoGraphController, MemoGraphRuntimeController } from '../src/runtime/controller';
import { HostBridge, type StContext } from '../src/st/hostBridge';
import { createDefaultLlmPreset, createDefaultSettings, type MemoGraphSettings } from '../src/types/settings';
import type { SimulationDelta, SimulationTickRecord, WorldEventClock } from '../src/types/simulation';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const eventOutput = (salience = 0.2, timeMark?: object) => JSON.stringify({
  entities: [{ id: 'lin', name: '林', kind: 'character', aliases: [], summary: '守桥人' }],
  events: [{ id: 'fact', modality: 'FACT', atom: '林守着桥头', actorIds: ['lin'], targetIds: [], verbatimQuotes: [], salience }],
  edges: [], ...(timeMark ? { timeMark } : {}),
});
const worldEvent = (id = 'storm', summary = '桥头的水位正在上涨。'): WorldEventClock => ({
  id, title: '暴雨', summary: '内部原因不可注入', observableSummary: summary,
  visibility: 'surfaced', status: 'active', involvedEntityIds: [], progress: 20,
});
const tick = (items = [worldEvent()]): SimulationTickRecord => ({
  id: 'seed', mode: 'ripple', createdAt: 1, status: 'ok', tension: { value: 0, reasons: [] },
  npcAgendas: [], factionStates: [], eventClocks: items, causalBeats: [], triggeredSeedIds: [],
});
const fixtures: Array<{ controller: MemoGraphRuntimeController; storage: GraphStorage }> = [];
function setup(configure?: (settings: MemoGraphSettings) => void) {
  const settings = createDefaultSettings();
  settings.developer.mirrorToConsole = false;
  settings.simulation.enabled = true;
  settings.truncation.mode = 'disabled';
  settings.llmPresets = [createDefaultLlmPreset('extract'), createDefaultLlmPreset('simulation')];
  settings.activeExtractPresetId = 'extract';
  configure?.(settings);
  const events = new Map<string, (...args: unknown[]) => void>();
  const commands = new Map<string, { callback: (...args: unknown[]) => unknown; help: string }>();
  const prompts = new Map<string, string>();
  const context: StContext = {
    currentUser: { handle: 'runtime' }, chatId: 'room',
    chat: [0, 1, 2].map(id => ({ mes: `第${id}楼：林守着桥头`, swipe_id: 0 })),
    chatMetadata: {}, extensionSettings: { memograph: settings },
    eventSource: { on: (name, callback) => { events.set(name, callback); }, off: name => { events.delete(name); } },
    setExtensionPrompt: vi.fn((key, text) => { prompts.set(key, text); }),
    saveSettingsDebounced: vi.fn(),
    registerSlashCommand: (name, callback, _aliases, help) => { commands.set(name, { callback, help }); },
  };
  vi.stubGlobal('SillyTavern', { getContext: () => context });
  const host = new HostBridge(), transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
  const llm = new LlmClient(host), complete = vi.spyOn(llm, 'complete').mockResolvedValue('{}');
  const extractor = new Extractor();
  const extract = vi.spyOn(extractor, 'extract').mockImplementation(async input => createFloorDelta(input, eventOutput()));
  const controller = new MemoGraphRuntimeController(host, storage, { llm, extractor });
  const fixture = { controller, storage, transport, host, context, events, commands, prompts, complete, extract,
    seed: async (items = [worldEvent()], floorId = 2, extra: Partial<SimulationTickRecord> = {}) => {
      const chatId = host.chatId!, swipeId = host.chat[floorId].swipe_id ?? 0;
      const sourcePath = host.chat.slice(0, floorId + 1).map((message, floorId) => ({ floorId, swipeId: message.swipe_id ?? 0 }));
      const delta: SimulationDelta = { key: `${chatId}::${floorId}::${swipeId}`, chatId, floorId, swipeId,
        sourcePath, ticks: [{ ...tick(items), ...extra, sourcePath }] };
      await storage.putSimulationDelta(delta);
      await controller['refresh']();
      return delta;
    },
  };
  fixtures.push(fixture);
  return fixture;
}
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) { fixture.controller.dispose(); await fixture.storage.close(); }
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const settled = async (f: ReturnType<typeof setup>) => {
  await vi.waitFor(() => expect(f.controller.getState().simulationJob).toBeNull());
};

describe('automatic world pulse orchestration', () => {
  it('keeps idle evaluation local without writing simulation data', async () => {
    const f = setup(); await f.controller.ready;
    const save = vi.spyOn(f.storage, 'putSimulationDelta');
    await f.controller.extractFloor(2);
    expect(f.controller.getState().lastTensionPreview).toMatchObject({ floorId: 2, mode: 'idle', tension: { value: 0 } });
    expect(f.complete).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
  });
  it('persists a local pulse without requesting the LLM', async () => {
    const f = setup(); await f.controller.ready;
    f.extract.mockImplementation(async input => createFloorDelta(input, eventOutput(0.5)));
    await f.controller.extractFloor(2); await settled(f);
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.controller.getState().lastTensionPreview?.mode).toBe('pulse');
    expect(f.controller.getState().projectedSimulation?.ticks).toHaveLength(1);
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas[0].ticks[0]).toMatchObject({ mode: 'pulse', tension: { value: 12 } });
  });
  it.each(['ripple', 'epoch'] as const)('runs %s in the background after extraction has resolved', async mode => {
    const f = setup(); await f.controller.ready;
    const response = deferred<string>(); f.complete.mockReturnValue(response.promise);
    f.extract.mockImplementation(async input => createFloorDelta(input, eventOutput(0.9, mode === 'epoch' ? { days: 3 } : undefined)));
    await f.controller.extractFloor(2);
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    expect((await f.storage.getDeltas(f.host.chatId!))).toHaveLength(1);
    expect(f.controller.getState().simulationJob).toMatchObject({ floorId: 2, swipeId: 0, mode, stage: 'calling_llm' });
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
    response.resolve('{}'); await settled(f);
    expect(f.controller.getState().projectedSimulation?.ticks[0].mode).toBe(mode);
    const ticks = (await f.storage.loadSimulation(f.host.chatId!)).deltas[0].ticks;
    expect(ticks).toHaveLength(1);
    expect(ticks[0].tension).toEqual({ value: 0, lastLlmFloorId: 2, reasons: f.controller.getState().lastTensionPreview!.reasons });
    expect(ticks[0].tension.reasons).toContainEqual(expect.objectContaining({ kind: mode === 'epoch' ? 'time' : 'causal', delta: mode === 'epoch' ? 75 : 63 }));
  });
  it('contains automatic simulation failures in the simulation log scope', async () => {
    const f = setup(); await f.controller.ready;
    f.extract.mockImplementation(async input => createFloorDelta(input, eventOutput(0.9)));
    f.complete.mockRejectedValue(new Error('offline'));
    await expect(f.controller.extractFloor(2)).resolves.toBeUndefined(); await settled(f);
    expect(f.controller.getState().chronicle[2].status).toBe('ok');
    expect(f.controller.getState().devLogs.some(log => log.scope === 'simulation' && log.level === 'warn')).toBe(true);
    expect(f.controller.getState().toasts.some(toast => toast.level === 'warning' && toast.message.includes('推演未完成'))).toBe(true);
  });
  it.each(['global', 'chat', 'auto'] as const)('skips automatic work when %s is disabled', async flag => {
    const f = setup(settings => {
      if (flag === 'global') settings.enabled = false;
      if (flag === 'auto') settings.simulation.autoEnabled = false;
    });
    await f.controller.ready;
    if (flag === 'chat') await f.controller.toggleSimulationForCurrentChat(false);
    f.extract.mockImplementation(async input => createFloorDelta(input, eventOutput(0.9)));
    if (flag === 'global') await expect(f.controller.extractFloor(2)).rejects.toThrow('ChronoWeave 已禁用');
    else await f.controller.extractFloor(2);
    expect(f.complete).not.toHaveBeenCalled(); expect(f.controller.getState().simulationJob).toBeNull();
  });
});

describe('manual simulation and three-domain controller contract', () => {
  it('uses the simulation preset and applies a time advance exactly once through the tick', async () => {
    const f = setup(settings => { settings.simulation.presetId = 'simulation'; }); await f.controller.ready;
    await f.controller.runSimulationStep({ timeAdvance: { days: 3 } });
    expect(f.complete.mock.calls[0][0].id).toBe('simulation');
    const simulation = await f.storage.loadSimulation(f.host.chatId!);
    expect(simulation.deltas[0].ticks[0]).toMatchObject({ mode: 'epoch', timeAdvance: { days: 3 } });
    expect(simulation.overrides.timeOffsets).toEqual([]);
    expect(f.controller.getState().projectedSimulation?.effectiveClock?.day).toBe(4);
  });
  it('falls back to the extraction preset and cancels a previous late response', async () => {
    const f = setup(); await f.controller.ready;
    const old = deferred<string>(); f.complete.mockReturnValueOnce(old.promise);
    const previous = f.controller.runSimulationStep();
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    const oldSignal = f.complete.mock.calls[0][2];
    await f.controller.runSimulationStep({ mode: 'epoch', timeAdvance: { days: 2 } });
    expect(oldSignal?.aborted).toBe(true);
    old.resolve('{}'); await previous;
    expect(f.complete.mock.calls[1][0].id).toBe('extract');
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas[0].ticks).toHaveLength(1);
  });
  it('cancels synchronously and discards an uncooperative client response', async () => {
    const f = setup(); await f.controller.ready;
    const response = deferred<string>(); f.complete.mockReturnValue(response.promise);
    const task = f.controller.runSimulationStep();
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    f.controller.cancelSimulationJob();
    expect(f.complete.mock.calls[0][2]?.aborted).toBe(true);
    expect(f.controller.getState().simulationJob).toBeNull(); expect(f.prompts.get('chronoweave_world')).toBe('');
    response.resolve('{}'); await task;
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
  });
  it('serializes manual changes and immediately clears previously injected context', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    expect(f.prompts.get('chronoweave_world')).toContain('水位');
    const first = f.controller.applySimulationOverride({ type: 'edit', group: 'eventClocks', id: 'storm', patch: { observableSummary: '桥已封闭。' } });
    expect(f.prompts.get('chronoweave_world')).toBe('');
    const second = f.controller.applySimulationOverride({ type: 'lock', group: 'eventClocks', id: 'storm', locked: true });
    await Promise.all([first, second]);
    expect(f.controller.getState().projectedSimulation?.eventClocks.get('storm')).toMatchObject({ observableSummary: '桥已封闭。', locked: true });
    const simulation = await f.storage.loadSimulation(f.host.chatId!);
    expect(simulation.overrides.patches).toHaveLength(1); expect(simulation.overrides.lockedSnapshots).toHaveLength(1);
  });
  it('toggles only the current chat and retains its projected ledger', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    const disable = f.controller.toggleSimulationForCurrentChat(false);
    expect(f.prompts.get('chronoweave_world')).toBe(''); await disable;
    expect(f.controller.getState().settings.simulation.disabledChatIds).toEqual([f.host.chatId]);
    expect(f.controller.getState().projectedSimulation?.eventClocks.size).toBe(1);
    await f.controller.generateInterceptor(structuredClone(f.host.chat)); expect(f.prompts.get('chronoweave_world')).toBe('');
    await f.controller.toggleSimulationForCurrentChat(true);
    expect(f.controller.getState().settings.simulation.disabledChatIds).toEqual([]);
    await f.controller.generateInterceptor(structuredClone(f.host.chat)); expect(f.prompts.get('chronoweave_world')).toContain('水位');
  });
  it('keeps legacy tabs synchronized with the new domains', async () => {
    const f = setup(); await f.controller.ready;
    f.controller.openWorkbench('simulation'); f.controller.setSimulationTab('policy');
    expect(f.controller.getState()).toMatchObject({ workbenchOpen: true, activeDomain: 'simulation', simulationTab: 'policy' });
    f.controller.openWorkbench('xray'); expect(f.controller.getState()).toMatchObject({ activeDomain: 'memory', activeTab: 'xray', memoryTab: 'xray' });
    f.controller.setGeneralTab('storage'); expect(f.controller.getState()).toMatchObject({ activeDomain: 'general', generalTab: 'storage', activeTab: 'atelier' });
    f.controller.setMemoryTab('rules'); f.controller.setActiveDomain('memory');
    expect(f.controller.getState().memoryTab).toBe('rules');
    expect(createChronoWeaveController).toBe(createMemoGraphController);
  });
  it('normalizes legacy settings and keeps both saved names on the same object', async () => {
    const f = setup(); await f.controller.ready;
    const preferred = { ...f.controller.getState().settings, simulation: { enabled: true }, quickButtons: { simulate: false } };
    f.controller.dispose(); f.context.extensionSettings!.chronoweave = preferred as MemoGraphSettings;
    const replacement = new MemoGraphRuntimeController(f.host, f.storage); fixtures.push({ ...f, controller: replacement }); await replacement.ready;
    expect(replacement.getState().settings.simulation).toMatchObject({ enabled: true, autoEnabled: true, modules: { timeProgression: true } });
    expect(replacement.getState().settings.quickButtons).toEqual({ extract: true, reextract: true, simulate: false });
    await replacement.updateSettings(settings => ({ ...settings, simulation: { ...settings.simulation, injectTokenBudget: -4 } }));
    expect(replacement.getState().settings.simulation.injectTokenBudget).toBe(0);
    expect(f.context.extensionSettings!.chronoweave).toBe(f.context.extensionSettings!.memograph);
  });
});

describe('independent local generation injection', () => {
  it('injects memory and simulation through independent host keys and budgets', async () => {
    const f = setup(settings => { settings.simulation.autoEnabled = false; settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false; });
    await f.controller.ready; await f.controller.extractFloor(0); await f.seed();
    const budget = structuredClone(f.controller.getState().settings.budget);
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    expect(f.prompts.get('memograph')).toContain('林守着桥头'); expect(f.prompts.get('chronoweave_world')).toContain('水位');
    expect(f.prompts.get('chronoweave_world')).not.toContain('内部原因');
    expect(f.controller.getState().lastRecall?.wireText).toBe(f.prompts.get('memograph'));
    expect(f.controller.getState().settings.budget).toEqual(budget); expect(f.complete).not.toHaveBeenCalled();
  });
  it('injects simulation with no truncated floors and never waits for a pending simulation LLM', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const response = deferred<string>(); f.complete.mockReturnValue(response.promise);
    const task = f.controller.runSimulationStep();
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    expect(f.controller.getState().truncationPlan?.truncatedFloorIds).toEqual([]);
    expect(f.prompts.get('chronoweave_world')).toContain('水位'); expect(f.complete).toHaveBeenCalledOnce();
    f.controller.cancelSimulationJob(); response.resolve('{}'); await task;
  });
  it.each(['global', 'simulation', 'chat', 'silent', 'empty', 'latent', 'resolved'] as const)('strictly clears the channel for %s', async reason => {
    const f = setup(); await f.controller.ready; await f.seed();
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    expect(f.prompts.get('chronoweave_world')).toContain('水位');
    if (reason === 'empty') await f.seed([]);
    else if (reason === 'latent' || reason === 'resolved') await f.seed([{ ...worldEvent(), ...(reason === 'latent' ? { visibility: 'latent' as const } : { status: 'resolved' as const }) }]);
    else await f.controller.updateSettings(settings => ({ ...settings, ...(reason === 'global' ? { enabled: false } : {}), simulation: { ...settings.simulation,
      ...(reason === 'simulation' ? { enabled: false } : {}), ...(reason === 'chat' ? { disabledChatIds: [f.host.chatId!] } : {}), ...(reason === 'silent' ? { injectStyle: 'silent' as const } : {}) } }));
    expect(f.prompts.get('chronoweave_world')).toBe('');
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    expect(f.prompts.get('chronoweave_world')).toBe(''); expect(f.complete).not.toHaveBeenCalled();
  });
  it('shrinks against the host tokenizer, counting the escaped safety fence', async () => {
    const f = setup(settings => { settings.simulation.injectTokenBudget = 800; settings.compatibility.fenceWireForGuards = true; settings.budget.injectDepth = 4; settings.budget.injectRole = 'assistant'; settings.budget.injectPosition = 'before_prompt'; });
    await f.controller.ready;
    await f.seed([0, 1, 2].map(id => worldEvent(`storm${id}`, `桥头风声${'水位上涨'.repeat(18)}\`\`\`停`)));
    f.context.getTokenCountAsync = vi.fn(async text => text.includes('chronoweave_world') ? estimateTokens(text) * 2 : 0);
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    const snapshot = f.controller.getState().lastSimulationInjection!;
    expect(snapshot.promptText).toMatch(/^<chronoweave_world>\n```chronoweave\n/);
    expect(snapshot.promptText).toContain('``\\u0060');
    expect(snapshot.injectedItemIds.length).toBeGreaterThan(0); expect(snapshot.injectedItemIds.length).toBeLessThan(3);
    expect(estimateTokens(snapshot.promptText) * 2).toBeLessThanOrEqual(800);
    const counts = vi.mocked(f.context.getTokenCountAsync).mock.calls.filter(([text]) => text.includes('chronoweave_world'));
    expect(counts.length).toBeGreaterThan(1);
    expect(f.context.setExtensionPrompt).toHaveBeenCalledWith('chronoweave_world', snapshot.promptText, 2, 4, false, 2);
    expect(f.complete).not.toHaveBeenCalled();
  });
  it('previews locally without publishing a host prompt or writing a snapshot', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const save = vi.spyOn(f.storage, 'saveSimulationInjectionSnapshot');
    const snapshot = await f.controller.runSimulationInjectionPreview();
    expect(snapshot?.promptText).toContain('水位'); expect(f.controller.getState().lastSimulationInjection).toBe(snapshot);
    expect(f.prompts.get('chronoweave_world')).toBe(''); expect(save).not.toHaveBeenCalled(); expect(f.complete).not.toHaveBeenCalled();
  });
  it('clears on a generation error and dispose', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    const count = vi.spyOn(f.host, 'countTokens').mockRejectedValueOnce(new Error('tokenizer failed'));
    await expect(f.controller.generateInterceptor(structuredClone(f.host.chat))).rejects.toThrow('tokenizer failed');
    expect(f.prompts.get('chronoweave_world')).toBe('');
    count.mockRestore(); await f.controller.generateInterceptor(structuredClone(f.host.chat));
    f.controller.dispose(); expect(f.prompts.get('chronoweave_world')).toBe(''); expect(f.prompts.get('memograph')).toBe('');
  });
});

describe('lifecycle cancellation and branch rollback', () => {
  it.each(['CHAT_CHANGED', 'CHAT_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'import', 'dispose'] as const)('discards pending writes on %s and clears synchronously', async event => {
    const f = setup(); await f.controller.ready; await f.seed();
    const chatId = f.host.chatId!, backup = await f.controller.exportChatMemoryJson();
    const response = deferred<string>(); f.complete.mockReturnValue(response.promise);
    const save = vi.spyOn(f.storage, 'putSimulationDelta');
    const task = f.controller.runSimulationStep();
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    expect(f.prompts.get('chronoweave_world')).toContain('水位');
    let importing: Promise<void> | undefined;
    if (event === 'import') importing = f.controller.importChatMemoryJson(backup);
    else if (event === 'dispose') f.controller.dispose();
    else {
      if (event === 'CHAT_CHANGED') f.context.chatId = 'other';
      if (event === 'CHAT_DELETED') { f.context.chat = []; f.context.chatId = undefined; }
      if (event === 'MESSAGE_SWIPED') f.host.chat[1].swipe_id = 1;
      if (event === 'MESSAGE_DELETED') f.host.chat.splice(1, 1);
      if (event === 'MESSAGE_EDITED') f.host.chat[1].mes = '桥已经拆除';
      f.events.get(event)!(1);
    }
    expect(f.prompts.get('chronoweave_world')).toBe(''); expect(f.complete.mock.calls[0][2]?.aborted).toBe(true);
    response.resolve('{}'); await task; await importing;
    expect(save).not.toHaveBeenCalled();
    if (event !== 'dispose') expect((await f.storage.loadSimulation(chatId)).deltas.flatMap(delta => delta.ticks).every(tick => tick.id === 'seed')).toBe(true);
  });
  it('rejects a late response after a silent earlier Swipe change', async () => {
    const f = setup(); await f.controller.ready;
    const response = deferred<string>(); f.complete.mockReturnValue(response.promise);
    const task = f.controller.runSimulationStep();
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    f.host.chat[0].swipe_id = 2;
    response.resolve('{}'); await task;
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
  });
  it('aborts a staged simulation upload before the manifest publishes it', async () => {
    const f = setup(); await f.controller.ready;
    const uploaded = deferred<void>(), release = deferred<void>(), write = f.transport.writeBytes.bind(f.transport);
    vi.spyOn(f.transport, 'writeBytes').mockImplementation(async (name, bytes, signal) => {
      if (name.includes('_sim_')) { uploaded.resolve(); await release.promise; }
      return write(name, bytes, signal);
    });
    const task = f.controller.runSimulationStep();
    await uploaded.promise;
    f.controller.cancelSimulationJob(); release.resolve(); await task;
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
  });
  it('discards token-count results after a chat switch', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const count = deferred<number>(); vi.spyOn(f.host, 'countTokens').mockReturnValue(count.promise);
    const generation = f.controller.generateInterceptor(structuredClone(f.host.chat));
    await vi.waitFor(() => expect(f.host.countTokens).toHaveBeenCalled());
    f.context.chatId = 'other'; f.events.get('CHAT_CHANGED')!();
    expect(f.prompts.get('chronoweave_world')).toBe('');
    count.resolve(1); await generation;
    expect(f.prompts.get('chronoweave_world')).toBe(''); expect(f.controller.getState().lastSimulationInjection).toBeNull();
  });
  it('ignores a stale token-count rejection without clearing a newer generation', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const count = deferred<number>();
    vi.spyOn(f.host, 'countTokens').mockResolvedValue(1).mockReturnValueOnce(count.promise);
    const oldGeneration = f.controller.generateInterceptor(structuredClone(f.host.chat));
    await vi.waitFor(() => expect(f.host.countTokens).toHaveBeenCalledOnce());
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    const latest = f.controller.getState().lastSimulationInjection;
    expect(f.prompts.get('chronoweave_world')).toContain('水位');
    count.reject(new Error('late tokenizer error')); await expect(oldGeneration).resolves.toBeUndefined();
    expect(f.controller.getState().lastSimulationInjection).toBe(latest);
    expect(f.prompts.get('chronoweave_world')).toContain('水位');
  });
  it('rolls back later ticks on an earlier Swipe and restores the original branch', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    f.host.chat[1].swipe_id = 1; f.events.get('MESSAGE_SWIPED')!(1);
    await vi.waitFor(() => expect(f.controller.getState().projectedSimulation?.eventClocks.size).toBe(0));
    f.host.chat[1].swipe_id = 0; f.events.get('MESSAGE_SWIPED')!(1);
    await vi.waitFor(() => expect(f.controller.getState().projectedSimulation?.eventClocks.size).toBe(1));
    f.host.chat.splice(1, 1); f.events.get('MESSAGE_DELETED')!(1);
    await vi.waitFor(() => expect(f.controller.getState().chronicle).toHaveLength(2));
    expect(f.controller.getState().projectedSimulation?.eventClocks.size).toBe(0);
  });
  it('exports and imports the simulation ledger with manual overrides', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    await f.controller.applySimulationOverride({ type: 'veto', group: 'eventClocks', id: 'storm', vetoed: true });
    const json = await f.controller.exportChatMemoryJson();
    expect(parseExportBundle(json).simulation?.overrides.vetoes).toHaveLength(1);
    await f.controller.applySimulationOverride({ type: 'veto', group: 'eventClocks', id: 'storm', vetoed: false });
    await f.controller.importChatMemoryJson(json);
    expect(f.controller.getState().projectedSimulation?.eventClocks.get('storm')?.status).toBe('vetoed');
  });
});

describe('simulation consistency boundaries', () => {
  it.each(['ready', 'account'] as const)('pins an import before awaiting %s and leaves the next chat untouched', async stage => {
    const f = setup(); await f.controller.ready; await f.seed();
    const backup = await f.controller.exportChatMemoryJson(), gate = deferred<void>();
    const imported = vi.spyOn(f.storage, 'importJson');
    if (stage === 'ready') Object.defineProperty(f.controller, 'ready', { value: gate.promise });
    else vi.spyOn(f.host, 'ensureAccountResolved').mockReturnValue(gate.promise);
    const task = f.controller.importChatMemoryJson(backup);
    const rejected = expect(task).rejects.toThrow('聊天或账号已切换');
    if (stage === 'account') await vi.waitFor(() => expect(f.host.ensureAccountResolved).toHaveBeenCalled());
    f.context.chatId = 'next';
    f.context.chat = [{ mes: 'B 的原始正文', swipe_id: 0 }];
    const target = f.host.chatId!;
    const before = await f.storage.getDeltas(target);
    f.host.setSimulationPrompt('B 的提示词', f.controller.getState().settings);
    gate.resolve(); await rejected;
    expect(imported).not.toHaveBeenCalled();
    expect(await f.storage.getDeltas(target)).toEqual(before);
    expect(f.prompts.get('chronoweave_world')).toBe('B 的提示词');
    expect(f.host.chat[0].mes).toBe('B 的原始正文');
  });
  it('rejects an import when only the account changes during resolution', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const backup = await f.controller.exportChatMemoryJson(), gate = deferred<void>();
    vi.spyOn(f.host, 'ensureAccountResolved').mockReturnValue(gate.promise);
    const imported = vi.spyOn(f.storage, 'importJson'), task = f.controller.importChatMemoryJson(backup);
    const rejected = expect(task).rejects.toThrow('聊天或账号已切换');
    await vi.waitFor(() => expect(f.host.ensureAccountResolved).toHaveBeenCalled());
    f.context.currentUser = { handle: 'another-account' };
    gate.resolve(); await rejected;
    expect(imported).not.toHaveBeenCalled();
  });
  it('keeps the storage target pinned and leaves host prompts alone after an in-flight import changes chats', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const backup = await f.controller.exportChatMemoryJson(), target = f.host.chatId!;
    const entered = deferred<void>(), release = deferred<void>(), importJson = f.storage.importJson.bind(f.storage);
    const imported = vi.spyOn(f.storage, 'importJson').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return importJson(...args); });
    const task = f.controller.importChatMemoryJson(backup), rejected = expect(task).rejects.toThrow('聊天或账号已切换');
    await entered.promise;
    f.context.chatId = 'next'; f.context.chat = [{ mes: 'B 正文', swipe_id: 0 }];
    f.events.get('CHAT_CHANGED')!(); await f.controller['refresh']();
    f.host.setSimulationPrompt('B 的提示词', f.controller.getState().settings);
    release.resolve(); await rejected;
    expect(imported).toHaveBeenCalledWith(backup, target);
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
    expect(f.prompts.get('chronoweave_world')).toBe('B 的提示词');
  });
  it.each(['missing', 'corrupt'] as const)('isolates a %s simulation shard from memory refresh, settings and generation', async failure => {
    const f = setup(settings => { settings.simulation.autoEnabled = false; settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false; });
    await f.controller.ready; await f.controller.extractFloor(0); await f.seed();
    await f.controller.generateInterceptor(structuredClone(f.host.chat));
    expect(f.prompts.get('chronoweave_world')).toContain('水位');
    const shard = [...f.transport.files.keys()].find(path => path.includes('_sim_'))!;
    expect(shard).toBeTruthy();
    if (failure === 'missing') f.transport.files.delete(shard);
    else f.transport.files.set(shard, new TextEncoder().encode('{broken'));
    await expect(f.controller.updateSettings(settings => ({ ...settings, developer: { ...settings.developer, debugLogging: true } }))).resolves.toBeUndefined();
    expect(f.controller.getState().projectedSimulation).toBeNull();
    expect(f.controller.getState().projectedGraph?.events.size).toBe(1);
    expect(f.prompts.get('chronoweave_world')).toBe('');
    expect(f.controller.getState().devLogs).toContainEqual(expect.objectContaining({ scope: 'simulation', level: 'error' }));
    await expect(f.controller.extractFloor(1)).resolves.toBeUndefined();
    await expect(f.controller.generateInterceptor(structuredClone(f.host.chat))).resolves.toBeUndefined();
    expect(f.prompts.get('memograph')).toContain('林守着桥头');
    expect(f.prompts.get('chronoweave_world')).toBe('');
  });
  it('lets an accepted veto finish before a new manual simulation builds its input', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const entered = deferred<void>(), release = deferred<void>();
    const save = f.storage.saveSimulationOverrides.bind(f.storage);
    const saving = vi.spyOn(f.storage, 'saveSimulationOverrides').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return save(...args); });
    const veto = f.controller.applySimulationOverride({ type: 'veto', group: 'eventClocks', id: 'storm', vetoed: true });
    await entered.promise;
    const task = f.controller.runSimulationStep();
    expect(saving.mock.calls[0][2]?.aborted).toBe(false);
    expect(f.complete).not.toHaveBeenCalled();
    release.resolve(); await Promise.all([veto, task]);
    const input = JSON.parse(f.complete.mock.calls[0][1][1].content);
    expect(input.eventClocks).toEqual([]);
    expect((await f.storage.loadSimulation(f.host.chatId!)).overrides.vetoes).toHaveLength(1);
    expect(f.controller.getState().projectedSimulation?.eventClocks.get('storm')?.status).toBe('vetoed');
  });
  it.each(['pulse', 'ripple', 'epoch'] as const)('lets an automatic %s yield to an active manual three-day simulation', async mode => {
    const f = setup(); await f.controller.ready;
    const response = deferred<string>(); f.complete.mockReturnValue(response.promise);
    const task = f.controller.runSimulationStep({ mode: 'epoch', timeAdvance: { days: 3 } });
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    const signal = f.complete.mock.calls[0][2];
    f.extract.mockImplementation(async input => createFloorDelta(input, eventOutput(mode === 'pulse' ? 0.5 : 0.9, mode === 'epoch' ? { days: 3 } : undefined)));
    await f.controller.extractFloor(2);
    expect(signal?.aborted).toBe(false);
    expect(f.controller.getState().simulationJob).toMatchObject({ mode: 'epoch', stage: 'calling_llm' });
    expect(f.complete).toHaveBeenCalledOnce();
    response.resolve('{}'); await task;
    // Extraction changed the input graph, so the manual response is stale as well.
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
  });
  it('rejects a model response after an authoritative FACT edit', async () => {
    const f = setup(settings => { settings.simulation.autoEnabled = false; }); await f.controller.ready; await f.controller.extractFloor(0);
    const response = deferred<string>(); f.complete.mockReturnValue(response.promise);
    const task = f.controller.runSimulationStep();
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    const eventId = [...f.controller.getState().projectedGraph!.events.keys()][0];
    await f.controller.applyManualOverride({ type: 'patch_event', eventId, patch: { atom: '桥已拆除，林已离开' } });
    response.resolve(JSON.stringify({ eventClocks: [worldEvent()] })); await task;
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
    expect(f.controller.getState().projectedGraph?.events.get(eventId)?.atom).toBe('桥已拆除，林已离开');
  });
  it('never publishes a vetoed item from a suspended token count', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const entered = deferred<void>(), release = deferred<number>();
    vi.spyOn(f.host, 'countTokens').mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const publish = vi.spyOn(f.host, 'setSimulationPrompt');
    const generation = f.controller.generateInterceptor(structuredClone(f.host.chat));
    await entered.promise;
    await f.controller.applySimulationOverride({ type: 'veto', group: 'eventClocks', id: 'storm', vetoed: true });
    release.resolve(1); await generation;
    expect(publish.mock.calls.every(([text]) => !text.includes('水位'))).toBe(true);
    expect(f.prompts.get('chronoweave_world')).toBe('');
  });
  it('waits for a veto already being saved before building generation injection', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const entered = deferred<void>(), release = deferred<void>(), save = f.storage.saveSimulationOverrides.bind(f.storage);
    vi.spyOn(f.storage, 'saveSimulationOverrides').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return save(...args); });
    const veto = f.controller.applySimulationOverride({ type: 'veto', group: 'eventClocks', id: 'storm', vetoed: true });
    await entered.promise;
    const generation = f.controller.generateInterceptor(structuredClone(f.host.chat));
    const publish = vi.spyOn(f.host, 'setSimulationPrompt');
    release.resolve(); await Promise.all([veto, generation]);
    expect(publish.mock.calls.every(([text]) => !text.includes('水位'))).toBe(true);
    expect(f.prompts.get('chronoweave_world')).toBe('');
  });
  it('rejects a model response when a refresh detects graph content changes without a local graph revision', async () => {
    const f = setup(settings => { settings.simulation.autoEnabled = false; }); await f.controller.ready; await f.controller.extractFloor(0);
    const response = deferred<string>(); f.complete.mockReturnValue(response.promise);
    const task = f.controller.runSimulationStep();
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
    const graphRevision = f.controller['graphRevision'], [delta] = await f.storage.getDeltas(f.host.chatId!);
    delta.upsertEvents[0].atom = '外部修正后的 FACT';
    await f.storage.saveDelta(delta); await f.controller['refresh']();
    expect(f.controller['graphRevision']).toBe(graphRevision);
    response.resolve('{}'); await task;
    expect((await f.storage.loadSimulation(f.host.chatId!)).deltas).toEqual([]);
  });
  it.each(['swipe', 'regenerate'] as const)('projects injection only through the %s generation boundary', async generationType => {
    const f = setup(); await f.controller.ready;
    await f.seed([worldEvent('past', '过去仍然有效的风声')], 0);
    await f.seed([worldEvent('future', '被重写的末楼旧结局')], 2);
    const copy = structuredClone(generationType === 'regenerate' ? f.host.chat.slice(0, 2) : f.host.chat);
    await f.controller.generateInterceptor(copy, generationType);
    expect(f.prompts.get('chronoweave_world')).toContain('过去仍然有效的风声');
    expect(f.prompts.get('chronoweave_world')).not.toContain('被重写的末楼旧结局');
    expect(f.controller.getState().lastSimulationInjection?.injectedItemIds).toEqual(['past']);
  });
  it('slices historical graph, evaluation, simulation and persisted provenance at floor zero', async () => {
    const f = setup(settings => { settings.simulation.autoEnabled = false; }); await f.controller.ready;
    await f.controller.extractFloor(0);
    f.extract.mockImplementation(async input => createFloorDelta(input, eventOutput(0.9, { days: 3 }).replace('林守着桥头', '未来第二楼的秘密事实')));
    await f.controller.extractFloor(2);
    await f.seed([worldEvent('past', '过去的风声')], 0);
    await f.seed([{ ...worldEvent('future', '未来第二楼的推演'), involvedEntityIds: ['lin'] }], 2, { tension: { value: 90, reasons: [{ kind: 'time', delta: 75, description: '未来张力' }] } });
    await f.controller.applySimulationOverride({ type: 'addSeed', seed: { id: 'future-seed', instruction: '未来第二楼的导演指令', status: 'pending', involvedEntityIds: [], visibility: 'latent' } });
    const run = vi.spyOn(f.controller['simulationRunner'], 'run');
    f.complete.mockResolvedValue(JSON.stringify({ eventClocks: [worldEvent('historical', '历史推演结果')] }));
    await f.controller.runSimulationStep({ mode: 'epoch', floorId: 0 });
    const input = run.mock.calls[0][0];
    expect([...input.graph.events.values()].every(event => event.floorId <= 0)).toBe(true);
    expect(input.simulation.activeFloorSwipes).toEqual([{ floorId: 0, swipeId: 0 }]);
    expect([...input.simulation.eventClocks.keys()]).toEqual(['past']);
    expect(input.simulation.manualOverrides.directorSeeds).toEqual([]);
    expect(input.tensionReasons).toEqual([{ kind: 'routine', delta: 0, description: '日常互动，世界暂稳' }]);
    expect(f.complete.mock.calls[0][1][1].content).not.toContain('未来第二楼');
    const delta = (await f.storage.loadSimulation(f.host.chatId!)).deltas.find(delta => delta.floorId === 0)!;
    const historical = delta.ticks.find(tick => tick.eventClocks.some(item => item.id === 'historical'))!;
    expect(delta.sourcePath).toEqual([{ floorId: 0, swipeId: 0 }]);
    expect(historical.sourcePath).toEqual(delta.sourcePath);
    expect(historical.eventClocks[0].sourcePath).toEqual(delta.sourcePath);
  });
  it('previews without clearing or invalidating a concurrent generation injection', async () => {
    const f = setup(); await f.controller.ready; await f.seed();
    const entered = deferred<void>(), release = deferred<number>();
    vi.spyOn(f.host, 'countTokens').mockResolvedValue(1).mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const generation = f.controller.generateInterceptor(structuredClone(f.host.chat));
    await entered.promise;
    const publish = vi.spyOn(f.host, 'setSimulationPrompt');
    const preview = await f.controller.runSimulationInjectionPreview();
    expect(preview?.promptText).toContain('水位'); expect(publish).not.toHaveBeenCalled();
    release.resolve(1); await generation;
    expect(f.prompts.get('chronoweave_world')).toContain('水位');
    publish.mockClear();
    await f.controller.runSimulationInjectionPreview();
    expect(publish).not.toHaveBeenCalled();
    expect(f.prompts.get('chronoweave_world')).toContain('水位');
  });
  it.each(['clearAllPrompts', 'setSimulationPrompt'] as const)('lets a replacement bridge %s clear an earlier bridge on the same host', async method => {
    const f = setup(); await f.controller.ready;
    const settings = structuredClone(f.controller.getState().settings);
    f.host.setSimulationPrompt('已有世界提示词', settings);
    settings.simulation.enabled = false;
    const replacement = new HostBridge();
    if (method === 'clearAllPrompts') replacement.clearAllPrompts(settings);
    else replacement.setSimulationPrompt('', settings);
    expect(f.prompts.get('chronoweave_world')).toBe('');
    f.context.setExtensionPrompt = vi.fn();
    vi.stubGlobal('SillyTavern', { getContext: () => ({ setExtensionPrompt: f.context.setExtensionPrompt }) });
    new HostBridge().setSimulationPrompt('', settings);
    expect(f.context.setExtensionPrompt).not.toHaveBeenCalled();
  });
  it.each(['MESSAGE_DELETED', 'MESSAGE_SWIPED'] as const)('clears an invalid tension preview synchronously on %s', async event => {
    const f = setup(); await f.controller.ready; await f.controller.extractFloor(2);
    expect(f.controller.getState().lastTensionPreview?.floorId).toBe(2);
    if (event === 'MESSAGE_DELETED') f.host.chat.splice(1, 1);
    else f.host.chat[2].swipe_id = 1;
    f.events.get(event)!(event === 'MESSAGE_DELETED' ? 1 : 2);
    expect(f.controller.getState().lastTensionPreview).toBeNull();
    await f.controller['refresh']();
    expect(f.controller.getState().lastTensionPreview).toBeNull();
  });
});

describe('ChronoWeave slash commands', () => {
  it('registers the cw commands and preserves every mg compatibility alias', async () => {
    const f = setup(); await f.controller.ready;
    expect([...f.commands.keys()].sort()).toEqual(['cw-open', 'cw-extract', 'cw-reextract', 'cw-xray', 'cw-status', 'cw-sim', 'mg-open', 'mg-extract', 'mg-reextract', 'mg-xray', 'mg-status'].sort());
    const open = vi.spyOn(f.controller, 'openWorkbench');
    for (const name of ['cw-open', 'mg-open']) await f.commands.get(name)!.callback({}, '');
    expect(open).toHaveBeenCalledTimes(2);
    for (const name of ['cw-status', 'mg-status']) expect(await f.commands.get(name)!.callback({}, '')).toContain('ChronoWeave');
    for (const command of f.commands.values()) { expect(command.help).toContain('ChronoWeave'); expect(command.help).not.toContain('MemoGraph'); }
  });
  it.each(['cw', 'mg'])('routes /%s-extract, reextract and xray through existing controller methods', async prefix => {
    const f = setup(); await f.controller.ready;
    const extract = vi.spyOn(f.controller, 'extractFloor').mockResolvedValue(), pending = vi.spyOn(f.controller, 'extractPendingFloors').mockResolvedValue({ processed: 0, failed: 0, skipped: 0, cancelled: false });
    const reextract = vi.spyOn(f.controller, 'reextractFloor').mockResolvedValue(), preview = vi.spyOn(f.controller, 'runRecallPreview').mockResolvedValue(null);
    await f.commands.get(`${prefix}-extract`)!.callback({}, ''); expect(pending).toHaveBeenCalledOnce();
    await f.commands.get(`${prefix}-extract`)!.callback({}, '1'); expect(extract).toHaveBeenCalledWith(1);
    await f.commands.get(`${prefix}-reextract`)!.callback({}, '2'); expect(reextract).toHaveBeenCalledWith(2);
    await f.commands.get(`${prefix}-xray`)!.callback({}, ''); expect(preview).toHaveBeenCalledOnce(); expect(f.controller.getState().memoryTab).toBe('xray');
  });
  it('parses /cw-sim and /cw-sim 3d while rejecting invalid day values', async () => {
    const f = setup(); await f.controller.ready;
    const run = vi.spyOn(f.controller, 'runSimulationStep').mockResolvedValue();
    const command = f.commands.get('cw-sim')!;
    expect(await command.callback({}, '')).toContain('已排队'); expect(run).toHaveBeenLastCalledWith({ mode: 'ripple' });
    await command.callback({}, '3d'); expect(run).toHaveBeenLastCalledWith({ mode: 'epoch', timeAdvance: { days: 3 } });
    for (const value of ['0d', '-3d', '1.5d', '3', '9007199254740992d']) expect(await command.callback({}, value)).toContain('ChronoWeave');
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('rejects /cw-sim 3d and timeAdvance when timeProgression is disabled without cancelling an active job', async () => {
    const f = setup(settings => {
      settings.simulation.modules.timeProgression = false;
    });
    const pending = deferred<string>();
    f.complete.mockImplementationOnce(() => pending.promise);
    await f.controller.ready;
    const active = f.controller.runSimulationStep({ mode: 'ripple' });
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledTimes(1));
    expect(await f.commands.get('cw-sim')!.callback({}, '3d')).toContain('时间推进');
    await expect(f.controller.runSimulationStep({ mode: 'epoch', timeAdvance: { days: 3 } })).rejects.toThrow('时间推进');
    pending.resolve(JSON.stringify({ eventClocks: [worldEvent('storm', '桥头积水加深。')] }));
    await active;
    const saved = await f.storage.loadSimulation(f.host.chatId!);
    expect(saved.deltas.flatMap(d => d.ticks).some(t => t.mode === 'ripple')).toBe(true);
    expect(saved.deltas.flatMap(d => d.ticks).some(t => t.mode === 'epoch')).toBe(false);
  });
});

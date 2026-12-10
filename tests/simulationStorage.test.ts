import { describe, expect, it, vi } from 'vitest';
import { GraphStorage, parseExportBundle } from '../src/core/storage';
import { MemoryFileTransport, deltaChunkFileName, manifestFileName, parseManifest, simChunkFileName, simMetaFileName, type LocalFileTransport } from '../src/core/localFileStore';
import { hashChatId } from '../src/core/hash';
import { projectGraph } from '../src/core/ledger';
import { applySimulationOverrideAction, buildLocalPulseTick, projectSimulation } from '../src/core/simulationLedger';
import { parseSimulationResponse, type SimulationPromptInput } from '../src/core/simulationRunner';
import { createEmptyManualOverrides, type FloorDelta } from '../src/types/graph';
import { createDefaultSimulationSettings, createEmptyManualSimulationOverrides, type SimulationDelta, type SimulationInjectionSnapshot, type SimulationOverrideAction } from '../src/types/simulation';

const delta = (floorId = 1, swipeId = 0): SimulationDelta => ({ key: `c::${floorId}::${swipeId}`, chatId: 'c', floorId, swipeId,
  sourcePath: [{ floorId, swipeId }], ticks: [{ id: `tick_${floorId}_${swipeId}`, mode: 'ripple', status: 'ok', createdAt: 1,
    tension: { value: 15, reasons: [{ kind: 'causal', delta: 15, description: '冲击' }] },
    npcAgendas: [], factionStates: [], causalBeats: [], triggeredSeedIds: [], eventClocks: [{ id: `clock_${floorId}`, title: '风暴', summary: '潮水上涨', visibility: 'latent', status: 'active', involvedEntityIds: ['npc'], progress: 40 }] }] });
const memory = (floorId = 1): FloorDelta => ({ key: `c::${floorId}::0`, chatId: 'c', floorId, swipeId: 0, inputHash: '', proseHash: 'valid', mvuHash: '', extractedAt: 1, status: 'ok', upsertEntities: [], upsertEvents: [], upsertEdges: [], invalidateEdgeIds: [], resolveLoopIds: [], evidenceSpans: [] });
const snapshot = (): SimulationInjectionSnapshot => ({ chatId: 'c', promptText: '', estimatedTokens: 0, injectedItemIds: [], suppressedLatentCount: 1 });
const oldBundle = () => ({ version: 1 as const, chatId: 'c', exportedAt: 1, deltas: [], manualOverrides: createEmptyManualOverrides() });
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const path = () => `user/files/${manifestFileName(hashChatId('c'))}`;

async function manifest(transport: MemoryFileTransport) {
  return parseManifest((await transport.readBytes(path()))!, 'c');
}

function promptInput(): SimulationPromptInput {
  const paths = [{ floorId: 1, swipeId: 0 }], settings = { ...createDefaultSimulationSettings(), enabled: true };
  const graph = projectGraph('c', paths, [memory()]);
  return { chatId: 'c', floorId: 1, swipeId: 0, mode: 'ripple', settings, graph,
    simulation: projectSimulation('c', paths, [], createEmptyManualSimulationOverrides(), graph, settings), shockEntityIds: [], triggeredSeedIds: [], now: 42 };
}

describe('simulation persistence lifecycles', () => {
  it.each(['{}', '{"timeAdvance":{"days":0}}'])('persists a parsed no-advance response without own undefined fields: %s', raw => {
    return (async () => {
      const storage = new GraphStorage(), input = promptInput(), tick = parseSimulationResponse(raw, input);
      expect(Object.hasOwn(tick, 'timeAdvance')).toBe(false);
      expect(Object.hasOwn(tick, 'chronicle')).toBe(false);
      await storage.putSimulationDelta({ ...delta(), ticks: [tick] });
      expect((await storage.loadSimulation('c')).deltas[0].ticks).toEqual([tick]);
      input.simulation.activeFloorSwipes = [];
      const overrides = applySimulationOverrideAction(input.simulation.manualOverrides, { type: 'addSeed', seed: {
        id: 's', instruction: '风暴', status: 'pending', visibility: 'latent', involvedEntityIds: [], source: undefined,
      } }, input.simulation);
      expect(Object.hasOwn(overrides.directorSeeds[0], 'source')).toBe(false);
      await storage.saveSimulationOverrides('c', overrides);
      expect((await storage.loadSimulation('c')).overrides).toEqual(overrides);
    })();
  });

  it('retains repeated same-floor independent ticks and replaces only an explicit retry target', async () => {
    const storage = new GraphStorage(), input = promptInput();
    const ticks = [buildLocalPulseTick({ ...input, delta: memory() }), buildLocalPulseTick({ ...input, delta: memory() }),
      parseSimulationResponse('{}', input), parseSimulationResponse('{}', input),
      parseSimulationResponse('{}', { ...input, mode: 'epoch' }), parseSimulationResponse('{}', { ...input, mode: 'epoch' })];
    await Promise.all(ticks.map(tick => storage.putSimulationDelta({ ...delta(), ticks: [tick] })));
    expect((await storage.loadSimulation('c')).deltas[0].ticks).toEqual(ticks);
    const retry = parseSimulationResponse('{"chronicle":"重试成功"}', { ...input, retryTickId: ticks[2].id });
    await storage.putSimulationDelta({ ...delta(), ticks: [retry] });
    const saved = (await storage.loadSimulation('c')).deltas[0].ticks;
    expect(saved).toHaveLength(6);
    expect(saved.find(tick => tick.id === ticks[2].id)).toEqual(retry);
    expect(saved.filter(tick => tick.id !== retry.id)).toEqual(ticks.filter(tick => tick.id !== retry.id));
  });

  it('preserves tick provenance when the same floor key receives ticks from different upstream Swipes', async () => {
    const storage = new GraphStorage(), input = promptInput();
    const a = [{ floorId: 1, swipeId: 0 }, { floorId: 2, swipeId: 0 }], b = [{ floorId: 1, swipeId: 1 }, { floorId: 2, swipeId: 0 }];
    const first = delta(2), second = delta(2);
    first.sourcePath = a; first.ticks[0].id = 'fromA'; first.ticks[0].eventClocks[0].summary = 'A';
    second.sourcePath = b; second.ticks[0].id = 'fromB'; second.ticks[0].createdAt = 2; second.ticks[0].eventClocks[0].summary = 'B';
    await storage.putSimulationDelta(first); await storage.putSimulationDelta(second);
    const saved = await storage.loadSimulation('c');
    expect(saved.deltas[0].ticks).toHaveLength(2);
    for (const [paths, expected] of [[a, 'A'], [b, 'B']] as const) {
      const projected = projectSimulation('c', [...paths], saved.deltas, saved.overrides, input.graph, input.settings);
      expect(projected.eventClocks.get('clock_2')?.summary).toBe(expected);
      expect(projected.ticks).toHaveLength(1);
    }
  });

  it.each(['simulation', 'memory'])('invalidates only each future operation through the %s entrypoint', async entrypoint => {
    const storage = new GraphStorage(), input = promptInput(), base = input.simulation.activeFloorSwipes;
    const a = [...base, { floorId: 2, swipeId: 0 }], b = [...base, { floorId: 2, swipeId: 1 }];
    await storage.saveDeltas([memory(), memory(2)]);
    await storage.putSimulationDelta(delta());
    let overrides = createEmptyManualSimulationOverrides();
    const project = (paths: typeof a) => projectSimulation('c', paths, [delta()], overrides, input.graph, input.settings);
    const act = (paths: typeof a, action: SimulationOverrideAction) => { overrides = applySimulationOverrideAction(overrides, action, project(paths)); };
    act(base, { type: 'edit', group: 'eventClocks', id: 'clock_1', patch: { summary: '楼 1 编辑', observableSummary: undefined } });
    act(base, { type: 'addSeed', seed: { id: 's', instruction: '风暴', status: 'pending', visibility: 'latent', involvedEntityIds: [] } });
    const earlier = structuredClone(overrides);
    act(a, { type: 'visibility', group: 'eventClocks', id: 'clock_1', visibility: 'rumor' });
    act(a, { type: 'edit', group: 'eventClocks', id: 'clock_1', patch: { summary: '楼 2 编辑' } });
    act(a, { type: 'lock', group: 'eventClocks', id: 'clock_1', locked: true });
    act(a, { type: 'veto', group: 'eventClocks', id: 'clock_1', vetoed: true });
    act(a, { type: 'cancelSeed', id: 's' });
    act(a, { type: 'timeAdvance', advance: { days: 4 } });
    expect(project(a).eventClocks.get('clock_1')).toMatchObject({ summary: '楼 2 编辑', visibility: 'rumor', locked: true, status: 'vetoed' });
    expect(project(b).eventClocks.get('clock_1')).toMatchObject({ summary: '楼 1 编辑', visibility: 'latent', status: 'active' });
    expect(project(b).directorSeeds[0].status).toBe('pending');
    await storage.saveSimulationOverrides('c', overrides);
    if (entrypoint === 'simulation') await storage.invalidateSimulationDeltasFromFloor('c', 2);
    else await storage.invalidateDeltasFromFloor('c', 2);
    const saved = await storage.loadSimulation('c');
    expect(saved.overrides).toEqual(earlier);
    const restored = projectSimulation('c', base, saved.deltas, saved.overrides, input.graph, input.settings);
    expect(restored.eventClocks.get('clock_1')).toMatchObject({ summary: '楼 1 编辑', visibility: 'latent', status: 'active' });
    expect(restored.directorSeeds[0].status).toBe('pending');
  });

  it('replays persisted same-floor manual advances before later ticks after reopening storage', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport }), input = promptInput();
    const overrides = applySimulationOverrideAction(input.simulation.manualOverrides, { type: 'timeAdvance', advance: { days: 8 } }, input.simulation);
    await storage.saveSimulationOverrides('c', overrides);
    const generated = parseSimulationResponse('{"timeAdvance":{"jump":"次年","slot":"晨"}}', input);
    await storage.putSimulationDelta({ ...delta(), ticks: [generated] });
    const saved = await new GraphStorage({ transport }).loadSimulation('c');
    expect(projectSimulation('c', input.simulation.activeFloorSwipes, saved.deltas, saved.overrides, input.graph, input.settings).effectiveClock).toMatchObject({ phase: 2, day: 1, slot: '晨' });
  });
});

describe('manifest consistency and recoverable cleanup', () => {
  it.each([false, true])('preserves committed shards when the manifest response is lost (root reread fails: %s)', rereadFails => {
    return (async () => {
      const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
      await storage.putSimulationDelta(delta());
      const originalWrite = transport.writeBytes.bind(transport), originalRead = transport.readBytes.bind(transport);
      let responseLost = false;
      const write = vi.spyOn(transport, 'writeBytes').mockImplementation(async (file, bytes, signal) => {
        const result = await originalWrite(file, bytes, signal);
        if (file.endsWith('_manifest.json')) { responseLost = true; throw new Error('manifest response lost'); }
        return result;
      });
      const read = vi.spyOn(transport, 'readBytes').mockImplementation(async (file, options) => {
        if (responseLost && rereadFails && file === path()) throw new Error('root reread unavailable');
        return originalRead(file, options);
      });
      await expect(storage.putSimulationDelta(delta(2))).rejects.toThrow('manifest response lost');
      expect(read.mock.calls.filter(([file]) => file === path()).every(([, options]) => options?.noCache === true)).toBe(true);
      write.mockRestore(); read.mockRestore();
      const current = await manifest(transport);
      expect(await transport.readBytes(current.simChunks!['0'])).not.toBeNull();
      expect((await new GraphStorage({ transport }).loadSimulation('c')).deltas).toEqual([delta(), delta(2)]);
    })();
  });

  it.each(['memory', 'simulation'])('rereads, merges and retries an external %s revision conflict', async kind => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    if (kind === 'memory') await storage.saveDelta(memory());
    else await storage.putSimulationDelta(delta());
    const before = await manifest(transport), hash = hashChatId('c'), revision = before.revision + 1;
    const externalFile = kind === 'memory' ? deltaChunkFileName(hash, '0', revision, 'remote') : simChunkFileName(hash, '0', revision, 'remote');
    const externalPath = await transport.writeBytes(externalFile, jsonBytes({ version: 2, chatId: 'c', bucket: 0, deltas: kind === 'memory' ? [memory(), memory(2)] : [delta(), delta(2)] }));
    const external = { ...before, revision, ...(kind === 'memory' ? { deltaChunks: { 0: externalPath } } : { simChunks: { 0: externalPath } }) };
    const originalWrite = transport.writeBytes.bind(transport);
    let conflict = false;
    const staged: string[] = [];
    const write = vi.spyOn(transport, 'writeBytes').mockImplementation(async (file, bytes, signal) => {
      const result = await originalWrite(file, bytes, signal);
      if (!file.endsWith('_manifest.json')) {
        staged.push(result);
        if (!conflict) { conflict = true; await originalWrite(manifestFileName(hash), jsonBytes(external)); }
      }
      return result;
    });
    if (kind === 'memory') await storage.saveDelta(memory(3));
    else await storage.putSimulationDelta(delta(3));
    write.mockRestore();
    const saved = kind === 'memory' ? await storage.getDeltas('c', { includeEmbeddings: false }) : (await storage.loadSimulation('c')).deltas;
    expect(saved.map(item => item.floorId)).toEqual([1, 2, 3]);
    expect((await manifest(transport)).revision).toBe(revision + 1);
    expect(staged).toHaveLength(2);
    expect(await transport.readBytes(staged[0])).toBeNull();
    expect(await transport.readBytes(staged[1])).not.toBeNull();
  });

  it('bounds conflict retries to five attempts and removes every unused staged shard', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    await storage.putSimulationDelta(delta());
    let external = await manifest(transport), conflicts = 0;
    const originalWrite = transport.writeBytes.bind(transport);
    const write = vi.spyOn(transport, 'writeBytes').mockImplementation(async (file, bytes, signal) => {
      const result = await originalWrite(file, bytes, signal);
      if (!file.endsWith('_manifest.json')) {
        conflicts++;
        external = { ...external, revision: external.revision + 1 };
        await originalWrite(manifestFileName(hashChatId('c')), jsonBytes(external));
      }
      return result;
    });
    await expect(storage.putSimulationDelta(delta(2))).rejects.toThrow('版本冲突');
    write.mockRestore();
    expect(conflicts).toBe(5);
    expect([...transport.files.keys()].sort()).toEqual([path(), external.simChunks!['0']].sort());
    expect((await storage.loadSimulation('c')).deltas).toEqual([delta()]);
  });

  it('coordinates independent transport wrappers sharing a backend without losing same-bucket writes', async () => {
    const backend = new MemoryFileTransport();
    const wrapper = (): LocalFileTransport => ({ readBytes: backend.readBytes.bind(backend), writeBytes: backend.writeBytes.bind(backend), deleteFile: backend.deleteFile.bind(backend) });
    const first = wrapper(), second = wrapper();
    expect(first).not.toBe(second);
    const a = new GraphStorage({ transport: first }), b = new GraphStorage({ transport: second });
    await Promise.all([a.saveDelta(memory()), b.saveDelta(memory(2)), a.putSimulationDelta(delta()), b.putSimulationDelta(delta(2)),
      a.saveSimulationOverrides('c', createEmptyManualSimulationOverrides()), b.saveSimulationInjectionSnapshot(snapshot())]);
    expect(await a.getDeltas('c', { includeEmbeddings: false })).toEqual([memory(), memory(2)]);
    expect((await b.loadSimulation('c'))).toEqual({ deltas: [delta(), delta(2)], overrides: createEmptyManualSimulationOverrides(), injectionSnapshot: snapshot() });
    expect((await manifest(backend)).revision).toBe(6);
  });

  it.each(['delta', 'vector', 'sim', 'meta', 'simMeta', 'manifest'] as const)('retains the root and completes deleteChat on retry after %s deletion fails', async kind => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport }), first = memory();
    first.upsertEvents = [{ id: 'e', floorId: 1, swipeId: 0, modality: 'FACT', actorIds: [], targetIds: [], atom: '行动', salience: 0.5, verbatimQuotes: [], embedding: [1, 2] }];
    await storage.saveDelta(first); await storage.saveOverrides('c', createEmptyManualOverrides());
    await storage.putSimulationDelta(delta()); await storage.saveSimulationInjectionSnapshot(snapshot());
    const before = await manifest(transport);
    const targets = { delta: before.deltaChunks['0'], vector: before.vectorChunks['0'], sim: before.simChunks!['0'], meta: before.metaFile!, simMeta: before.simMetaFile!, manifest: path() };
    const originalDelete = transport.deleteFile.bind(transport);
    let failed = false;
    const remove = vi.spyOn(transport, 'deleteFile').mockImplementation(async file => {
      if (file === targets[kind] && !failed) { failed = true; throw new Error(`delete ${kind} failed`); }
      await originalDelete(file);
    });
    await expect(storage.deleteChat('c')).rejects.toThrow(`delete ${kind} failed`);
    expect(await manifest(transport)).toEqual(before);
    await new GraphStorage({ transport }).deleteChat('c');
    remove.mockRestore();
    expect(transport.files.size).toBe(0);
    expect((await storage.loadSimulation('c')).deltas).toEqual([]);
  });

  it('saves simulation metadata without reading any historical simulation chunks', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    for (const item of [delta(), delta(101), delta(202)]) await storage.putSimulationDelta(item);
    await storage.saveSimulationOverrides('c', createEmptyManualSimulationOverrides());
    const before = await manifest(transport), historical = new Set(Object.values(before.simChunks!));
    const originalRead = transport.readBytes.bind(transport);
    const read = vi.spyOn(transport, 'readBytes').mockImplementation(async (file, options) => {
      if (historical.has(file)) throw new Error('historical chunk must stay cold');
      return originalRead(file, options);
    });
    const reopened = new GraphStorage({ transport }), overrides = createEmptyManualSimulationOverrides();
    overrides.directorSeeds.push({ id: 's', instruction: '风暴', status: 'pending', visibility: 'latent', involvedEntityIds: [] });
    await reopened.saveSimulationOverrides('c', overrides);
    await reopened.saveSimulationInjectionSnapshot(snapshot());
    expect(read.mock.calls.some(([file]) => historical.has(file))).toBe(false);
    expect(read.mock.calls.some(([file]) => file === before.simMetaFile)).toBe(true);
    read.mockRestore();
    expect(await reopened.loadSimulation('c')).toEqual({ deltas: [delta(), delta(101), delta(202)], overrides, injectionSnapshot: snapshot() });
  });
});

describe('simulation local-file storage', () => {
  it('loads legacy manifests without sim fields as an empty simulation and retains version 2', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    const old = { version: 2, chatId: 'c', revision: 0, updatedAt: 1, metaFile: null, deltaChunks: {}, vectorChunks: {} };
    await transport.writeBytes(manifestFileName(hashChatId('c')), jsonBytes(old));
    expect(parseManifest(jsonBytes(old), 'c')).toEqual(old);
    expect(await storage.loadSimulation('c')).toEqual({ deltas: [], overrides: createEmptyManualSimulationOverrides(), injectionSnapshot: null });
    await storage.putSimulationDelta(delta()); expect((await manifest(transport)).version).toBe(2);
  });
  it('round-trips branches, meta and multiple buckets through a new instance', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    for (const item of [delta(202), delta(1, 1), delta(1, 0)]) await storage.putSimulationDelta(item);
    const overrides = createEmptyManualSimulationOverrides();
    overrides.directorSeeds.push({ id: 's', instruction: '暗潮', status: 'pending', visibility: 'latent', involvedEntityIds: ['npc'] });
    await storage.saveSimulationOverrides('c', overrides); await storage.saveSimulationInjectionSnapshot(snapshot());
    const saved = await new GraphStorage({ transport }).loadSimulation('c');
    expect(saved).toEqual({ deltas: [delta(1, 0), delta(1, 1), delta(202)], overrides, injectionSnapshot: snapshot() });
    expect(Object.keys((await manifest(transport)).simChunks!)).toEqual(['0', '2']);
  });
  it('replaces a simulation delta rather than duplicating it and deletes obsolete immutable chunks', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    await storage.putSimulationDelta(delta()); const first = (await manifest(transport)).simChunks!['0'];
    const replacement = delta(); replacement.ticks[0].eventClocks[0].progress = 80;
    await storage.putSimulationDelta(replacement);
    expect((await storage.loadSimulation('c')).deltas).toEqual([replacement]);
    expect(await transport.readBytes(first)).toBeNull();
  });
  it('shares the per-chat mutex with memory writes and across GraphStorage instances', async () => {
    const transport = new MemoryFileTransport(), a = new GraphStorage({ transport }), b = new GraphStorage({ transport });
    const overrides = createEmptyManualSimulationOverrides(); overrides.vetoes = [{ id: 'veto', group: 'eventClocks', vetoed: true, sourcePath: [{ floorId: 1, swipeId: 0 }], createdAt: 1 }];
    await Promise.all([a.saveDelta(memory()), b.putSimulationDelta(delta()), a.putSimulationDelta(delta(2)), b.saveSimulationOverrides('c', overrides), a.saveSimulationInjectionSnapshot(snapshot()), b.saveOverrides('c', createEmptyManualOverrides())]);
    expect(await a.getDeltas('c', { includeEmbeddings: false })).toEqual([memory()]);
    expect(await b.loadSimulation('c')).toEqual({ deltas: [delta(), delta(2)], overrides, injectionSnapshot: snapshot() });
    expect((await manifest(transport)).revision).toBe(6);
  });
  it.each(['chunk', 'manifest'])('keeps the previous revision intact after a %s upload failure', async stage => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    await storage.putSimulationDelta(delta()); const before = await manifest(transport);
    const originalWrite = transport.writeBytes.bind(transport);
    const write = vi.spyOn(transport, 'writeBytes').mockImplementation(async (fileName, bytes, signal) => {
      if (stage === 'chunk' ? fileName.includes('_sim_') : fileName.endsWith('_manifest.json')) throw new Error(`failed ${stage}`);
      return originalWrite(fileName, bytes, signal);
    });
    await expect(storage.putSimulationDelta(delta(2))).rejects.toThrow(`failed ${stage}`); write.mockRestore();
    expect(await manifest(transport)).toEqual(before);
    expect((await storage.loadSimulation('c')).deltas).toEqual([delta()]);
    expect([...transport.files.keys()].sort()).toEqual([path(), before.simChunks!['0']].sort());
  });
  it('does not commit cancelled writes', async () => {
    const storage = new GraphStorage();
    await expect(storage.putSimulationDelta(delta(), AbortSignal.abort())).rejects.toThrow();
    expect((await storage.loadSimulation('c')).deltas).toEqual([]);
  });
  it('exports and imports all simulation fields, remaps chat identity and preserves memory', async () => {
    const storage = new GraphStorage(); await storage.saveDelta(memory()); await storage.putSimulationDelta(delta()); await storage.saveSimulationInjectionSnapshot(snapshot());
    const bundle = await storage.exportChatBundle('c'); expect(bundle.simulation?.deltas).toEqual([delta()]);
    await storage.importChatBundle(bundle, 'copy');
    const copy = await storage.loadSimulation('copy');
    expect(copy.deltas[0]).toMatchObject({ key: 'copy::1::0', chatId: 'copy' }); expect(copy.injectionSnapshot?.chatId).toBe('copy');
    expect((await storage.getDeltas('copy'))[0].key).toBe('copy::1::0');
    expect(parseExportBundle(await storage.exportJson('copy')).simulation).toEqual(copy);
  });
  it('clears existing simulation on old backup import, including immutable files', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    await storage.putSimulationDelta(delta()); await storage.saveSimulationOverrides('c', createEmptyManualSimulationOverrides());
    const previous = await manifest(transport); await storage.importChatBundle(oldBundle());
    expect(await storage.loadSimulation('c')).toEqual({ deltas: [], overrides: createEmptyManualSimulationOverrides(), injectionSnapshot: null });
    expect(await transport.readBytes(previous.simMetaFile!)).toBeNull(); expect(await transport.readBytes(previous.simChunks!['0'])).toBeNull();
  });
  it('atomically invalidates future floor branches, scoped overrides, seeds, offsets and snapshots', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    await storage.putSimulationDelta(delta(1)); await storage.putSimulationDelta(delta(2)); await storage.putSimulationDelta(delta(3, 1));
    const overrides = createEmptyManualSimulationOverrides();
    const future = { id: 'future', group: 'eventClocks' as const, sourcePath: [{ floorId: 2, swipeId: 0 }], createdAt: 2 };
    const keep = { id: 'keep', group: 'eventClocks' as const, sourcePath: [{ floorId: 1, swipeId: 0 }], createdAt: 1 };
    overrides.patches = [{ ...future, patch: { summary: 'future' } }, { ...keep, patch: { summary: 'keep' } }];
    overrides.vetoes = [{ ...future, vetoed: true }, { ...keep, vetoed: true }];
    overrides.visibilityOverrides = [{ ...future, visibility: 'surfaced' }];
    overrides.directorSeeds = [{ id: 'future', instruction: 'x', status: 'pending', visibility: 'latent', involvedEntityIds: [], source: { floorId: 2, swipeId: 0 } }];
    overrides.timeOffsets = [{ days: 5, source: { floorId: 2, swipeId: 0 }, sourcePath: future.sourcePath, createdAt: 3 }];
    await storage.saveSimulationOverrides('c', overrides); await storage.saveSimulationInjectionSnapshot(snapshot());
    const before = (await manifest(transport)).revision;
    expect(await storage.invalidateSimulationDeltasFromFloor('c', 2)).toEqual(['c::2::0', 'c::3::1']);
    const after = await storage.loadSimulation('c'); expect(after.deltas).toEqual([delta(1)]);
    expect(after.overrides.patches).toEqual([{ ...keep, patch: { summary: 'keep' } }]); expect(after.overrides.vetoes).toEqual([{ ...keep, vetoed: true }]);
    expect(after.overrides.visibilityOverrides).toEqual([]); expect(after.overrides.directorSeeds).toEqual([]); expect(after.overrides.timeOffsets).toEqual([]);
    expect(after.injectionSnapshot).toBeNull(); expect((await manifest(transport)).revision).toBe(before + 1);
  });
  it('invalidates memory and simulation together with one manifest commit', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    await storage.saveDeltas([memory(1), memory(2)]); await storage.putSimulationDelta(delta(2));
    const before = (await manifest(transport)).revision;
    await storage.invalidateDeltasFromFloor('c', 2);
    expect((await storage.getDeltas('c', { includeEmbeddings: false }))[1]).toMatchObject({ status: 'stale_edit', proseHash: '' });
    expect((await storage.loadSimulation('c')).deltas).toEqual([]); expect((await manifest(transport)).revision).toBe(before + 1);
  });
  it('leaves both ledgers unchanged if the combined floor invalidation commit fails', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    await storage.saveDelta(memory()); await storage.putSimulationDelta(delta());
    const before = await manifest(transport), originalWrite = transport.writeBytes.bind(transport);
    const write = vi.spyOn(transport, 'writeBytes').mockImplementation(async (file, bytes, signal) => {
      if (file.endsWith('_manifest.json')) throw new Error('atomic root failed');
      return originalWrite(file, bytes, signal);
    });
    await expect(storage.invalidateDeltasFromFloor('c', 1)).rejects.toThrow('atomic root failed'); write.mockRestore();
    expect(await manifest(transport)).toEqual(before);
    expect((await storage.getDeltas('c'))[0].proseHash).toBe('valid'); expect((await storage.loadSimulation('c')).deltas).toEqual([delta()]);
  });
  it('handles deletion on a simulation-only chat and cleans every chat file without affecting others', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    await storage.putSimulationDelta(delta()); await storage.saveSimulationInjectionSnapshot(snapshot());
    await storage.putSimulationDelta({ ...delta(), chatId: 'other', key: 'other::1::0' });
    await storage.deleteChat('c'); expect(await transport.readBytes(path())).toBeNull();
    expect((await storage.loadSimulation('c')).deltas).toEqual([]); expect((await storage.loadSimulation('other')).deltas).toHaveLength(1);
    expect([...transport.files.keys()].every(file => !file.includes(hashChatId('c')))).toBe(true);
  });
  it('clears a simulation-only chat through the existing memory invalidation entrypoint', async () => {
    const storage = new GraphStorage(); await storage.putSimulationDelta(delta());
    expect(await storage.invalidateDeltasFromFloor('c', 1)).toEqual([]);
    expect((await storage.loadSimulation('c')).deltas).toEqual([]);
  });
  it.each([{ simMetaFile: 1 }, { simMetaFile: '../escape' }, { simChunks: [] }, { simChunks: { 0: false } }, { simChunks: { 0: '../escape' } }, { simChunks: { bad: 'user/files/safe.json' } }])('rejects malformed simulation manifest metadata %j', additions => {
    const base = { version: 2, chatId: 'c', revision: 1, updatedAt: 1, metaFile: null, deltaChunks: {}, vectorChunks: {} };
    expect(() => parseManifest(jsonBytes({ ...base, ...additions }), 'c')).toThrow();
  });
  it('validates simulation identity and strict JSON fields before any writes', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport });
    const write = vi.spyOn(transport, 'writeBytes');
    await expect(storage.putSimulationDelta({ ...delta(), key: 'other::1::0' })).rejects.toThrow('归属');
    const simulation = { deltas: [delta()], overrides: createEmptyManualSimulationOverrides(), injectionSnapshot: null };
    for (const mutation of [
      (value: typeof simulation) => { value.deltas[0].ticks[0].eventClocks[0].visibility = 'unknown' as never; },
      (value: typeof simulation) => { value.deltas.push(delta()); },
      (value: typeof simulation) => { value.deltas[0].ticks[0].eventClocks[0].progress = -1; },
      (value: typeof simulation) => { value.overrides.seedCancellations = [{ id: 'bad', sourcePath: [{ floorId: -1, swipeId: 0 }], createdAt: 1 }]; },
    ]) {
      const invalid = structuredClone(simulation); mutation(invalid);
      await expect(storage.importJson(JSON.stringify({ ...oldBundle(), simulation: invalid }))).rejects.toThrow();
    }
    expect(write).not.toHaveBeenCalled();
  });
  it('rejects corrupted simulation chunk ownership instead of returning an empty state', async () => {
    const transport = new MemoryFileTransport(), storage = new GraphStorage({ transport }); await storage.putSimulationDelta(delta());
    const data = await manifest(transport), simPath = data.simChunks!['0'];
    const filename = simPath.slice('user/files/'.length);
    await transport.writeBytes(filename, jsonBytes({ version: 2, chatId: 'wrong', bucket: 0, deltas: [] }));
    await expect(storage.loadSimulation('c')).rejects.toThrow('分片无效');
  });
  it('generates distinct validated filenames for simulation metadata and chunks', () => {
    expect(simMetaFileName('chat', 2, 'abc')).not.toBe(simChunkFileName('chat', '0', 2, 'abc'));
    expect(() => simChunkFileName('../escape', '0', 2, 'abc')).toThrow();
  });
});

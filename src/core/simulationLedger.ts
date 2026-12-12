import type { FloorClockInfo, FloorDelta, FloorTimeMark, ProjectedGraph } from '../types/graph';
import { nextSimulationCreatedAt, type ManualSimulationOverrides, type ProjectedSimulation, type SimulationDelta, type SimulationItem, type SimulationItemGroup, type SimulationOverrideAction, type SimulationSettings, type SimulationSource, type SimulationTickRecord, type SimulationTimeOffset } from '../types/simulation';
import { evaluateWorldTension } from './tensionEngine';
import { formatClock, parseFloorTimeMark } from './timeline';

export const SIMULATION_GROUPS: readonly SimulationItemGroup[] = ['npcAgendas', 'factionStates', 'eventClocks', 'causalBeats'];
const moduleForGroup = { npcAgendas: 'npcAutonomy', factionStates: 'factionDynamics', eventClocks: 'dynamicEvents', causalBeats: 'causalRipple' } as const;
function matchesPath(path: SimulationSource[] | undefined, active: ReadonlyMap<number, number>): boolean {
  return !path || path.every(source => active.get(source.floorId) === source.swipeId);
}
/** Memory facts always win, including over manual locks and edits. */
export function reconcileSimulationItem<T extends SimulationItem>(item: T, graph: ProjectedGraph): T {
  if (item.status === 'vetoed') return item;
  if (item.sourceEventIds?.some(id => graph.manualOverrides.deletedEventIds.includes(id))) return { ...item, status: 'diverged' };
  const loopEvent = item.linkedOpenLoopId ? [...graph.events.values()].find(event => event.openLoop?.id === item.linkedOpenLoopId || event.id === item.linkedOpenLoopId) : undefined;
  if (loopEvent?.openLoop?.status === 'resolved') return { ...item, status: 'resolved' };
  const related = new Set([item.id, ...(item.sourceEventIds ?? []), ...('causeEventIds' in item ? (item.causeEventIds as string[] | undefined) ?? [] : [])]);
  const contradictory = [...graph.edges.values()].some(edge => {
    if (edge.kind !== 'CONTRADICTS' || edge.invalidAtFloor !== undefined) return false;
    return [edge.fromId, edge.toId].some(refId => {
      const otherId = refId === edge.fromId ? edge.toId : edge.fromId;
      if (!related.has(refId) || otherId === refId || related.has(otherId)) return false;
      const ref = graph.events.get(refId), other = graph.events.get(otherId);
      if (other?.modality !== 'FACT') return false;
      return ref?.modality !== 'FACT' || (ref.floorId <= other.floorId
        && ((edge.fromId === otherId && edge.toId === refId) || other.floorId > ref.floorId));
    });
  });
  const invalidState = item.requiredStateEdgeIds?.some(id => !graph.edges.has(id) || graph.edges.get(id)!.invalidAtFloor !== undefined);
  return contradictory || invalidState || loopEvent?.openLoop?.status === 'broken' ? { ...item, status: 'diverged' } : item;
}
function advanceClock(clock: FloorClockInfo, advance: FloorTimeMark, floorId: number): FloorClockInfo {
  const phase = clock.phase + (advance.jump ? 1 : 0), day = advance.jump ? 1 : clock.day + (advance.days ?? 0);
  const slot = advance.slot ?? (advance.days || advance.jump ? undefined : clock.slot);
  return { floorId, phase, day, ...(slot ? { slot } : {}), label: formatClock(phase, day, slot), ...(advance.anchor ? { anchor: advance.anchor } : {}), mark: advance, overridden: true };
}
export function projectSimulation(chatId: string, activeFloorSwipes: SimulationSource[], simDeltas: SimulationDelta[], overrides: ManualSimulationOverrides, graph: ProjectedGraph, settings: SimulationSettings): ProjectedSimulation {
  const paths = [...activeFloorSwipes].sort((a, b) => a.floorId - b.floorId);
  const active = new Map(paths.map(source => [source.floorId, source.swipeId]));
  const result: ProjectedSimulation = { chatId, activeFloorSwipes: paths, npcAgendas: new Map(), factionStates: new Map(), eventClocks: new Map(), causalBeats: new Map(), directorSeeds: [], tension: { value: 0, reasons: [] }, ticks: [], manualOverrides: structuredClone(overrides) };
  const deltas = new Map(simDeltas.filter(delta => delta.chatId === chatId && delta.key === `${chatId}::${delta.floorId}::${delta.swipeId}`).map(delta => [delta.key, delta]));
  const offsets: SimulationTimeOffset[] = [];
  const deletedAtByKey = new Map<string, number>();
  for (const op of overrides.deletions ?? []) {
    if (!matchesPath(op.sourcePath, active)) continue;
    const key = `${op.group}:${op.id}`;
    deletedAtByKey.set(key, Math.max(deletedAtByKey.get(key) ?? -1, op.createdAt));
  }
  for (const source of paths) {
    const delta = deltas.get(`${chatId}::${source.floorId}::${source.swipeId}`);
    if (!delta) continue;
    for (const tick of [...delta.ticks].sort((a, b) => a.createdAt - b.createdAt)) {
      if (tick.status === 'error' || !matchesPath(tick.sourcePath ?? delta.sourcePath, active)) continue;
      const projectedTick = structuredClone(tick);
      for (const group of SIMULATION_GROUPS) {
        projectedTick[group] = (projectedTick[group] as SimulationItem[]).filter(item => {
          const deletedAt = deletedAtByKey.get(`${group}:${item.id}`) ?? -1;
          return !(deletedAt >= 0 && tick.createdAt <= deletedAt);
        }) as never;
      }
      result.ticks.push(projectedTick);
      result.tension = structuredClone(tick.tension);
      for (const group of SIMULATION_GROUPS) {
        if (!settings.modules[moduleForGroup[group]]) continue;
        const target = result[group] as Map<string, SimulationItem>;
        for (const item of tick[group]) {
          if (!matchesPath(item.sourcePath, active) || (item.source && active.get(item.source.floorId) !== item.source.swipeId)) continue;
          const deletedAt = deletedAtByKey.get(`${group}:${item.id}`) ?? -1;
          if (deletedAt >= 0 && tick.createdAt <= deletedAt) continue;
          const previous = target.get(item.id) as (SimulationItem & { causeEventIds?: string[] }) | undefined;
          const merged: SimulationItem & { causeEventIds?: string[] } = { ...item, source: item.source ?? source, sourcePath: item.sourcePath ?? tick.sourcePath ?? delta.sourcePath ?? [source] };
          for (const field of ['requiredStateEdgeIds', 'sourceEventIds', 'linkedOpenLoopId', 'causeEventIds'] as const) {
            if (merged[field] === undefined) {
              if (previous?.[field] !== undefined) Object.assign(merged, { [field]: previous[field] });
              else delete merged[field];
            }
          }
          target.set(item.id, structuredClone(merged));
        }
      }
      if (tick.timeAdvance && settings.modules.timeProgression) offsets.push({ ...tick.timeAdvance, source, sourcePath: tick.sourcePath ?? delta.sourcePath ?? [source], createdAt: tick.createdAt });
    }
  }
  for (const group of SIMULATION_GROUPS) {
    const target = result[group] as Map<string, SimulationItem>;
    for (const [id, item] of target) {
      const deletedAt = deletedAtByKey.get(`${group}:${id}`) ?? -1;
      const operations = [...overrides.patches, ...overrides.lockedSnapshots, ...overrides.vetoes, ...overrides.visibilityOverrides]
        .filter(op => op.id === id && op.group === group && matchesPath(op.sourcePath, active) && (deletedAt < 0 || op.createdAt > deletedAt)).sort((a, b) => a.createdAt - b.createdAt);
      let snapshot: SimulationItem | undefined, patch = {}, vetoed: boolean | undefined, visibility: SimulationItem['visibility'] | undefined;
      for (const op of operations) {
        if ('patch' in op) patch = { ...patch, ...op.patch };
        else if ('locked' in op) snapshot = op.locked ? op.item : undefined;
        else if ('vetoed' in op) vetoed = op.vetoed;
        else visibility = op.visibility;
      }
      const base = snapshot ?? item;
      const status = vetoed === true
        ? 'vetoed' as const
        : vetoed === false && base.status === 'vetoed'
          ? (item.status === 'vetoed' ? 'active' as const : item.status)
          : base.status;
      const patched = { ...base, ...patch, status, locked: !!snapshot, ...(visibility ? { visibility } : {}) };
      target.set(id, reconcileSimulationItem(patched, graph));
    }
  }
  const triggered = new Set(result.ticks.flatMap(tick => tick.triggeredSeedIds));
  result.directorSeeds = overrides.directorSeeds.filter(seed => matchesPath(seed.sourcePath, active) && (!seed.source || active.get(seed.source.floorId) === seed.source.swipeId))
    .map(seed => ({ ...structuredClone(seed), status: overrides.seedCancellations.some(op => op.id === seed.id && matchesPath(op.sourcePath, active))
      ? 'cancelled' : seed.status === 'pending' && triggered.has(seed.id) ? 'triggered' : seed.status }));
  // A later explicit prose time mark supersedes earlier offsets. Unmarked floors do not reset them.
  const bodyClocks = [...(graph.timeline?.floorClocks.values() ?? [])].filter(clock => active.has(clock.floorId)).sort((a, b) => a.floorId - b.floorId);
  const latestBody = bodyClocks.at(-1);
  const lastAdvance = bodyClocks.filter(clock => clock.mark).at(-1)?.floorId ?? -1;
  let clock = latestBody ? structuredClone(latestBody) : undefined;
  if (settings.modules.timeProgression) {
    offsets.push(...overrides.timeOffsets.filter(offset => matchesPath(offset.sourcePath, active) && active.get(offset.source.floorId) === offset.source.swipeId));
    for (const offset of offsets.sort((a, b) => a.source.floorId - b.source.floorId || a.createdAt - b.createdAt)) {
      if (offset.source.floorId < lastAdvance) continue;
      clock = advanceClock(clock ?? { floorId: offset.source.floorId, phase: 1, day: 1, label: 'D1' }, offset, offset.source.floorId);
    }
  }
  if (clock) result.effectiveClock = clock;
  return result;
}
export interface LocalPulseInput { delta: FloorDelta; graph: ProjectedGraph; simulation: ProjectedSimulation; settings: SimulationSettings; now?: number; retryTickId?: string }
export function buildLocalPulseTick(input: LocalPulseInput): SimulationTickRecord {
  const { delta, graph, simulation, settings } = input;
  const tension = evaluateWorldTension(input);
  const createdAt = nextSimulationCreatedAt(simulation, input.now);
  const tick: SimulationTickRecord = { id: input.retryTickId ?? `pulse_${delta.floorId}_${delta.swipeId}_${createdAt}`, mode: 'pulse', status: 'ok', createdAt, tension: tension.nextTension,
    sourcePath: simulation.activeFloorSwipes.filter(path => path.floorId <= delta.floorId).map(path => ({ ...path })),
    npcAgendas: [], factionStates: [], eventClocks: [], causalBeats: [], triggeredSeedIds: [] };
  if (!tick.sourcePath!.some(path => path.floorId === delta.floorId)) tick.sourcePath!.push({ floorId: delta.floorId, swipeId: delta.swipeId });
  for (const group of SIMULATION_GROUPS) {
    if (!settings.modules[moduleForGroup[group]]) continue;
    const changes = [...simulation[group].values()].flatMap(item => {
      const checked = reconcileSimulationItem(item, graph);
      return checked.status !== item.status ? [checked] : [];
    });
    (tick[group] as SimulationItem[]).push(...changes);
  }
  return tick;
}
export function applySimulationOverrideAction(overrides: ManualSimulationOverrides, action: SimulationOverrideAction, projectedSim: ProjectedSimulation): ManualSimulationOverrides {
  const next = structuredClone(overrides);
  const path = projectedSim.activeFloorSwipes.map(source => ({ ...source }));
  const source = path.at(-1);
  const operation = { sourcePath: path, createdAt: nextSimulationCreatedAt(projectedSim, undefined, next) };
  if (action.type === 'addSeed') {
    if (next.directorSeeds.some(seed => seed.id === action.seed.id)) throw new Error('天命种子 ID 重复');
    const { source: _source, sourcePath: _path, createdAt: _createdAt, ...seedFields } = action.seed;
    const seed = Object.fromEntries(Object.entries(structuredClone(seedFields)).filter(([, value]) => value !== undefined)) as typeof seedFields;
    next.directorSeeds.push({ ...seed, ...(source ? { source } : {}), ...operation });
  } else if (action.type === 'cancelSeed') {
    next.seedCancellations.push({ id: action.id, ...operation });
  } else if (action.type === 'timeAdvance') {
    if (!source) throw new Error('没有可绑定的剧情楼层');
    const advance = parseFloorTimeMark(action.advance);
    if (!advance || !(advance.jump || advance.days || advance.slot)) throw new Error('时光跃迁缺少有效时间');
    next.timeOffsets.push({ ...advance, source, ...operation });
  } else {
    const item = projectedSim[action.group].get(action.id);
    if (!item) throw new Error('推演条目不存在');
    const target = { id: action.id, group: action.group, ...operation };
    if (action.type === 'edit') {
      // Identity and provenance cannot be changed through an editor patch.
      const { id: _id, source: _source, sourcePath: _path, locked: _locked, ...patch } = action.patch;
      next.patches.push({ ...target, patch: Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) });
    } else if (action.type === 'lock') {
      const snapshot = Object.fromEntries(Object.entries(structuredClone(item)).filter(([, value]) => value !== undefined)) as SimulationItem;
      next.lockedSnapshots.push({ ...target, locked: action.locked, ...(action.locked ? { item: { ...snapshot, locked: true } } : {}) });
    } else if (action.type === 'delete') (next.deletions ??= []).push({ ...target });
    else if (action.type === 'veto') next.vetoes.push({ ...target, vetoed: action.vetoed });
    else next.visibilityOverrides.push({ ...target, visibility: action.visibility });
  }
  return next;
}

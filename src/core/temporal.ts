import { maxBy } from './maxBy';
import { createEmptyManualOverrides, pendingLoopSnapshot } from '../types/graph';
import type { CognitiveSpan } from '../types/cognitive';
import type { EntityNode, EventNode, FloorDelta, GraphEdge, ManualGraphOverrides, ProjectedGraph } from '../types/graph';
import { deriveGraph, getProjectionSource, projectGraph, type ProjectionOptions } from './ledger';
import { replayTimeline } from './timeline';
import { canReplayWorld, claimScope, edgeFor, predicateScope, projectWorldAsOf, statePredicate } from './cognitive';

const degradedSpanOrigins = new WeakMap<ProjectedGraph, ReadonlyMap<string, CognitiveSpan>>();

export function getOriginalSpans(graph: ProjectedGraph): ReadonlyMap<string, CognitiveSpan> | undefined {
  return graph.world?.spans ?? degradedSpanOrigins.get(graph);
}

function assertFloor(floor: number): void {
  if (!Number.isInteger(floor) || floor < 0) throw new RangeError('asOfFloor must be a non-negative integer');
}

export function projectGraphAsOfFloor(
  chatId: string,
  activeFloorSwipes: ProjectedGraph['activeFloorSwipes'],
  deltas: FloorDelta[],
  asOfFloor: number,
  manualOverrides: ManualGraphOverrides = createEmptyManualOverrides(),
  options: ProjectionOptions & { historical?: boolean; preserveDeletions?: boolean } = {},
): ProjectedGraph {
  assertFloor(asOfFloor);
  return sliceProjectedGraphAsOfFloor(projectGraph(chatId, activeFloorSwipes, deltas, manualOverrides, options), asOfFloor, options);
}

export function sliceProjectedGraphAsOfFloor(graph: ProjectedGraph, asOfFloor: number, options: {
  historical?: boolean; preserveDeletions?: boolean; hiddenFloorIds?: ReadonlySet<number>;
} = {}): ProjectedGraph {
  assertFloor(asOfFloor);
  const source = getProjectionSource(graph);
  if (source && options.hiddenFloorIds && options.hiddenFloorIds !== source.options.hiddenFloorIds) {
    return projectGraphAsOfFloor(graph.chatId, graph.activeFloorSwipes, source.deltas, asOfFloor, source.manualOverrides,
      { ...source.options, ...options });
  }
  const paths = graph.activeFloorSwipes.filter(p => p.floorId <= asOfFloor);
  const sliced = graph.world && canReplayWorld(graph.world) ? deriveGraph(projectWorldAsOf(graph.world, asOfFloor, options), source ?? {
    chatId: graph.chatId, activeFloorSwipes: paths, deltas: [], manualOverrides: graph.manualOverrides, options: {},
  }) : { ...graph, world: undefined, manualOverrides: createEmptyManualOverrides(), activeFloorSwipes: paths,
    timeline: replayTimeline(paths, new Map(paths.flatMap(({ floorId, swipeId }) => {
      const clock = graph.timeline?.floorClocks.get(floorId);
      return !clock ? [] : [[floorId + ':' + swipeId, { status: 'ok', proseHash: graph.floorProseHashes?.get(floorId), timeMark: clock.mark } as FloorDelta]];
    })), new Set()),
    entities: new Map([...graph.entities].filter(([, e]) => e.firstFloor <= asOfFloor).map(([id, e]) =>
      [id, e.lastFloor > asOfFloor ? { ...e, name: id, aliases: [], summary: '', embedding: undefined, lastFloor: asOfFloor } : e])),
    events: new Map([...graph.events].filter(([, e]) => e.floorId <= asOfFloor)),
    spans: new Map([...graph.spans].filter(([, e]) => e.floorId <= asOfFloor)),
    edges: new Map([...graph.edges].filter(([, e]) => e.sourceFloor <= asOfFloor)),
    floorDeltaStatus: new Map([...graph.floorDeltaStatus].filter(([f]) => f <= asOfFloor)) };
  for (const [id, span] of sliced.spans) if (span.eventIds.some(eventId => !sliced.events.has(eventId))) sliced.spans.delete(id);
  if (!sliced.world) {
    const origins = getOriginalSpans(graph);
    if (origins) degradedSpanOrigins.set(sliced, new Map([...origins].filter(([id]) => sliced.spans.has(id))));
  }
  for (const [id, event] of sliced.events) {
    if ((event.openLoop?.resolvedAtFloor ?? 0) > asOfFloor) {
      sliced.events.set(id, { ...event, openLoop: pendingLoopSnapshot(event.openLoop!) });
    }
  }
  for (const [id, edge] of sliced.edges) {
    if (edge.validFromFloor > asOfFloor) sliced.edges.delete(id);
    else if ((edge.invalidAtFloor ?? 0) > asOfFloor) {
      const { invalidAtFloor, ...active } = edge;
      sliced.edges.set(id, active);
    }
  }
  return sliced;
}

export interface StateSlot {
  subjectId: string;
  slotPredicate: 'holder' | 'location' | 'life' | 'faction' | 'health';
  scope: string;
  valueId: string;
  sequence: number;
  edge: GraphEdge;
  validFromFloor: number;
  invalidAtFloor?: number;
}

function stateSlot(graph: ProjectedGraph, edge: GraphEdge): StateSlot | undefined {
  if (edge.kind !== 'STATE') return;
  const assertion = graph.world?.assertionHistory.get(edge.id);
  const claim = assertion && graph.world?.claims.get(assertion.claim);
  const { predicate, reverse } = claim ? { predicate: claim.predicate, reverse: false }
    : statePredicate(edge.label, graph.entities.get(edge.fromId)?.kind, graph.entities.get(edge.toId)?.kind);
  if (!['holder', 'location', 'life', 'faction', 'health'].includes(predicate)) return;
  const scope = claim ? claimScope(claim) : edge.scope ?? predicateScope(edge.label);
  return { subjectId: reverse ? edge.toId : edge.fromId, sequence: edge.sequence ?? 0, slotPredicate: predicate as StateSlot['slotPredicate'], scope, valueId: reverse ? edge.fromId : edge.toId,
    edge, validFromFloor: edge.validFromFloor, ...(edge.invalidAtFloor !== undefined ? { invalidAtFloor: edge.invalidAtFloor } : {}) };
}

export function buildStateSlotIndex(graph: ProjectedGraph, includeHistory = true) {
  const history: StateSlot[] = [], conflicts: StateSlot[][] = [];
  const compare = (a: StateSlot, b: StateSlot) => a.validFromFloor - b.validFromFloor || a.sequence - b.sequence;
  const order = (a: StateSlot, b: StateSlot) => compare(a,b) || a.edge.id.localeCompare(b.edge.id);
  const world = graph.world;
  const active = new Set<string>();
  if (world) {
    const byId = new Map<string, StateSlot>();
    for (const [key, slots] of world.stateSlotHistory) for (const slot of slots) {
      const id = slot.assertionId;
      if (slot.scope !== 'world' || world.retractions.get(id)?.reason === 'user_delete') continue;
      const a = world.assertionHistory.get(id)!;
      const source = world.sources.get(slot.at.sourceId);
      const edge = graph.edges.get(id) ?? (includeHistory && source
        ? edgeFor(a, world.claims.get(slot.claim)!, source.floorId, source.swipeId) : undefined);
      if (!edge) continue;
      const state = stateSlot(graph, edge);
      if (!state) continue;
      if (slot.supersededAt) state.invalidAtFloor = Math.min(state.invalidAtFloor ?? Infinity, slot.supersededAt.floorOrder);
      if (world.stateSlots.has(key) && world.assertions.has(id)) active.add(id);
      byId.set(id, state);
      history.push(state);
    }
    for (const conflict of world.slotConflicts) {
      if (conflict.scope !== 'world') continue;
      const group = conflict.assertionIds.flatMap(id => byId.get(id) ?? []);
      if (new Set(group.map(s => s.valueId)).size > 1) conflicts.push(group.sort(order));
    }
  } else {
    const groups = new Map<string, StateSlot[]>();
    for (const edge of graph.edges.values()) {
      const state = stateSlot(graph, edge);
      if (!state) continue;
      const key = JSON.stringify([state.subjectId, state.slotPredicate, state.scope]);
      const group = groups.get(key) ?? []; group.push(state); groups.set(key, group);
      history.push(state);
    }
    for (const group of groups.values()) {
      group.sort(order);
      for (let start = 0; start < group.length;) {
        let end = start + 1;
        while (end < group.length && compare(group[start], group[end]) === 0) end++;
        const same = group.slice(start, end);
        if (new Set(same.map(state => state.valueId)).size > 1) conflicts.push(same);
        const next = group[end];
        if (next) for (const state of same) state.invalidAtFloor = Math.min(state.invalidAtFloor ?? Infinity, next.validFromFloor);
        start = end;
      }
    }
  }
  history.sort(order);
  const getStateHistory = (subjectId: string, slot?: string) => history.filter(state => state.subjectId === subjectId && (!slot || state.slotPredicate === slot));
  const getStatesAtFloor = (subjectId: string, floorId: number, slot?: string) => getStateHistory(subjectId, slot)
    .filter(state => state.validFromFloor <= floorId && (state.invalidAtFloor === undefined || floorId < state.invalidAtFloor));
  const currentFloor = Math.max(0, maxBy(graph.activeFloorSwipes, path => path.floorId), maxBy(history, state => state.validFromFloor));
  const getCurrentStates = (subjectId: string, slot?: string) => getStatesAtFloor(subjectId, currentFloor, slot)
    .filter(state => !world || active.has(state.edge.id));
  return { getConflicts: () => conflicts, getStateHistory, getStatesAtFloor, getCurrentStates };
}

export function describeEventTemporalMeta(event: EventNode, graph: ProjectedGraph, edges: Iterable<GraphEdge>, deltas: FloorDelta[] = []) {
  const source = getProjectionSource(graph);
  const writes = (deltas.length ? deltas : source?.deltas ?? []).filter(delta => delta.chatId === graph.chatId && delta.floorId === event.floorId && delta.swipeId === event.swipeId && delta.upsertEvents.some(node => node.id === event.id));
  return {
    storyTime: graph.timeline?.floorClocks.get(event.floorId),
    recordedAtFloor: event.floorId,
    knowledgeAcquisitions: [...edges].filter(edge => edge.kind === 'KNOWS' && edge.toId === event.id)
      .map(edge => ({ actorId: edge.fromId, acquiredAtFloor: edge.validFromFloor, evidenceEdgeId: edge.id })),
    ...(writes.length ? { extractedAt: maxBy(writes, delta => delta.extractedAt) } : {}),
  };
}

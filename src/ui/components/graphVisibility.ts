import type { EntityKind, EntityNode, EventNode, GraphEdge, ProjectedGraph } from '../../types';
import { ENTITY_KIND_LABELS, TOM_GAP_EDGE_KINDS } from './labels';

export type GraphSelection =
  | { kind: 'entity'; id: string }
  | { kind: 'event'; id: string }
  | { kind: 'edge'; id: string }
  | null;

export type GraphViewMode = 'auto' | 'focused' | 'entities' | 'ego' | 'all';
export type EdgeFilterKind = 'all' | 'causal' | 'tom' | 'state';

export const AUTO_FOCUS_THRESHOLD = 250;
export const FOCUSED_RECENT_FLOORS = 40;
export const FOCUSED_TOP_ENTITIES = 60;

export interface VisibleNodeData {
  id: string;
  nodeType: 'entity' | 'event';
  label: string;
  sublabel?: string;
  radius: number;
  degree: number;
  locked: boolean;
  entity?: EntityNode;
  event?: EventNode;
  hasOpenLoop: boolean;
}

export interface VisibleLinkData {
  id: string;
  edge?: GraphEdge;
  sourceId: string;
  targetId: string;
  isInvalid: boolean;
  isTomGap: boolean;
  isParticipation?: boolean;
  curveOffset: number;
}

export interface GraphVisibilityStats {
  entities: number;
  events: number;
  edges: number;
  invalidEdges: number;
}

export interface GraphVisibilityMeta {
  totalGraphNodes: number;
  requestedMode: Exclude<GraphViewMode, 'auto'>;
  activeMode: Exclude<GraphViewMode, 'auto'>;
  isAutoFocused: boolean;
  egoFallback: boolean;
  maxVisibleFloor: number;
}

export interface GraphVisibilityInput {
  graph: ProjectedGraph | null;
  maxFloor: number | null;
  searchQuery: string;
  viewMode: GraphViewMode;
  selection: GraphSelection;
  xrayOverlay: boolean;
  xraySets: {
    seeds: ReadonlySet<string>;
    activeNodes: ReadonlySet<string>;
    activeEdges: ReadonlySet<string>;
  };
  covenantOverlay: boolean;
  covenantNodeIds: ReadonlySet<string>;
  showEntities: boolean;
  showEvents: boolean;
  showInvalidEdges: boolean;
  edgeFilter: EdgeFilterKind;
  entityKindFilter: EntityKind | 'all';
}

export interface GraphVisibilityResult {
  nodes: VisibleNodeData[];
  links: VisibleLinkData[];
  stats: GraphVisibilityStats;
  viewMeta: GraphVisibilityMeta;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

export function resolveRequestedViewMode(
  totalGraphNodes: number,
  viewMode: GraphViewMode,
): {
  isAutoFocused: boolean;
  requestedMode: Exclude<GraphViewMode, 'auto'>;
} {
  const isAutoFocused = viewMode === 'auto' && totalGraphNodes > AUTO_FOCUS_THRESHOLD;
  const requestedMode: Exclude<GraphViewMode, 'auto'> =
    viewMode === 'auto' ? (isAutoFocused ? 'focused' : 'all') : viewMode;
  return { isAutoFocused, requestedMode };
}

export function computeVisibleGraphElements(
  input: GraphVisibilityInput,
): GraphVisibilityResult {
  const {
    graph,
    maxFloor,
    searchQuery,
    viewMode,
    selection,
    xrayOverlay,
    xraySets,
    covenantOverlay,
    covenantNodeIds,
    showEntities,
    showEvents,
    showInvalidEdges,
    edgeFilter,
    entityKindFilter,
  } = input;

  if (!graph) {
    return {
      nodes: [],
      links: [],
      stats: { entities: 0, events: 0, edges: 0, invalidEdges: 0 },
      viewMeta: {
        totalGraphNodes: 0,
        requestedMode: 'all',
        activeMode: 'all',
        isAutoFocused: false,
        egoFallback: false,
        maxVisibleFloor: 0,
      },
    };
  }

  const totalGraphNodes = graph.entities.size + graph.events.size;
  const { isAutoFocused, requestedMode } = resolveRequestedViewMode(totalGraphNodes, viewMode);

  const isEntityTimeValid = (entity: EntityNode): boolean =>
    maxFloor === null || entity.firstFloor <= maxFloor;

  const isEventTimeValid = (ev: EventNode): boolean =>
    maxFloor === null || ev.floorId <= maxFloor;

  const isNodeTimeValid = (id: string): boolean => {
    const entity = graph.entities.get(id);
    if (entity) return isEntityTimeValid(entity);
    const ev = graph.events.get(id);
    if (ev) return isEventTimeValid(ev);
    return false;
  };

  const isEdgeAllowed = (edge: GraphEdge): { allowed: boolean; isInvalid: boolean } => {
    if (maxFloor !== null && edge.validFromFloor > maxFloor) {
      return { allowed: false, isInvalid: false };
    }
    const isInvalid =
      edge.invalidAtFloor !== undefined &&
      (maxFloor === null || edge.invalidAtFloor <= maxFloor);
    if (isInvalid && !showInvalidEdges) {
      return { allowed: false, isInvalid: true };
    }
    if (edgeFilter === 'causal') {
      if (!['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS'].includes(edge.kind)) {
        return { allowed: false, isInvalid };
      }
    } else if (edgeFilter === 'tom') {
      if (!['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'].includes(edge.kind)) {
        return { allowed: false, isInvalid };
      }
    } else if (edgeFilter === 'state') {
      if (edge.kind !== 'STATE') {
        return { allowed: false, isInvalid };
      }
    }
    return { allowed: true, isInvalid };
  };

  const isEventLoopOpen = (ev: EventNode): boolean =>
    ev.openLoop?.status === 'open' ||
    (ev.openLoop !== undefined &&
      maxFloor !== null &&
      ev.openLoop.resolvedAtFloor !== undefined &&
      ev.openLoop.resolvedAtFloor > maxFloor);

  const q = searchQuery.trim().toLowerCase();
  const entityMatchesQuery = (entity: EntityNode): boolean =>
    entity.name.toLowerCase().includes(q) ||
    entity.id.toLowerCase().includes(q) ||
    entity.summary.toLowerCase().includes(q) ||
    entity.aliases.some((a) => a.toLowerCase().includes(q));

  const getEventFloorClock = (ev: EventNode) =>
    graph.timeline?.active ? graph.timeline.floorClocks.get(ev.floorId) : undefined;

  const eventMatchesQuery = (ev: EventNode): boolean => {
    const floorClock = getEventFloorClock(ev);
    const clockText = floorClock?.spanLabel ?? floorClock?.label;
    return (
      ev.atom.toLowerCase().includes(q) ||
      ev.id.toLowerCase().includes(q) ||
      (ev.sceneTag?.toLowerCase().includes(q) ?? false) ||
      (clockText?.toLowerCase().includes(q) ?? false) ||
      ev.verbatimQuotes.some((quote) => quote.toLowerCase().includes(q))
    );
  };

  // Resolve ego seed nodes when ego mode is requested
  const egoSeedIds: string[] = [];
  if (requestedMode === 'ego' && selection) {
    if (selection.kind === 'entity') {
      const entity = graph.entities.get(selection.id);
      if (entity && isEntityTimeValid(entity)) {
        egoSeedIds.push(entity.id);
      }
    } else if (selection.kind === 'event') {
      const ev = graph.events.get(selection.id);
      if (ev && isEventTimeValid(ev)) {
        egoSeedIds.push(ev.id);
      }
    } else if (selection.kind === 'edge') {
      const edge = graph.edges.get(selection.id);
      if (edge && isEdgeAllowed(edge).allowed) {
        if (isNodeTimeValid(edge.fromId)) egoSeedIds.push(edge.fromId);
        if (isNodeTimeValid(edge.toId)) egoSeedIds.push(edge.toId);
      }
    }
  }

  const egoFallback = requestedMode === 'ego' && egoSeedIds.length === 0;
  const activeMode: Exclude<GraphViewMode, 'auto'> = egoFallback ? 'focused' : requestedMode;

  const effectiveShowEntities = showEntities;
  const effectiveShowEvents = activeMode === 'entities' ? false : showEvents;

  // Build undirected 1-hop adjacency strictly over allowed explicit edges between time-valid nodes
  const explicitAdj = new Map<string, Set<string>>();
  const addExplicitAdj = (a: string, b: string) => {
    if (a === b) return;
    let sa = explicitAdj.get(a);
    if (!sa) {
      sa = new Set<string>();
      explicitAdj.set(a, sa);
    }
    sa.add(b);
    let sb = explicitAdj.get(b);
    if (!sb) {
      sb = new Set<string>();
      explicitAdj.set(b, sb);
    }
    sb.add(a);
  };

  for (const edge of graph.edges.values()) {
    const { allowed } = isEdgeAllowed(edge);
    if (!allowed) continue;
    if (!isNodeTimeValid(edge.fromId) || !isNodeTimeValid(edge.toId)) continue;
    addExplicitAdj(edge.fromId, edge.toId);
  }

  // Search matching + 1-hop allowed explicit edge expansion (never via implicit participation links)
  const searchAllowedIds = new Set<string>();
  if (q.length > 0) {
    const searchDirectIds = new Set<string>();
    if (effectiveShowEntities) {
      for (const entity of graph.entities.values()) {
        if (!isEntityTimeValid(entity)) continue;
        if (entityKindFilter !== 'all' && entity.kind !== entityKindFilter) continue;
        if (entityMatchesQuery(entity)) searchDirectIds.add(entity.id);
      }
    }
    if (effectiveShowEvents) {
      for (const ev of graph.events.values()) {
        if (!isEventTimeValid(ev)) continue;
        if (eventMatchesQuery(ev)) searchDirectIds.add(ev.id);
      }
    }
    for (const id of searchDirectIds) {
      searchAllowedIds.add(id);
      for (const nb of explicitAdj.get(id) ?? []) {
        searchAllowedIds.add(nb);
      }
    }
  }

  const isNodeVisibilityAllowed = (id: string): boolean => {
    const entity = graph.entities.get(id);
    if (entity) {
      return (
        effectiveShowEntities &&
        isEntityTimeValid(entity) &&
        (entityKindFilter === 'all' || entity.kind === entityKindFilter)
      );
    }
    const ev = graph.events.get(id);
    if (ev) {
      return effectiveShowEvents && isEventTimeValid(ev);
    }
    return false;
  };

  // Selection 1-hop retention in pruning views (focused, ego, or active search)
  const isPruningView = activeMode === 'focused' || activeMode === 'ego' || q.length > 0;
  const selectionKeptIds = new Set<string>();
  if (isPruningView && selection) {
    if (selection.kind === 'entity') {
      if (isNodeVisibilityAllowed(selection.id)) {
        selectionKeptIds.add(selection.id);
        for (const nb of explicitAdj.get(selection.id) ?? []) {
          if (isNodeVisibilityAllowed(nb)) selectionKeptIds.add(nb);
        }
      }
    } else if (selection.kind === 'event') {
      const ev = graph.events.get(selection.id);
      if (ev && isNodeVisibilityAllowed(ev.id)) {
        selectionKeptIds.add(ev.id);
        for (const eid of ev.actorIds) {
          if (isNodeVisibilityAllowed(eid)) selectionKeptIds.add(eid);
        }
        for (const eid of ev.targetIds) {
          if (isNodeVisibilityAllowed(eid)) selectionKeptIds.add(eid);
        }
        for (const nb of explicitAdj.get(ev.id) ?? []) {
          if (isNodeVisibilityAllowed(nb)) selectionKeptIds.add(nb);
        }
      }
    } else if (selection.kind === 'edge') {
      const edge = graph.edges.get(selection.id);
      if (
        edge &&
        isEdgeAllowed(edge).allowed &&
        isNodeVisibilityAllowed(edge.fromId) &&
        isNodeVisibilityAllowed(edge.toId)
      ) {
        selectionKeptIds.add(edge.fromId);
        selectionKeptIds.add(edge.toId);
      }
    }
  }

  // Compute maxVisibleFloor across time-valid events
  let maxVisibleFloor = -Infinity;
  for (const ev of graph.events.values()) {
    if (!isEventTimeValid(ev)) continue;
    if (ev.floorId > maxVisibleFloor) maxVisibleFloor = ev.floorId;
  }
  if (maxVisibleFloor === -Infinity) {
    maxVisibleFloor = maxFloor ?? 0;
  }

  // Collect X-Ray forced node IDs (active nodes, seeds, and endpoints of active edges)
  const xrayForcedIds = new Set<string>();
  if (xrayOverlay) {
    for (const id of xraySets.seeds) xrayForcedIds.add(id);
    for (const id of xraySets.activeNodes) xrayForcedIds.add(id);
    for (const edgeId of xraySets.activeEdges) {
      const edge = graph.edges.get(edgeId);
      if (edge) {
        xrayForcedIds.add(edge.fromId);
        xrayForcedIds.add(edge.toId);
      }
    }
  }

  // Compute allowed node subset for focused / ego modes
  let allowedNodeIds: Set<string> | null = null;

  if (activeMode === 'focused') {
    const keptEventIds = new Set<string>();
    const keptEntityIds = new Set<string>();
    const recentCutoff = maxVisibleFloor - FOCUSED_RECENT_FLOORS;
    const entityRankDegree = new Map<string, number>();

    for (const ev of graph.events.values()) {
      if (!isEventTimeValid(ev)) continue;
      for (const eid of ev.actorIds) {
        if (graph.entities.has(eid)) {
          entityRankDegree.set(eid, (entityRankDegree.get(eid) ?? 0) + 1);
        }
      }
      for (const eid of ev.targetIds) {
        if (graph.entities.has(eid)) {
          entityRankDegree.set(eid, (entityRankDegree.get(eid) ?? 0) + 1);
        }
      }

      const shouldKeepEvent =
        isEventLoopOpen(ev) ||
        ev.floorId >= recentCutoff ||
        (xrayOverlay && xrayForcedIds.has(ev.id));

      if (shouldKeepEvent) {
        keptEventIds.add(ev.id);
        for (const eid of ev.actorIds) {
          if (graph.entities.has(eid)) keptEntityIds.add(eid);
        }
        for (const eid of ev.targetIds) {
          if (graph.entities.has(eid)) keptEntityIds.add(eid);
        }
      }
    }

    for (const edge of graph.edges.values()) {
      const { allowed } = isEdgeAllowed(edge);
      if (!allowed) continue;
      const fromIsEntity = graph.entities.has(edge.fromId);
      const toIsEntity = graph.entities.has(edge.toId);
      if (fromIsEntity) {
        entityRankDegree.set(edge.fromId, (entityRankDegree.get(edge.fromId) ?? 0) + 1);
      }
      if (toIsEntity) {
        entityRankDegree.set(edge.toId, (entityRankDegree.get(edge.toId) ?? 0) + 1);
      }
      if (keptEventIds.has(edge.fromId) && toIsEntity) {
        keptEntityIds.add(edge.toId);
      } else if (keptEventIds.has(edge.toId) && fromIsEntity) {
        keptEntityIds.add(edge.fromId);
      }
    }

    const candidateEntities: Array<{ id: string; deg: number; floor: number }> = [];
    for (const entity of graph.entities.values()) {
      if (!isEntityTimeValid(entity)) continue;
      if (entityKindFilter !== 'all' && entity.kind !== entityKindFilter) continue;
      candidateEntities.push({
        id: entity.id,
        deg: entityRankDegree.get(entity.id) ?? 0,
        floor: entity.firstFloor,
      });
    }
    candidateEntities.sort(
      (a, b) => b.deg - a.deg || b.floor - a.floor || a.id.localeCompare(b.id),
    );
    for (let i = 0; i < Math.min(FOCUSED_TOP_ENTITIES, candidateEntities.length); i += 1) {
      keptEntityIds.add(candidateEntities[i].id);
    }

    // Preserve search direct hits + 1-hop allowed explicit neighbors regardless of 40-floor cutoff
    if (q.length > 0) {
      for (const id of searchAllowedIds) {
        if (graph.entities.has(id)) keptEntityIds.add(id);
        if (graph.events.has(id)) keptEventIds.add(id);
      }
    }

    // Preserve selected entity/event/edge + 1-hop allowed explicit neighbors regardless of 40-floor cutoff
    for (const id of selectionKeptIds) {
      if (graph.entities.has(id)) keptEntityIds.add(id);
      if (graph.events.has(id)) keptEventIds.add(id);
    }

    if (xrayOverlay) {
      for (const id of xrayForcedIds) {
        if (graph.entities.has(id)) keptEntityIds.add(id);
        if (graph.events.has(id)) keptEventIds.add(id);
      }
    }

    if (covenantOverlay) {
      for (const id of covenantNodeIds) {
        if (graph.entities.has(id)) keptEntityIds.add(id);
        if (graph.events.has(id)) keptEventIds.add(id);
      }
    }

    allowedNodeIds = new Set<string>();
    for (const id of keptEntityIds) allowedNodeIds.add(id);
    for (const id of keptEventIds) allowedNodeIds.add(id);
  } else if (activeMode === 'ego') {
    const fullAdj = new Map<string, Set<string>>();
    const addAdj = (a: string, b: string) => {
      if (a === b) return;
      let sa = fullAdj.get(a);
      if (!sa) {
        sa = new Set<string>();
        fullAdj.set(a, sa);
      }
      sa.add(b);
      let sb = fullAdj.get(b);
      if (!sb) {
        sb = new Set<string>();
        fullAdj.set(b, sb);
      }
      sb.add(a);
    };

    for (const [id, nbs] of explicitAdj.entries()) {
      for (const nb of nbs) {
        addAdj(id, nb);
      }
    }
    for (const ev of graph.events.values()) {
      if (!isEventTimeValid(ev)) continue;
      for (const eid of ev.actorIds) {
        const ent = graph.entities.get(eid);
        if (ent && isEntityTimeValid(ent)) addAdj(ev.id, eid);
      }
      for (const eid of ev.targetIds) {
        const ent = graph.entities.get(eid);
        if (ent && isEntityTimeValid(ent)) addAdj(ev.id, eid);
      }
    }

    const egoNodes = new Set<string>(egoSeedIds);
    const hop1 = new Set<string>();
    for (const seed of egoSeedIds) {
      for (const nb of fullAdj.get(seed) ?? []) {
        egoNodes.add(nb);
        hop1.add(nb);
      }
    }
    for (const n1 of hop1) {
      for (const nb of fullAdj.get(n1) ?? []) {
        egoNodes.add(nb);
      }
    }
    for (const id of selectionKeptIds) {
      egoNodes.add(id);
    }
    allowedNodeIds = egoNodes;
  }

  const nodeMap = new Map<string, VisibleNodeData>();
  const rawLinks: VisibleLinkData[] = [];
  const degreeMap = new Map<string, number>();

  let entityCount = 0;
  let eventCount = 0;

  if (effectiveShowEntities) {
    for (const entity of graph.entities.values()) {
      if (!isEntityTimeValid(entity)) continue;
      if (allowedNodeIds && !allowedNodeIds.has(entity.id)) continue;
      if (entityKindFilter !== 'all' && entity.kind !== entityKindFilter) continue;
      if (q.length > 0 && !searchAllowedIds.has(entity.id) && !selectionKeptIds.has(entity.id)) {
        continue;
      }
      entityCount += 1;
      nodeMap.set(entity.id, {
        id: entity.id,
        nodeType: 'entity',
        label: entity.name,
        sublabel: ENTITY_KIND_LABELS[entity.kind],
        radius: 17,
        degree: 0,
        locked: Boolean(entity.locked),
        entity,
        hasOpenLoop: false,
      });
    }
  }

  if (effectiveShowEvents) {
    for (const ev of graph.events.values()) {
      if (!isEventTimeValid(ev)) continue;
      if (allowedNodeIds && !allowedNodeIds.has(ev.id)) continue;
      if (q.length > 0 && !searchAllowedIds.has(ev.id) && !selectionKeptIds.has(ev.id)) {
        continue;
      }
      eventCount += 1;
      const floorClock = getEventFloorClock(ev);
      nodeMap.set(ev.id, {
        id: ev.id,
        nodeType: 'event',
        label: truncateText(ev.atom, 18),
        sublabel: floorClock ? `#${ev.floorId} · ${floorClock.label}` : `#${ev.floorId}`,
        radius: 15,
        degree: 0,
        locked: Boolean(ev.locked),
        event: ev,
        hasOpenLoop: isEventLoopOpen(ev),
      });
    }
  }

  let invalidEdgesCount = 0;
  const pairBuckets = new Map<string, VisibleLinkData[]>();
  const explicitPairs = new Set<string>();

  for (const edge of graph.edges.values()) {
    if (maxFloor !== null && edge.validFromFloor > maxFloor) continue;
    if (!nodeMap.has(edge.fromId) || !nodeMap.has(edge.toId)) continue;

    const { allowed, isInvalid } = isEdgeAllowed(edge);
    if (isInvalid) {
      invalidEdgesCount += 1;
    }
    if (!allowed) continue;

    const pairKey =
      edge.fromId < edge.toId
        ? `${edge.fromId}::${edge.toId}`
        : `${edge.toId}::${edge.fromId}`;
    explicitPairs.add(pairKey);

    degreeMap.set(edge.fromId, (degreeMap.get(edge.fromId) ?? 0) + 1);
    degreeMap.set(edge.toId, (degreeMap.get(edge.toId) ?? 0) + 1);

    const link: VisibleLinkData = {
      id: edge.id,
      edge,
      sourceId: edge.fromId,
      targetId: edge.toId,
      isInvalid,
      isTomGap: TOM_GAP_EDGE_KINDS.has(edge.kind),
      curveOffset: 16,
    };
    rawLinks.push(link);

    const bucket = pairBuckets.get(pairKey) ?? [];
    bucket.push(link);
    pairBuckets.set(pairKey, bucket);
  }

  // Fan out parallel edges between the same node pair cleanly
  for (const bucket of pairBuckets.values()) {
    const n = bucket.length;
    bucket.forEach((link, idx) => {
      if (n === 1) {
        link.curveOffset = 18;
      } else {
        const spread = (idx - (n - 1) / 2) * 34;
        const canonOffset = spread === 0 ? 12 : spread;
        link.curveOffset = link.sourceId > link.targetId ? -canonOffset : canonOffset;
      }
    });
  }

  const explicitEdgeCount = rawLinks.length;

  // Add lightweight read-only participation links between visible events and their visible
  // actors/targets when no rendered explicit GraphEdge connects the pair
  const participationLinks: VisibleLinkData[] = [];
  const participationPairs = new Set<string>();
  if (effectiveShowEvents && effectiveShowEntities) {
    for (const node of nodeMap.values()) {
      if (node.nodeType !== 'event' || !node.event) continue;
      const ev = node.event;
      const participantIds = [...ev.actorIds, ...ev.targetIds];
      for (const entityId of participantIds) {
        if (!entityId || entityId === ev.id) continue;
        const entityNode = nodeMap.get(entityId);
        if (!entityNode || entityNode.nodeType !== 'entity') continue;

        const pairKey =
          ev.id < entityId ? `${ev.id}::${entityId}` : `${entityId}::${ev.id}`;
        if (explicitPairs.has(pairKey) || participationPairs.has(pairKey)) continue;
        participationPairs.add(pairKey);

        participationLinks.push({
          id: `mg-part::${ev.id}::${entityId}`,
          sourceId: entityId,
          targetId: ev.id,
          isInvalid: false,
          isTomGap: false,
          isParticipation: true,
          curveOffset: 0,
        });
      }
    }
  }

  const nodes = Array.from(nodeMap.values()).map((n) => {
    const deg = degreeMap.get(n.id) ?? 0;
    n.degree = deg;
    n.radius =
      n.nodeType === 'entity'
        ? Math.min(28, 15 + Math.sqrt(deg) * 3.4)
        : Math.min(22, 13 + (n.event?.salience ?? 0.5) * 6);
    return n;
  });

  return {
    nodes,
    links: [...participationLinks, ...rawLinks],
    stats: {
      entities: entityCount,
      events: eventCount,
      edges: explicitEdgeCount,
      invalidEdges: invalidEdgesCount,
    },
    viewMeta: {
      totalGraphNodes,
      requestedMode,
      activeMode,
      isAutoFocused,
      egoFallback,
      maxVisibleFloor,
    },
  };
}

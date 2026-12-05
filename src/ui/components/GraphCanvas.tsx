import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force';
import {
  Compass,
  Crosshair,
  Eye,
  EyeOff,
  Filter,
  Minus,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  X,
  Zap,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  EdgeKind,
  EntityKind,
  EntityNode,
  EventNode,
  GraphEdge,
  ManuscriptTheme,
  ProjectedGraph,
  RecallSnapshot,
} from '../../types';
import { ENTITY_KIND_LABELS, TOM_GAP_EDGE_KINDS } from './labels';

export type GraphSelection =
  | { kind: 'entity'; id: string }
  | { kind: 'event'; id: string }
  | { kind: 'edge'; id: string }
  | null;

interface SimNode extends SimulationNodeDatum {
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

interface SimLink extends SimulationLinkDatum<SimNode> {
  id: string;
  edge?: GraphEdge;
  sourceId: string;
  targetId: string;
  isInvalid: boolean;
  isTomGap: boolean;
  isParticipation?: boolean;
  curveOffset: number;
}

interface CanvasPalette {
  bg: string;
  dot: string;
  vignette: string;
  ink: string;
  inkMuted: string;
  surface: string;
  entity: string;
  entityFill: string;
  event: string;
  eventFill: string;
  loop: string;
  tom: string;
  invalid: string;
  xray: string;
  xrayGlow: string;
  edgeDefault: string;
  selectionRing: string;
}

function getPalette(theme: ManuscriptTheme): CanvasPalette {
  if (theme === 'night_study') {
    return {
      bg: '#1C1814',
      dot: 'rgba(237, 227, 210, 0.085)',
      vignette: 'rgba(10, 8, 6, 0.44)',
      ink: '#EDE3D2',
      inkMuted: '#A89984',
      surface: '#25201A',
      entity: '#6FA3B5',
      entityFill: '#24353B',
      event: '#D97757',
      eventFill: '#3B251E',
      loop: '#E0A94D',
      tom: '#B584B8',
      invalid: 'rgba(168, 153, 132, 0.36)',
      xray: '#F0B94D',
      xrayGlow: 'rgba(240, 185, 77, 0.42)',
      edgeDefault: 'rgba(208, 195, 174, 0.56)',
      selectionRing: '#EDE3D2',
    };
  }
  return {
    bg: '#F5EFE4',
    dot: 'rgba(102, 82, 58, 0.14)',
    vignette: 'rgba(114, 86, 52, 0.11)',
    ink: '#2B2118',
    inkMuted: '#756452',
    surface: '#FBF7F0',
    entity: '#2C5266',
    entityFill: '#EBF1F2',
    event: '#B85D3B',
    eventFill: '#F7EAE3',
    loop: '#C88A2B',
    tom: '#7A4B7B',
    invalid: 'rgba(117, 100, 82, 0.42)',
    xray: '#D49424',
    xrayGlow: 'rgba(212, 148, 36, 0.36)',
    edgeDefault: 'rgba(65, 49, 35, 0.48)',
    selectionRing: '#2B2118',
  };
}

interface GraphCanvasProps {
  graph: ProjectedGraph | null;
  theme: ManuscriptTheme;
  maxFloor: number | null;
  selection: GraphSelection;
  onSelect: (sel: GraphSelection) => void;
  lastRecall: RecallSnapshot | null;
  xrayOverlay: boolean;
  onToggleXray: () => void;
  hasExtractPreset: boolean;
  hasChronicleFloors: boolean;
  onGoConfigure: () => void;
  onExtractLatest: () => void;
  isExtracting: boolean;
}

interface Camera {
  x: number;
  y: number;
  k: number;
}

function quadPoint(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  t: number,
): [number, number] {
  const mt = 1 - t;
  return [
    mt * mt * x0 + 2 * mt * t * cx + t * t * x1,
    mt * mt * y0 + 2 * mt * t * cy + t * t * y1,
  ];
}

function distToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function computeControlPoint(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  offset: number,
): [number, number] {
  const mx = (x0 + x1) * 0.5;
  const my = (y0 + y1) * 0.5;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  return [mx + nx * offset, my + ny * offset];
}

function drawRoundedDiamond(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
): void {
  const corner = r * 0.28;
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.quadraticCurveTo(x + corner, y - corner, x + r, y);
  ctx.quadraticCurveTo(x + corner, y + corner, x, y + r);
  ctx.quadraticCurveTo(x - corner, y + corner, x - r, y);
  ctx.quadraticCurveTo(x - corner, y - corner, x, y - r);
  ctx.closePath();
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

export function GraphCanvas({
  graph,
  theme,
  maxFloor,
  selection,
  onSelect,
  lastRecall,
  xrayOverlay,
  onToggleXray,
  hasExtractPreset,
  hasChronicleFloors,
  onGoConfigure,
  onExtractLatest,
  isExtracting,
}: GraphCanvasProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [showEntities, setShowEntities] = useState(true);
  const [showEvents, setShowEvents] = useState(true);
  const [showInvalidEdges, setShowInvalidEdges] = useState(true);
  const [edgeFilter, setEdgeFilter] = useState<'all' | 'causal' | 'tom' | 'state'>('all');
  const [entityKindFilter, setEntityKindFilter] = useState<EntityKind | 'all'>('all');
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [hoveredKind, setHoveredKind] = useState<'node' | 'edge' | null>(null);
  const [isDraggingCanvas, setIsDraggingCanvas] = useState(false);

  const simRef = useRef<Simulation<SimNode, SimLink> | null>(null);
  const nodesRef = useRef<SimNode[]>([]);
  const linksRef = useRef<SimLink[]>([]);
  const posCacheRef = useRef<
    Map<string, { x: number; y: number; fx?: number | null; fy?: number | null }>
  >(new Map());
  const cameraRef = useRef<Camera>({ x: 0, y: 0, k: 1 });
  const sizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const needsDrawRef = useRef(true);
  const hasPrewarmedRef = useRef(false);
  const hasCenteredRef = useRef(false);
  const prevNodeCountRef = useRef(0);
  const prevChatIdRef = useRef<string | null>(null);
  const userInteractedCameraRef = useRef(false);

  // Build filtered visible nodes & links
  const { visibleNodes, visibleLinks, stats } = useMemo(() => {
    if (!graph) {
      return {
        visibleNodes: [] as SimNode[],
        visibleLinks: [] as SimLink[],
        stats: { entities: 0, events: 0, edges: 0, invalidEdges: 0 },
      };
    }

    const q = searchQuery.trim().toLowerCase();
    const nodeMap = new Map<string, SimNode>();
    const rawLinks: SimLink[] = [];
    const degreeMap = new Map<string, number>();

    let entityCount = 0;
    let eventCount = 0;

    if (showEntities) {
      for (const entity of graph.entities.values()) {
        if (maxFloor !== null && entity.firstFloor > maxFloor) continue;
        if (entityKindFilter !== 'all' && entity.kind !== entityKindFilter) continue;
        if (q) {
          const hit =
            entity.name.toLowerCase().includes(q) ||
            entity.id.toLowerCase().includes(q) ||
            entity.summary.toLowerCase().includes(q) ||
            entity.aliases.some((a) => a.toLowerCase().includes(q));
          if (!hit) continue;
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

    if (showEvents) {
      for (const ev of graph.events.values()) {
        if (maxFloor !== null && ev.floorId > maxFloor) continue;
        if (q) {
          const hit =
            ev.atom.toLowerCase().includes(q) ||
            ev.id.toLowerCase().includes(q) ||
            (ev.sceneTag?.toLowerCase().includes(q) ?? false) ||
            (ev.storyTime?.toLowerCase().includes(q) ?? false) ||
            ev.verbatimQuotes.some((quote) => quote.toLowerCase().includes(q));
          if (!hit) continue;
        }
        eventCount += 1;
        const loopOpen =
          ev.openLoop?.status === 'open' ||
          (ev.openLoop &&
            maxFloor !== null &&
            ev.openLoop.resolvedAtFloor !== undefined &&
            ev.openLoop.resolvedAtFloor > maxFloor);
        nodeMap.set(ev.id, {
          id: ev.id,
          nodeType: 'event',
          label: ev.storyTime
            ? truncateText(`${ev.storyTime} · ${ev.atom}`, 18)
            : truncateText(ev.atom, 18),
          sublabel: `#${ev.floorId}`,
          radius: 15,
          degree: 0,
          locked: Boolean(ev.locked),
          event: ev,
          hasOpenLoop: Boolean(loopOpen),
        });
      }
    }

    let invalidEdgesCount = 0;
    const pairBuckets = new Map<string, SimLink[]>();
    const explicitPairs = new Set<string>();

    for (const edge of graph.edges.values()) {
      if (maxFloor !== null && edge.validFromFloor > maxFloor) continue;
      if (!nodeMap.has(edge.fromId) || !nodeMap.has(edge.toId)) continue;

      const pairKey =
        edge.fromId < edge.toId
          ? `${edge.fromId}::${edge.toId}`
          : `${edge.toId}::${edge.fromId}`;
      explicitPairs.add(pairKey);

      const isInvalid =
        edge.invalidAtFloor !== undefined &&
        (maxFloor === null || edge.invalidAtFloor <= maxFloor);

      if (isInvalid) {
        invalidEdgesCount += 1;
        if (!showInvalidEdges) continue;
      }

      if (edgeFilter === 'causal') {
        if (!['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS'].includes(edge.kind)) continue;
      } else if (edgeFilter === 'tom') {
        if (!['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'].includes(edge.kind)) continue;
      } else if (edgeFilter === 'state') {
        if (edge.kind !== 'STATE') continue;
      }

      degreeMap.set(edge.fromId, (degreeMap.get(edge.fromId) ?? 0) + 1);
      degreeMap.set(edge.toId, (degreeMap.get(edge.toId) ?? 0) + 1);

      const link: SimLink = {
        id: edge.id,
        edge,
        source: edge.fromId,
        target: edge.toId,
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
          link.curveOffset = spread === 0 ? 12 : spread;
        }
      });
    }

    const explicitEdgeCount = rawLinks.length;

    // Add lightweight read-only participation links between visible events and their visible
    // actors/targets when no explicit GraphEdge connects the pair
    const participationLinks: SimLink[] = [];
    const participationPairs = new Set<string>();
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
          source: entityId,
          target: ev.id,
          sourceId: entityId,
          targetId: ev.id,
          isInvalid: false,
          isTomGap: false,
          isParticipation: true,
          curveOffset: 0,
        });
      }
    }

    const nodes = Array.from(nodeMap.values()).map((n) => {
      const deg = degreeMap.get(n.id) ?? 0;
      n.degree = deg;
      n.radius =
        n.nodeType === 'entity'
          ? Math.min(28, 15 + Math.sqrt(deg) * 3.4)
          : Math.min(22, 13 + (n.event?.salience ?? 0.5) * 6);
      const cached = posCacheRef.current.get(n.id);
      if (cached) {
        n.x = cached.x;
        n.y = cached.y;
        if (cached.fx !== undefined) n.fx = cached.fx;
        if (cached.fy !== undefined) n.fy = cached.fy;
      }
      return n;
    });

    return {
      visibleNodes: nodes,
      visibleLinks: [...participationLinks, ...rawLinks],
      stats: {
        entities: entityCount,
        events: eventCount,
        edges: explicitEdgeCount,
        invalidEdges: invalidEdgesCount,
      },
    };
  }, [graph, maxFloor, searchQuery, showEntities, showEvents, showInvalidEdges, edgeFilter, entityKindFilter]);

  // X-Ray highlight sets
  const xraySets = useMemo(() => {
    const seeds = new Set<string>();
    const activeNodes = new Set<string>();
    const activeEdges = new Set<string>();
    if (xrayOverlay && lastRecall) {
      for (const s of lastRecall.seedScores) {
        if (s.fusedSeedScore > 0.05) seeds.add(s.nodeId);
      }
      for (const id of lastRecall.activatedEntityIds) activeNodes.add(id);
      for (const id of lastRecall.activatedEventIds) activeNodes.add(id);
      for (const id of lastRecall.bridgeEventIds) activeNodes.add(id);
      for (const id of lastRecall.activatedEdgeIds) activeEdges.add(id);
      for (const p of lastRecall.highlightedPaths) activeEdges.add(p.edgeId);
    }
    return { seeds, activeNodes, activeEdges };
  }, [xrayOverlay, lastRecall]);

  // Focal spotlight 1~2 hop neighborhood calculation
  const spotlight = useMemo(() => {
    const focusNodeId =
      hoveredKind === 'node' && hoveredId
        ? hoveredId
        : selection && selection.kind !== 'edge'
          ? selection.id
          : null;
    const focusEdgeId =
      hoveredKind === 'edge' && hoveredId
        ? hoveredId
        : selection?.kind === 'edge'
          ? selection.id
          : null;

    if (!focusNodeId && !focusEdgeId) return null;

    const adj = new Map<string, Array<{ neighbor: string; edgeId: string }>>();
    for (const l of visibleLinks) {
      const a = adj.get(l.sourceId) ?? [];
      a.push({ neighbor: l.targetId, edgeId: l.id });
      adj.set(l.sourceId, a);
      const b = adj.get(l.targetId) ?? [];
      b.push({ neighbor: l.sourceId, edgeId: l.id });
      adj.set(l.targetId, b);
    }

    const hop1Nodes = new Set<string>();
    const hop2Nodes = new Set<string>();
    const hotEdges = new Set<string>();

    if (focusEdgeId) {
      const targetLink = visibleLinks.find((l) => l.id === focusEdgeId);
      if (targetLink) {
        hop1Nodes.add(targetLink.sourceId);
        hop1Nodes.add(targetLink.targetId);
        hotEdges.add(targetLink.id);
      }
      return { primaryId: focusEdgeId, hop1Nodes, hop2Nodes, hotEdges };
    }

    if (focusNodeId) {
      hop1Nodes.add(focusNodeId);
      const firstRing = adj.get(focusNodeId) ?? [];
      for (const item of firstRing) {
        hop1Nodes.add(item.neighbor);
        hotEdges.add(item.edgeId);
      }
      // 2nd hop subtle glow
      for (const n1 of Array.from(hop1Nodes)) {
        if (n1 === focusNodeId) continue;
        for (const item of adj.get(n1) ?? []) {
          if (!hop1Nodes.has(item.neighbor)) {
            hop2Nodes.add(item.neighbor);
          }
          hotEdges.add(item.edgeId);
        }
      }
      return { primaryId: focusNodeId, hop1Nodes, hop2Nodes, hotEdges };
    }
    return null;
  }, [hoveredId, hoveredKind, selection, visibleLinks]);

  const spotlightRef = useRef(spotlight);
  spotlightRef.current = spotlight;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const hoveredRef = useRef({ id: hoveredId, kind: hoveredKind });
  hoveredRef.current = { id: hoveredId, kind: hoveredKind };
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const xrayRef = useRef({ enabled: xrayOverlay, sets: xraySets });
  xrayRef.current = { enabled: xrayOverlay, sets: xraySets };

  // Fit viewport to current nodes
  const fitToView = () => {
    const nodes = nodesRef.current;
    const { w, h } = sizeRef.current;
    if (nodes.length === 0 || w === 0 || h === 0) {
      cameraRef.current = { x: w * 0.5, y: h * 0.5, k: 1 };
      needsDrawRef.current = true;
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const isNarrow = w <= 768;
    const pad = isNarrow ? 52 : 96;
    const bw = Math.max(120, maxX - minX + pad * 2);
    const bh = Math.max(120, maxY - minY + pad * 2);
    const bottomReserve = isNarrow ? 56 : 70;
    const k = Math.max(0.35, Math.min(1.45, Math.min(w / bw, (h - bottomReserve) / bh)));
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    cameraRef.current = {
      x: w * 0.5 - cx * k,
      y: (h - (isNarrow ? 36 : 56)) * 0.5 - cy * k,
      k,
    };
    needsDrawRef.current = true;
  };

  const zoomBy = (factor: number) => {
    const { w, h } = sizeRef.current;
    if (w <= 0 || h <= 0) return;
    userInteractedCameraRef.current = true;
    const cx = w * 0.5;
    const cy = h * 0.5;
    const cam = cameraRef.current;
    const nextK = Math.max(0.25, Math.min(3.2, cam.k * factor));
    const ratio = nextK / cam.k;
    cameraRef.current = {
      x: cx - (cx - cam.x) * ratio,
      y: cy - (cy - cam.y) * ratio,
      k: nextK,
    };
    needsDrawRef.current = true;
  };

  const focusOnWorldPoint = (wx: number, wy: number, targetScale?: number) => {
    const { w, h } = sizeRef.current;
    userInteractedCameraRef.current = true;
    const k = targetScale ?? Math.max(cameraRef.current.k, 1.15);
    cameraRef.current = {
      x: w * 0.5 - wx * k,
      y: (h - 50) * 0.5 - wy * k,
      k,
    };
    needsDrawRef.current = true;
  };

  // Setup / update d3-force simulation
  useEffect(() => {
    const currentChatId = graph?.chatId ?? null;
    if (prevChatIdRef.current !== currentChatId) {
      prevChatIdRef.current = currentChatId;
      posCacheRef.current.clear();
      hasPrewarmedRef.current = false;
      hasCenteredRef.current = false;
      prevNodeCountRef.current = 0;
      userInteractedCameraRef.current = false;
    }

    nodesRef.current = visibleNodes;
    linksRef.current = visibleLinks;

    if (simRef.current) {
      simRef.current.stop();
    }

    if (visibleNodes.length === 0) {
      prevNodeCountRef.current = 0;
      hasPrewarmedRef.current = false;
      hasCenteredRef.current = false;
      userInteractedCameraRef.current = false;
      needsDrawRef.current = true;
      return;
    }

    const isFreshGraph = prevNodeCountRef.current === 0 || !hasPrewarmedRef.current;
    prevNodeCountRef.current = visibleNodes.length;

    const sim = forceSimulation<SimNode>(visibleNodes)
      .force(
        'link',
        forceLink<SimNode, SimLink>(visibleLinks)
          .id((d) => d.id)
          .distance((d) => (d.isParticipation ? 96 : d.isTomGap ? 132 : 108))
          .strength((d) => (d.isParticipation ? 0.24 : d.isInvalid ? 0.22 : 0.55)),
      )
      .force('charge', forceManyBody<SimNode>().strength(-320).distanceMax(440))
      .force('center', forceCenter(0, 0).strength(0.08))
      .force('x', forceX(0).strength(0.04))
      .force('y', forceY(0).strength(0.04))
      .force(
        'collide',
        forceCollide<SimNode>().radius((d) => d.radius + 26).iterations(2),
      )
      .alphaDecay(0.032)
      .on('tick', () => {
        for (const n of visibleNodes) {
          if (n.x !== undefined && n.y !== undefined) {
            posCacheRef.current.set(n.id, {
              x: n.x,
              y: n.y,
              fx: n.fx,
              fy: n.fy,
            });
          }
        }
        needsDrawRef.current = true;
      });

    simRef.current = sim;

    // Pre-warm initial layout so first frame in Atlas is immediately well-formed
    if (isFreshGraph) {
      sim.tick(80);
      for (const n of visibleNodes) {
        if (n.x !== undefined && n.y !== undefined) {
          posCacheRef.current.set(n.id, { x: n.x, y: n.y });
        }
      }
      hasPrewarmedRef.current = true;
      hasCenteredRef.current = false;
      userInteractedCameraRef.current = false;
    }

    if (!hasCenteredRef.current && sizeRef.current.w > 0 && sizeRef.current.h > 0) {
      fitToView();
      hasCenteredRef.current = true;
    }

    let settleFitTimer: number | null = null;
    if (isFreshGraph || !hasCenteredRef.current) {
      settleFitTimer = window.setTimeout(() => {
        if (
          !userInteractedCameraRef.current &&
          nodesRef.current.length > 0 &&
          sizeRef.current.w > 0 &&
          sizeRef.current.h > 0
        ) {
          fitToView();
          hasCenteredRef.current = true;
        }
      }, 160);
    }

    needsDrawRef.current = true;

    return () => {
      if (settleFitTimer !== null) {
        window.clearTimeout(settleFitTimer);
      }
      sim.stop();
    };
  }, [graph?.chatId, visibleNodes, visibleLinks]);

  // Trigger redraw on theme/selection/hover/xray change
  useEffect(() => {
    needsDrawRef.current = true;
  }, [theme, selection, hoveredId, hoveredKind, xrayOverlay, lastRecall]);

  // ResizeObserver & High-DPI Canvas Render Loop
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const updateSize = () => {
      const rect = wrap.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      sizeRef.current = { w, h };
      canvas.width = Math.max(1, Math.floor(w * dpr));
      canvas.height = Math.max(1, Math.floor(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (w > 0 && h > 0) {
        if (!hasCenteredRef.current && nodesRef.current.length > 0) {
          fitToView();
          hasCenteredRef.current = true;
        } else if (cameraRef.current.x === 0 && cameraRef.current.y === 0) {
          cameraRef.current = { x: w * 0.5, y: h * 0.5, k: 1 };
        }
      }
      needsDrawRef.current = true;
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(wrap);

    let rafId = 0;

    const draw = (time: number) => {
      const hasAnimatedOpenLoop = nodesRef.current.some((n) => n.hasOpenLoop);
      const hasXray = xrayRef.current.enabled && xrayRef.current.sets.activeNodes.size > 0;
      const shouldRedraw = needsDrawRef.current || hasAnimatedOpenLoop || hasXray;

      if (shouldRedraw) {
        needsDrawRef.current = false;
        const { w, h } = sizeRef.current;
        if (w <= 0 || h <= 0) {
          rafId = requestAnimationFrame(draw);
          return;
        }
        const pal = getPalette(themeRef.current);
        const cam = cameraRef.current;
        const spot = spotlightRef.current;
        const sel = selectionRef.current;
        const hov = hoveredRef.current;
        const xray = xrayRef.current;

        // 1. Parchment paper base
        ctx.fillStyle = pal.bg;
        ctx.fillRect(0, 0, w, h);

        // 2. Parallax pencil dot-grid
        const gridStep = Math.max(16, 24 * cam.k);
        const offsetX = ((cam.x % gridStep) + gridStep) % gridStep;
        const offsetY = ((cam.y % gridStep) + gridStep) % gridStep;
        ctx.fillStyle = pal.dot;
        for (let gx = offsetX; gx < w; gx += gridStep) {
          for (let gy = offsetY; gy < h; gy += gridStep) {
            ctx.beginPath();
            ctx.arc(gx, gy, 1.05, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        // 3. Soft warm manuscript vignette
        const vig = ctx.createRadialGradient(
          w * 0.5,
          h * 0.48,
          Math.min(w, h) * 0.25,
          w * 0.5,
          h * 0.5,
          Math.max(w, h) * 0.72,
        );
        vig.addColorStop(0, 'rgba(0,0,0,0)');
        vig.addColorStop(1, pal.vignette);
        ctx.fillStyle = vig;
        ctx.fillRect(0, 0, w, h);

        // World space transform
        ctx.save();
        ctx.translate(cam.x, cam.y);
        ctx.scale(cam.k, cam.k);

        const pulse = 0.5 + 0.5 * Math.sin(time * 0.0024);

        // 4. Draw Edges
        for (const link of linksRef.current) {
          const s = link.source as SimNode;
          const t = link.target as SimNode;
          if (s.x === undefined || s.y === undefined || t.x === undefined || t.y === undefined) {
            continue;
          }

          if (link.isParticipation) {
            const inSpot = !spot || spot.hotEdges.has(link.id);
            const bothXrayActive =
              xray.enabled &&
              xray.sets.activeNodes.has(link.sourceId) &&
              xray.sets.activeNodes.has(link.targetId);

            let alpha = spot ? (inSpot ? 0.7 : 0.06) : 0.32;
            if (xray.enabled) {
              alpha = bothXrayActive ? Math.max(alpha, 0.45) : Math.min(alpha, 0.08);
            }

            ctx.save();
            ctx.globalAlpha = alpha;
            ctx.beginPath();
            ctx.moveTo(s.x, s.y);
            ctx.lineTo(t.x, t.y);
            ctx.strokeStyle = pal.inkMuted;
            ctx.setLineDash([2.5, 4]);
            ctx.lineWidth = spot && inSpot ? 1.25 : 0.95;
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.restore();
            continue;
          }

          const isSelected = sel?.kind === 'edge' && sel.id === link.id;
          const isHovered = hov.kind === 'edge' && hov.id === link.id;
          const isXrayEdge = xray.enabled && xray.sets.activeEdges.has(link.id);
          const inSpot = !spot || spot.hotEdges.has(link.id);

          let alpha = inSpot ? 0.88 : 0.12;
          if (xray.enabled && !isXrayEdge && !isSelected && !isHovered) {
            alpha = Math.min(alpha, 0.16);
          }
          if (link.isInvalid && !isSelected && !isHovered) {
            alpha *= 0.65;
          }

          const [cx, cy] = computeControlPoint(s.x, s.y, t.x, t.y, link.curveOffset);

          ctx.save();
          ctx.globalAlpha = alpha;

          // X-Ray warm gold ink wash halo
          if (isXrayEdge) {
            ctx.beginPath();
            ctx.moveTo(s.x, s.y);
            ctx.quadraticCurveTo(cx, cy, t.x, t.y);
            ctx.strokeStyle = pal.xrayGlow;
            ctx.lineWidth = 7 + pulse * 2.5;
            ctx.lineCap = 'round';
            ctx.stroke();
          }

          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(cx, cy, t.x, t.y);

          if (isXrayEdge) {
            ctx.strokeStyle = pal.xray;
            ctx.lineWidth = 2.4;
          } else if (link.isInvalid) {
            ctx.strokeStyle = pal.invalid;
            ctx.setLineDash([4, 5]);
            ctx.lineWidth = 1.25;
          } else if (link.isTomGap) {
            ctx.strokeStyle = pal.tom;
            ctx.setLineDash([6, 4]);
            ctx.lineWidth = isSelected || isHovered ? 2.4 : 1.75;
          } else if (link.edge?.kind === 'CONTRADICTS') {
            ctx.strokeStyle = pal.event;
            ctx.setLineDash([3, 3]);
            ctx.lineWidth = isSelected || isHovered ? 2.4 : 1.65;
          } else {
            ctx.strokeStyle = isSelected || isHovered ? pal.ink : pal.edgeDefault;
            ctx.lineWidth = isSelected || isHovered ? 2.3 : 1.45;
          }

          ctx.stroke();
          ctx.setLineDash([]);

          // Nib-pen arrowhead positioned at edge of target node
          const arrowT = 0.86;
          const [ax, ay] = quadPoint(s.x, s.y, cx, cy, t.x, t.y, arrowT);
          const dx = t.x - cx;
          const dy = t.y - cy;
          const angle = Math.atan2(dy, dx);
          const arrowLen = isSelected || isXrayEdge ? 8.5 : 7;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(
            ax - arrowLen * Math.cos(angle - Math.PI / 6.5),
            ay - arrowLen * Math.sin(angle - Math.PI / 6.5),
          );
          ctx.lineTo(
            ax - arrowLen * Math.cos(angle + Math.PI / 6.5),
            ay - arrowLen * Math.sin(angle + Math.PI / 6.5),
          );
          ctx.closePath();
          ctx.fillStyle = isXrayEdge
            ? pal.xray
            : link.isInvalid
              ? pal.invalid
              : link.isTomGap
                ? pal.tom
                : pal.edgeDefault;
          ctx.fill();

          // Edge semantic label when spotlighted, selected, hovered, or zoomed in
          const showEdgeLabel =
            isSelected ||
            isHovered ||
            isXrayEdge ||
            (spot !== null && spot.hotEdges.has(link.id)) ||
            cam.k >= 1.35;

          if (showEdgeLabel && link.edge?.label) {
            const [lx, ly] = quadPoint(s.x, s.y, cx, cy, t.x, t.y, 0.5);
            const labelText = truncateText(link.edge.label, 18);
            ctx.font = `500 10.5px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`;
            const tw = ctx.measureText(labelText).width;
            const px = 5;
            const ph = 16;
            ctx.fillStyle = pal.surface;
            ctx.globalAlpha = Math.min(0.95, alpha + 0.12);
            ctx.beginPath();
            ctx.roundRect(lx - tw * 0.5 - px, ly - ph * 0.5, tw + px * 2, ph, 4);
            ctx.fill();
            ctx.strokeStyle = isXrayEdge
              ? pal.xray
              : link.isTomGap
                ? pal.tom
                : pal.invalid;
            ctx.lineWidth = 0.8;
            ctx.stroke();

            ctx.fillStyle = isXrayEdge ? pal.ink : link.isTomGap ? pal.tom : pal.inkMuted;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(labelText, lx, ly + 0.5);
          }

          ctx.restore();
        }

        // 5. Draw Nodes
        for (const node of nodesRef.current) {
          if (node.x === undefined || node.y === undefined) continue;

          const isSelected =
            sel !== null && sel.kind !== 'edge' && sel.id === node.id;
          const isHovered = hov.kind === 'node' && hov.id === node.id;
          const isXraySeed = xray.enabled && xray.sets.seeds.has(node.id);
          const isXrayActive = xray.enabled && xray.sets.activeNodes.has(node.id);

          let alpha = 1;
          if (spot) {
            if (spot.hop1Nodes.has(node.id)) {
              alpha = 1;
            } else if (spot.hop2Nodes.has(node.id)) {
              alpha = 0.55;
            } else {
              alpha = 0.14;
            }
          }
          if (xray.enabled && !isXrayActive && !isXraySeed && !isSelected && !isHovered) {
            alpha = Math.min(alpha, 0.2);
          }

          ctx.save();
          ctx.globalAlpha = alpha;

          // X-Ray warm gold halo
          if (isXraySeed || isXrayActive) {
            const glowR = node.radius + (isXraySeed ? 12 + pulse * 5 : 8 + pulse * 3);
            const grad = ctx.createRadialGradient(
              node.x,
              node.y,
              node.radius * 0.4,
              node.x,
              node.y,
              glowR,
            );
            grad.addColorStop(0, pal.xrayGlow);
            grad.addColorStop(1, 'rgba(212, 148, 36, 0)');
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.arc(node.x, node.y, glowR, 0, Math.PI * 2);
            ctx.fill();
          }

          // Open loop low-frequency breathing amber dashed halo
          if (node.hasOpenLoop) {
            ctx.save();
            ctx.beginPath();
            ctx.arc(node.x, node.y, node.radius + 7 + pulse * 3.2, 0, Math.PI * 2);
            ctx.strokeStyle = pal.loop;
            ctx.globalAlpha = alpha * (0.45 + pulse * 0.45);
            ctx.lineWidth = 1.8;
            ctx.setLineDash([4, 4]);
            ctx.stroke();
            ctx.restore();
          }

          if (node.nodeType === 'entity') {
            // Double-ring indigo ink stamp circle
            ctx.beginPath();
            ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
            ctx.fillStyle = pal.entityFill;
            ctx.fill();
            ctx.lineWidth = isSelected || isHovered ? 2.6 : 1.9;
            ctx.strokeStyle = isXraySeed ? pal.xray : pal.entity;
            ctx.stroke();

            // Inner archival seal ring
            ctx.beginPath();
            ctx.arc(node.x, node.y, Math.max(4, node.radius - 3.6), 0, Math.PI * 2);
            ctx.lineWidth = 0.85;
            ctx.strokeStyle = pal.entity;
            ctx.globalAlpha = alpha * 0.48;
            ctx.stroke();
            ctx.globalAlpha = alpha;

            // Entity monogram character
            const glyph = node.label.slice(0, 1).toUpperCase();
            ctx.font = `700 ${Math.round(node.radius * 0.68)}px 'Noto Serif SC', Georgia, serif`;
            ctx.fillStyle = pal.entity;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(glyph, node.x, node.y + 0.5);
          } else {
            // Event node: vermilion wax rounded diamond badge
            drawRoundedDiamond(ctx, node.x, node.y, node.radius);
            ctx.fillStyle = pal.eventFill;
            ctx.fill();

            const mod = node.event?.modality ?? 'FACT';
            if (mod === 'BELIEF') {
              ctx.setLineDash([2.5, 2.5]);
            } else if (mod === 'PLAN') {
              ctx.setLineDash([5, 3]);
            }
            ctx.lineWidth = isSelected || isHovered ? 2.5 : mod === 'FACT' ? 2 : 1.5;
            ctx.strokeStyle = isXraySeed ? pal.xray : pal.event;
            ctx.stroke();
            ctx.setLineDash([]);

            if (mod === 'FACT') {
              drawRoundedDiamond(ctx, node.x, node.y, Math.max(4, node.radius - 3.5));
              ctx.lineWidth = 0.75;
              ctx.globalAlpha = alpha * 0.42;
              ctx.strokeStyle = pal.event;
              ctx.stroke();
              ctx.globalAlpha = alpha;
            }

            // Tiny floor mark inside diamond
            ctx.font = `600 9px 'JetBrains Mono', monospace`;
            ctx.fillStyle = pal.event;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(node.sublabel ?? '', node.x, node.y + 0.5);
          }

          // Selection highlight ring
          if (isSelected) {
            ctx.beginPath();
            ctx.arc(node.x, node.y, node.radius + 5, 0, Math.PI * 2);
            ctx.strokeStyle = pal.selectionRing;
            ctx.lineWidth = 1.6;
            ctx.stroke();
          }

          // Locked wax-seal pin indicator
          if (node.locked) {
            const lx = node.x + node.radius * 0.72;
            const ly = node.y - node.radius * 0.72;
            ctx.beginPath();
            ctx.arc(lx, ly, 5.2, 0, Math.PI * 2);
            ctx.fillStyle = pal.loop;
            ctx.fill();
            ctx.strokeStyle = pal.surface;
            ctx.lineWidth = 1.2;
            ctx.stroke();
          }

          // Node caption below
          const showCaption =
            node.nodeType === 'entity' ||
            isSelected ||
            isHovered ||
            isXrayActive ||
            (spot !== null && spot.hop1Nodes.has(node.id)) ||
            cam.k >= 0.85;

          if (showCaption) {
            const caption = truncateText(node.label, node.nodeType === 'entity' ? 14 : 18);
            ctx.font =
              node.nodeType === 'entity'
                ? `600 12px 'Noto Serif SC', 'Songti SC', serif`
                : `500 11px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`;
            const tw = ctx.measureText(caption).width;
            const ly = node.y + node.radius + 12;

            ctx.fillStyle = pal.bg;
            ctx.globalAlpha = alpha * 0.82;
            ctx.beginPath();
            ctx.roundRect(node.x - tw * 0.5 - 4, ly - 7.5, tw + 8, 15, 4);
            ctx.fill();

            ctx.globalAlpha = alpha;
            ctx.fillStyle = pal.ink;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(caption, node.x, ly);
          }

          ctx.restore();
        }

        ctx.restore();
      }

      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  // Coordinate conversions & hit testing
  const screenToWorld = (sx: number, sy: number): [number, number] => {
    const cam = cameraRef.current;
    return [(sx - cam.x) / cam.k, (sy - cam.y) / cam.k];
  };

  const hitTest = (
    sx: number,
    sy: number,
    isTouch = false,
  ): { kind: 'node'; node: SimNode } | { kind: 'edge'; link: SimLink } | null => {
    const [wx, wy] = screenToWorld(sx, sy);
    const useTouchTolerance = isTouch;
    const scaleDiv = Math.max(0.25, cameraRef.current.k);

    // Check nodes topmost first
    const nodePadPx = 5 + (useTouchTolerance ? 12 : 0);
    const nodes = nodesRef.current;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (n.x === undefined || n.y === undefined) continue;
      const hitR = n.radius + nodePadPx / scaleDiv;
      if (Math.hypot(wx - n.x, wy - n.y) <= hitR) {
        return { kind: 'node', node: n };
      }
    }

    // Check curved explicit edges (participation links are read-only visual threads)
    const edgeThreshold = (8 + (useTouchTolerance ? 10 : 0)) / scaleDiv;
    let bestLink: SimLink | null = null;
    let bestDist = edgeThreshold;
    for (const link of linksRef.current) {
      if (link.isParticipation) continue;
      const s = link.source as SimNode;
      const t = link.target as SimNode;
      if (s.x === undefined || s.y === undefined || t.x === undefined || t.y === undefined) {
        continue;
      }
      const [cx, cy] = computeControlPoint(s.x, s.y, t.x, t.y, link.curveOffset);
      let [px, py] = [s.x, s.y];
      for (let step = 1; step <= 10; step++) {
        const [nx, ny] = quadPoint(s.x, s.y, cx, cy, t.x, t.y, step / 10);
        const d = distToSegment(wx, wy, px, py, nx, ny);
        if (d < bestDist) {
          bestDist = d;
          bestLink = link;
        }
        px = nx;
        py = ny;
      }
    }
    if (bestLink) return { kind: 'edge', link: bestLink };
    return null;
  };

  // Multi-touch pointer tracking for Pinch-to-Zoom & Centroid Pan
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{
    lastMidX: number;
    lastMidY: number;
    lastDist: number;
  } | null>(null);

  // Pointer interaction state
  const pointerRef = useRef<{
    mode: 'none' | 'pan' | 'drag-node' | 'pinch';
    pointerId: number | null;
    pointerType: string;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    node: SimNode | null;
    origFx: number | null | undefined;
    origFy: number | null | undefined;
  }>({
    mode: 'none',
    pointerId: null,
    pointerType: 'mouse',
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
    node: null,
    origFx: undefined,
    origFy: undefined,
  });

  const resetPointerState = () => {
    pointerRef.current = {
      mode: 'none',
      pointerId: null,
      pointerType: 'mouse',
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      moved: false,
      node: null,
      origFx: undefined,
      origFy: undefined,
    };
  };

  const restoreUnmovedDraggedNode = () => {
    const p = pointerRef.current;
    if (p.mode !== 'drag-node' || !p.node) return;
    if (!p.moved) {
      p.node.fx = p.origFx;
      p.node.fy = p.origFy;
      if (p.node.x !== undefined && p.node.y !== undefined) {
        posCacheRef.current.set(p.node.id, {
          x: p.node.x,
          y: p.node.y,
          fx: p.origFx,
          fy: p.origFy,
        });
      }
    } else {
      simRef.current?.alphaTarget(0);
    }
  };

  const initPinchFromActivePointers = () => {
    const pts = Array.from(activePointersRef.current.values());
    if (pts.length < 2) {
      pinchRef.current = null;
      return;
    }
    const [p1, p2] = pts;
    pinchRef.current = {
      lastMidX: (p1.x + p2.x) * 0.5,
      lastMidY: (p1.y + p2.y) * 0.5,
      lastDist: Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
    };
  };

  const handlePointerDown = (e: PointerEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic or unsupported capture
    }

    activePointersRef.current.set(e.pointerId, { x: sx, y: sy });

    // Second finger landed: switch immediately into multi-touch pinch-to-zoom + centroid pan
    if (activePointersRef.current.size >= 2) {
      restoreUnmovedDraggedNode();
      setIsDraggingCanvas(false);
      if (hoveredId !== null) {
        setHoveredId(null);
        setHoveredKind(null);
      }
      pointerRef.current = {
        mode: 'pinch',
        pointerId: null,
        pointerType: e.pointerType,
        startX: sx,
        startY: sy,
        lastX: sx,
        lastY: sy,
        moved: true,
        node: null,
        origFx: undefined,
        origFy: undefined,
      };
      initPinchFromActivePointers();
      return;
    }

    const isTouch = e.pointerType === 'touch';
    const hit = hitTest(sx, sy, isTouch);

    if (hit?.kind === 'node') {
      pointerRef.current = {
        mode: 'drag-node',
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        startX: sx,
        startY: sy,
        lastX: sx,
        lastY: sy,
        moved: false,
        node: hit.node,
        origFx: hit.node.fx,
        origFy: hit.node.fy,
      };
    } else {
      pointerRef.current = {
        mode: 'pan',
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        startX: sx,
        startY: sy,
        lastX: sx,
        lastY: sy,
        moved: false,
        node: null,
        origFx: undefined,
        origFy: undefined,
      };
      setIsDraggingCanvas(true);
    }
  };

  const handlePointerMove = (e: PointerEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, { x: sx, y: sy });
    }

    const p = pointerRef.current;

    if (p.mode === 'pinch' && activePointersRef.current.size >= 2) {
      const pts = Array.from(activePointersRef.current.values());
      const [p1, p2] = pts;
      const midX = (p1.x + p2.x) * 0.5;
      const midY = (p1.y + p2.y) * 0.5;
      const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const prev = pinchRef.current;
      if (prev) {
        userInteractedCameraRef.current = true;
        const cam = cameraRef.current;
        const scaleFactor = dist / prev.lastDist;
        const nextK = Math.max(0.25, Math.min(3.2, cam.k * scaleFactor));
        const ratio = nextK / cam.k;
        cameraRef.current = {
          x: midX - (prev.lastMidX - cam.x) * ratio,
          y: midY - (prev.lastMidY - cam.y) * ratio,
          k: nextK,
        };
        needsDrawRef.current = true;
      }
      pinchRef.current = { lastMidX: midX, lastMidY: midY, lastDist: dist };
      return;
    }

    if (p.mode === 'drag-node' && p.node && p.pointerId === e.pointerId) {
      const dragThreshold = p.pointerType === 'touch' ? 6 : 4;
      if (!p.moved) {
        if (Math.hypot(sx - p.startX, sy - p.startY) <= dragThreshold) {
          return;
        }
        p.moved = true;
      }
      const [wx, wy] = screenToWorld(sx, sy);
      p.node.fx = wx;
      p.node.fy = wy;
      p.node.x = wx;
      p.node.y = wy;
      posCacheRef.current.set(p.node.id, { x: wx, y: wy, fx: wx, fy: wy });
      simRef.current?.alphaTarget(0.18).restart();
      needsDrawRef.current = true;
      return;
    }

    if (p.mode === 'pan' && p.pointerId === e.pointerId) {
      const dx = sx - p.lastX;
      const dy = sy - p.lastY;
      const panThreshold = p.pointerType === 'touch' ? 6 : 4;
      if (Math.hypot(sx - p.startX, sy - p.startY) > panThreshold) {
        p.moved = true;
        userInteractedCameraRef.current = true;
      }
      cameraRef.current.x += dx;
      cameraRef.current.y += dy;
      p.lastX = sx;
      p.lastY = sy;
      needsDrawRef.current = true;
      return;
    }

    // Hover detection (skip touch to prevent sticky hover spotlight)
    if (e.pointerType === 'touch') return;
    const hit = hitTest(sx, sy, false);
    if (hit?.kind === 'node') {
      if (hoveredId !== hit.node.id || hoveredKind !== 'node') {
        setHoveredId(hit.node.id);
        setHoveredKind('node');
      }
    } else if (hit?.kind === 'edge') {
      if (hoveredId !== hit.link.id || hoveredKind !== 'edge') {
        setHoveredId(hit.link.id);
        setHoveredKind('edge');
      }
    } else if (hoveredId !== null) {
      setHoveredId(null);
      setHoveredKind(null);
    }
  };

  const handlePointerUp = (e: PointerEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const p = pointerRef.current;

    if (canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }

    activePointersRef.current.delete(e.pointerId);

    // Smoothly handle finger release during pinch without jumping
    if (p.mode === 'pinch') {
      if (activePointersRef.current.size >= 2) {
        initPinchFromActivePointers();
        return;
      }
      pinchRef.current = null;
      if (activePointersRef.current.size === 1) {
        const [remId, remPos] = Array.from(activePointersRef.current.entries())[0];
        pointerRef.current = {
          mode: 'pan',
          pointerId: remId,
          pointerType: e.pointerType,
          startX: remPos.x,
          startY: remPos.y,
          lastX: remPos.x,
          lastY: remPos.y,
          moved: true,
          node: null,
          origFx: undefined,
          origFy: undefined,
        };
        setIsDraggingCanvas(true);
        return;
      }
      setIsDraggingCanvas(false);
      resetPointerState();
      return;
    }

    if (p.pointerId !== null && p.pointerId !== e.pointerId) {
      return;
    }

    const isTouch = e.pointerType === 'touch';

    if (p.mode === 'drag-node') {
      if (p.moved) {
        simRef.current?.alphaTarget(0);
      } else if (p.node) {
        p.node.fx = p.origFx;
        p.node.fy = p.origFy;
        if (p.node.x !== undefined && p.node.y !== undefined) {
          posCacheRef.current.set(p.node.id, {
            x: p.node.x,
            y: p.node.y,
            fx: p.origFx,
            fy: p.origFy,
          });
        }
        onSelect({ kind: p.node.nodeType, id: p.node.id });
      }
    } else if (p.mode === 'pan') {
      setIsDraggingCanvas(false);
      if (!p.moved) {
        const hit = hitTest(sx, sy, isTouch);
        if (hit?.kind === 'edge') {
          onSelect({ kind: 'edge', id: hit.link.id });
        } else if (!hit) {
          onSelect(null);
        }
      }
    }

    resetPointerState();
  };

  const handlePointerCancel = (e: PointerEvent) => {
    const canvas = canvasRef.current;
    const p = pointerRef.current;

    if (canvas && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }

    activePointersRef.current.delete(e.pointerId);

    if (p.mode === 'pinch') {
      if (activePointersRef.current.size >= 2) {
        initPinchFromActivePointers();
        return;
      }
      pinchRef.current = null;
      if (activePointersRef.current.size === 1) {
        const [remId, remPos] = Array.from(activePointersRef.current.entries())[0];
        pointerRef.current = {
          mode: 'pan',
          pointerId: remId,
          pointerType: e.pointerType,
          startX: remPos.x,
          startY: remPos.y,
          lastX: remPos.x,
          lastY: remPos.y,
          moved: true,
          node: null,
          origFx: undefined,
          origFy: undefined,
        };
        setIsDraggingCanvas(true);
        return;
      }
      setIsDraggingCanvas(false);
      resetPointerState();
      return;
    }

    if (p.pointerId !== null && p.pointerId !== e.pointerId) {
      return;
    }

    if (p.mode === 'drag-node' && p.node) {
      p.node.fx = p.origFx;
      p.node.fy = p.origFy;
      if (p.node.x !== undefined && p.node.y !== undefined) {
        posCacheRef.current.set(p.node.id, {
          x: p.node.x,
          y: p.node.y,
          fx: p.origFx,
          fy: p.origFy,
        });
      }
      if (p.moved) {
        simRef.current?.alphaTarget(0);
      }
      needsDrawRef.current = true;
    } else if (p.mode === 'pan') {
      setIsDraggingCanvas(false);
    }

    resetPointerState();
  };

  const handleLostPointerCapture = (e: PointerEvent) => {
    if (!activePointersRef.current.has(e.pointerId)) return;
    handlePointerCancel(e);
  };

  const handleDoubleClick = (e: MouseEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const hit = hitTest(sx, sy);
    if (hit?.kind === 'node' && hit.node.x !== undefined && hit.node.y !== undefined) {
      focusOnWorldPoint(hit.node.x, hit.node.y, Math.max(cameraRef.current.k, 1.3));
      onSelect({ kind: hit.node.nodeType, id: hit.node.id });
    } else {
      fitToView();
    }
  };

  const handleWheel = (e: WheelEvent) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    userInteractedCameraRef.current = true;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const cam = cameraRef.current;
    const zoomFactor = e.deltaY < 0 ? 1.12 : 0.89;
    const nextK = Math.max(0.25, Math.min(3.2, cam.k * zoomFactor));
    const ratio = nextK / cam.k;
    cameraRef.current = {
      x: sx - (sx - cam.x) * ratio,
      y: sy - (sy - cam.y) * ratio,
      k: nextK,
    };
    needsDrawRef.current = true;
  };

  const handleResetLayout = () => {
    userInteractedCameraRef.current = false;
    posCacheRef.current.clear();
    for (const n of nodesRef.current) {
      n.fx = null;
      n.fy = null;
    }
    simRef.current?.alpha(0.85).restart();
    setTimeout(() => fitToView(), 220);
  };

  const isEmptyGraph = !graph || (graph.entities.size === 0 && graph.events.size === 0);
  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    !showEntities ||
    !showEvents ||
    !showInvalidEdges ||
    edgeFilter !== 'all' ||
    entityKindFilter !== 'all';

  const resetAllFilters = () => {
    setShowEntities(true);
    setShowEvents(true);
    setShowInvalidEdges(true);
    setEdgeFilter('all');
    setEntityKindFilter('all');
    setSearchQuery('');
  };

  return (
    <div class="mg-canvas-wrap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        class={`mg-canvas ${isDraggingCanvas ? 'mg-canvas--grabbing' : hoveredId ? 'mg-canvas--pointer' : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handleLostPointerCapture}
        onDblClick={handleDoubleClick}
        onWheel={handleWheel}
      />

      {/* Top-Left Compact Archival Legend & Node Counts (Desktop) + Mobile Search/Filter Capsule */}
      <div class="mg-atlas-top-left">
        <div class="mg-atlas-legend">
          <span class="mg-legend-item">
            <span class="mg-legend-dot" style={{ background: 'var(--mg-entity)' }} />
            实体 <strong class="mg-mono">{stats.entities}</strong>
          </span>
          <span class="mg-legend-item">
            <span class="mg-legend-diamond" style={{ background: 'var(--mg-event)' }} />
            事件 <strong class="mg-mono">{stats.events}</strong>
          </span>
          <span class="mg-legend-item">
            <span class="mg-legend-dot" style={{ background: 'var(--mg-tom)' }} />
            心智差
          </span>
          <span class="mg-legend-item">
            <span class="mg-legend-dot" style={{ background: 'var(--mg-loop)' }} />
            未决伏笔
          </span>
        </div>

        {/* Mobile Top-Left Compact Search & Filter Pill + Popover (<= 768px) */}
        <div class="mg-atlas-mobile-filter-wrap">
          <button
            type="button"
            class={`mg-atlas-mobile-pill ${mobileFilterOpen || hasActiveFilters ? 'mg-atlas-mobile-pill--active' : ''}`}
            aria-expanded={mobileFilterOpen}
            onClick={() => setMobileFilterOpen((v) => !v)}
          >
            <Search size={13} />
            <Filter size={13} />
            <span>筛选</span>
            <span class="mg-mono mg-atlas-mobile-pill-stat">
              {stats.entities + stats.events}
            </span>
            {hasActiveFilters && <span class="mg-atlas-filter-dot" />}
          </button>

          {mobileFilterOpen && (
            <div class="mg-atlas-mobile-popover">
              <div class="mg-row-between">
                <div class="mg-row" style={{ gap: '8px', fontSize: '11.5px', color: 'var(--mg-ink-secondary)' }}>
                  <span class="mg-legend-item">
                    <span class="mg-legend-dot" style={{ background: 'var(--mg-entity)' }} />
                    实体 <strong class="mg-mono">{stats.entities}</strong>
                  </span>
                  <span class="mg-legend-item">
                    <span class="mg-legend-diamond" style={{ background: 'var(--mg-event)' }} />
                    事件 <strong class="mg-mono">{stats.events}</strong>
                  </span>
                  <span class="mg-hint mg-mono">边 {stats.edges}</span>
                </div>
                <button
                  type="button"
                  class="mg-icon-btn mg-atlas-popover-close"
                  aria-label="收起筛选浮层"
                  onClick={() => setMobileFilterOpen(false)}
                >
                  <X size={14} />
                </button>
              </div>

              <div class="mg-search-box">
                <Search size={14} class="mg-search-icon" />
                <input
                  type="text"
                  class="mg-input mg-search-input"
                  placeholder="检索人物、事件、原话…"
                  value={searchQuery}
                  onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
                />
              </div>

              <div class="mg-carto-row">
                <button
                  type="button"
                  class={`mg-chip ${showEntities ? 'mg-chip--active' : ''}`}
                  onClick={() => setShowEntities((v) => !v)}
                >
                  实体
                </button>
                <button
                  type="button"
                  class={`mg-chip ${showEvents ? 'mg-chip--event-active' : ''}`}
                  onClick={() => setShowEvents((v) => !v)}
                >
                  事件
                </button>
                <button
                  type="button"
                  class={`mg-chip ${showInvalidEdges ? 'mg-chip--active' : ''}`}
                  onClick={() => setShowInvalidEdges((v) => !v)}
                >
                  {showInvalidEdges ? <Eye size={11} /> : <EyeOff size={11} />}
                  失效边 ({stats.invalidEdges})
                </button>
              </div>

              <div class="mg-carto-row">
                {(['all', 'causal', 'tom', 'state'] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    class={`mg-chip ${
                      edgeFilter === kind
                        ? kind === 'tom'
                          ? 'mg-chip--tom-active'
                          : 'mg-chip--active'
                        : ''
                    }`}
                    onClick={() => setEdgeFilter(kind)}
                  >
                    {kind === 'all'
                      ? '全部边'
                      : kind === 'causal'
                        ? '因果/伏笔'
                        : kind === 'tom'
                          ? '心智差'
                          : '状态演化'}
                  </button>
                ))}
              </div>

              {showEntities && (
                <div class="mg-carto-row">
                  <button
                    type="button"
                    class={`mg-chip ${entityKindFilter === 'all' ? 'mg-chip--active' : ''}`}
                    onClick={() => setEntityKindFilter('all')}
                  >
                    全部类
                  </button>
                  {(Object.keys(ENTITY_KIND_LABELS) as EntityKind[]).map((ek) => (
                    <button
                      key={ek}
                      type="button"
                      class={`mg-chip ${entityKindFilter === ek ? 'mg-chip--active' : ''}`}
                      onClick={() => setEntityKindFilter(ek)}
                    >
                      {ENTITY_KIND_LABELS[ek]}
                    </button>
                  ))}
                </div>
              )}

              <div class="mg-row-between" style={{ paddingTop: '2px' }}>
                <button
                  type="button"
                  class="mg-btn mg-btn--xs"
                  onClick={() => {
                    handleResetLayout();
                    setMobileFilterOpen(false);
                  }}
                >
                  <RotateCcw size={12} />
                  重排布局
                </button>
                <button
                  type="button"
                  class="mg-btn mg-btn--xs mg-btn--ghost"
                  onClick={resetAllFilters}
                >
                  重置筛选
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Top-Right Recall X-Ray Overlay Toggle (Desktop) */}
      <div class="mg-atlas-top-right">
        <button
          type="button"
          class={`mg-btn mg-btn--sm ${xrayOverlay ? 'mg-btn--xray' : ''}`}
          disabled={!lastRecall}
          title={
            lastRecall
              ? '将上次召回的种子节点与多跳扩散路径以暖金墨水晕染点亮'
              : '请先在「召回透视」或对话发送后生成一次召回快照'
          }
          onClick={onToggleXray}
        >
          <Zap size={14} />
          召回 X 光{xrayOverlay ? ' · 已开启' : ''}
        </button>
      </div>

      {/* Top-Right Compact Vertical Micro-Capsule Rail (Mobile <= 768px) */}
      <div class="mg-atlas-mobile-rail" aria-label="星图快捷缩放与透视工具">
        <button
          type="button"
          class={`mg-mobile-rail-btn ${xrayOverlay ? 'mg-mobile-rail-btn--xray' : ''}`}
          disabled={!lastRecall}
          title={lastRecall ? '切换召回 X 光高亮' : '暂无召回快照'}
          aria-label="切换召回 X 光高亮"
          onClick={onToggleXray}
        >
          <Zap size={15} />
        </button>
        <div class="mg-mobile-rail-sep" />
        <button
          type="button"
          class="mg-mobile-rail-btn"
          title="放大星图"
          aria-label="放大星图"
          onClick={() => zoomBy(1.25)}
        >
          <Plus size={16} />
        </button>
        <button
          type="button"
          class="mg-mobile-rail-btn"
          title="缩小星图"
          aria-label="缩小星图"
          onClick={() => zoomBy(0.8)}
        >
          <Minus size={16} />
        </button>
        <div class="mg-mobile-rail-sep" />
        <button
          type="button"
          class="mg-mobile-rail-btn"
          title="居中适配全部节点"
          aria-label="居中适配全部节点"
          onClick={() => fitToView()}
        >
          <Crosshair size={15} />
        </button>
      </div>

      {/* Bottom-Left Cartographic Control Bar */}
      <div class="mg-carto-bar">
        {showFilters && (
          <div class="mg-carto-panel">
            <div class="mg-row-between">
              <span class="mg-label">图谱筛选</span>
              <button
                type="button"
                class="mg-btn mg-btn--xs mg-btn--ghost"
                onClick={() => {
                  setShowEntities(true);
                  setShowEvents(true);
                  setShowInvalidEdges(true);
                  setEdgeFilter('all');
                  setEntityKindFilter('all');
                  setSearchQuery('');
                }}
              >
                重置筛选
              </button>
            </div>
            <div class="mg-carto-row">
              <button
                type="button"
                class={`mg-chip ${showEntities ? 'mg-chip--active' : ''}`}
                onClick={() => setShowEntities((v) => !v)}
              >
                实体节点
              </button>
              <button
                type="button"
                class={`mg-chip ${showEvents ? 'mg-chip--event-active' : ''}`}
                onClick={() => setShowEvents((v) => !v)}
              >
                事件节点
              </button>
              <button
                type="button"
                class={`mg-chip ${showInvalidEdges ? 'mg-chip--active' : ''}`}
                onClick={() => setShowInvalidEdges((v) => !v)}
                title="显示已失效的历史状态边（淡铅笔划痕虚线）"
              >
                {showInvalidEdges ? <Eye size={11} /> : <EyeOff size={11} />}
                历史失效边 ({stats.invalidEdges})
              </button>
            </div>
            <div class="mg-carto-row">
              {(['all', 'causal', 'tom', 'state'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  class={`mg-chip ${
                    edgeFilter === kind
                      ? kind === 'tom'
                        ? 'mg-chip--tom-active'
                        : 'mg-chip--active'
                      : ''
                  }`}
                  onClick={() => setEdgeFilter(kind)}
                >
                  {kind === 'all'
                    ? '全部边'
                    : kind === 'causal'
                      ? '因果/伏笔'
                      : kind === 'tom'
                        ? '心智认知差'
                        : '状态演化'}
                </button>
              ))}
            </div>
            {showEntities && (
              <div class="mg-carto-row">
                <button
                  type="button"
                  class={`mg-chip ${entityKindFilter === 'all' ? 'mg-chip--active' : ''}`}
                  onClick={() => setEntityKindFilter('all')}
                >
                  全部实体类
                </button>
                {(Object.keys(ENTITY_KIND_LABELS) as EntityKind[]).map((ek) => (
                  <button
                    key={ek}
                    type="button"
                    class={`mg-chip ${entityKindFilter === ek ? 'mg-chip--active' : ''}`}
                    onClick={() => setEntityKindFilter(ek)}
                  >
                    {ENTITY_KIND_LABELS[ek]}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div class="mg-carto-panel" style={{ padding: '7px 10px' }}>
          <div class="mg-row" style={{ gap: '6px' }}>
            <div class="mg-search-box">
              <Search size={13} class="mg-search-icon" />
              <input
                type="text"
                class="mg-input mg-search-input"
                placeholder="检索人物、事件、原话…"
                value={searchQuery}
                onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
              />
            </div>
            <button
              type="button"
              class={`mg-icon-btn ${showFilters ? 'mg-icon-btn--active' : ''}`}
              title="节点与边类型筛选"
              onClick={() => setShowFilters((v) => !v)}
            >
              <Filter size={14} />
            </button>
            <button
              type="button"
              class="mg-icon-btn"
              title="居中适配全部节点"
              onClick={() => fitToView()}
            >
              <Crosshair size={14} />
            </button>
            <button
              type="button"
              class="mg-icon-btn"
              title="释放固定节点并重新排版"
              onClick={handleResetLayout}
            >
              <RotateCcw size={14} />
            </button>
          </div>
        </div>
      </div>

      {/* Archival Empty State Card */}
      {isEmptyGraph && (
        <div class="mg-empty-folio">
          <div class="mg-empty-card">
            <div class="mg-empty-emblem">
              <Compass size={26} />
            </div>
            <h3 class="mg-empty-title">手稿星图尚未落墨</h3>
            <p class="mg-empty-desc">
              {!hasExtractPreset
                ? '此卷记忆尚为空白。请先前往「预设与规则」配置一个独立副模型 API 渠道，即可在不打扰正文创作的情况下，将对话楼层编织为可溯源的因果与心智星图。'
                : hasChronicleFloors
                  ? '副模型渠道已就绪。点击下方按钮抽取当前楼层，见证人物、事件、伏笔与人物认知差在暖纸星图上渐次生长。'
                  : '当前尚未载入任何对话楼层。请在 SillyTavern 中打开或开始一段对话后，再回到此卷手稿开启抽取。'}
            </p>
            <div class="mg-empty-actions">
              {!hasExtractPreset ? (
                <button
                  type="button"
                  class="mg-btn mg-btn--accent"
                  onClick={onGoConfigure}
                >
                  <Settings size={14} />
                  配置副 API 预设
                </button>
              ) : (
                <button
                  type="button"
                  class="mg-btn mg-btn--accent"
                  disabled={!hasChronicleFloors || isExtracting}
                  onClick={onExtractLatest}
                >
                  <Sparkles size={14} />
                  {isExtracting ? '正在落墨抽取…' : '抽取首个记忆楼层'}
                </button>
              )}
              <button
                type="button"
                class="mg-btn"
                onClick={onGoConfigure}
              >
                查看预设与截断规则
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Subtle Empty Filter Feedback when graph exists but filter hid everything */}
      {!isEmptyGraph && visibleNodes.length === 0 && (
        <div class="mg-empty-folio">
          <div class="mg-empty-card" style={{ maxWidth: '360px', padding: '20px 22px' }}>
            <h4 class="mg-empty-title" style={{ fontSize: '15.5px' }}>
              当前时间切面或筛选条件下无匹配节点
            </h4>
            <p class="mg-empty-desc" style={{ marginBottom: '14px', fontSize: '12.5px' }}>
              尝试拖动底部时间轴向后推移，或清空左下角的检索词与类型筛选。
            </p>
            <button
              type="button"
              class="mg-btn mg-btn--sm"
              onClick={() => {
                setSearchQuery('');
                setShowEntities(true);
                setShowEvents(true);
                setEdgeFilter('all');
                setEntityKindFilter('all');
              }}
            >
              清空筛选条件
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

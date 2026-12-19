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
  Check,
  ChevronDown,
  Compass,
  Crosshair,
  Dna,
  Eye,
  EyeOff,
  Filter,
  KeyRound,
  Minus,
  Orbit,
  Plus,
  Pyramid,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  X,
  Zap,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { sliceProjectedGraphAsOfFloor } from '../../core/temporal';
import type {
  ChapterSummaryNode,
  CovenantHistoryEntry,
  CovenantKnowledgeStatus,
  CovenantLifecycle,
  CovenantParticipantKnowledge,
  CovenantRecord,
  EntityKind,
  GraphEdge,
  ManuscriptTheme,
  ProjectedCovenantState,
  ProjectedGraph,
  RecallSnapshot,
  SimulationSource,
} from '../../types';
import {
  computeCausalityHighlight,
  computeLoomLayout,
  computeOrreryLayout,
  computePrismLayout,
  createDefaultCamera3D,
  fitCamera3D,
  getPresetCameraAngles,
  hitTestNodes3D,
  hitTestPolylines3D,
  lerpCamera3D,
  lerpPositions3D,
  orbitCamera3D,
  panCamera3D,
  resolveActorEpistemicMap,
  selectVisibleLabels3D,
  zoomCamera3D,
  type ActorEpistemicResolution,
  type ActorEpistemicStatus,
  type Camera3D,
  type CameraPreset3D,
  type CausalityHighlight3D,
  type ChapterStratumInput,
  type Graph3DLayoutMode,
  type LabelCandidate3D,
  type Link3DInput,
  type Node3DInput,
  type Vec3,
} from './graph3d';
import {
  getSharedAtlasTokens,
  isPointInViewport,
  isPolylineInViewport,
  render3DCanvas,
  resolveQuadBezierArrowTip,
  type CanvasPalette,
  type CovenantCanvasArc3D,
  type LayoutSceneData3D,
  type ProjectedLink3DRender,
  type ProjectedNode3DRender,
} from './graph3dRenderer';
import { COVENANT_KNOWLEDGE_LABELS, ENTITY_KIND_LABELS } from './labels';
import {
  AUTO_FOCUS_THRESHOLD,
  computeVisibleGraphElements,
  resolveRequestedViewMode,
  type EdgeFilterKind,
  type GraphSelection,
  type GraphViewMode,
  type VisibleLinkData,
  type VisibleNodeData,
} from './graphVisibility';

export type { GraphSelection };

type DimensionMode = '2d' | '3d';

interface CameraAnim3D {
  startTime: number;
  duration: number;
  from: Camera3D;
  to: Camera3D;
}

interface MorphAnim3D {
  startTime: number;
  duration: number;
  fromPositions: Map<string, Vec3>;
  toPositions: Map<string, Vec3>;
  modeChanged: boolean;
}

interface OrbitInertia3D {
  vyaw: number;
  vpitch: number;
  lastTime: number;
}

const MAX_CAMERA_PITCH_3D = 1.42;
const ORBIT_INERTIA_STOP_EPS = 0.0005;
const ORBIT_SENSITIVITY_3D = 0.0065;
const MORPH_DURATION_MAJOR_MS = 460;
const MORPH_DURATION_MINOR_MS = 220;
const CAMERA_FLIGHT_DURATION_MS = 340;
const CAMERA_FOCUS_DURATION_MS = 260;

const HINT_3D_BY_MODE: Record<Graph3DLayoutMode, string> = {
  loom: '左键旋转 · 右键/Shift 平移 · 滚轮缩放 · 双击聚焦',
  orrery: '左键旋转 · 滚轮缩放 · 双击节点设为星核 · 双击空白还原',
  prism: '左键旋转 · 摇至下方透视暗流 · 右上切换角色心镜',
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

const ALL_VIEW_WARN_THRESHOLD = 400;
const LARGE_GRAPH_SIM_THRESHOLD = 120;
const PREWARM_TICKS_PER_FRAME = 7;
const PREWARM_MAX_TICKS = 42;
const ANIMATION_INTERVAL_MS = 66;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

interface SimNode extends VisibleNodeData, SimulationNodeDatum {}

interface SimLink extends VisibleLinkData, SimulationLinkDatum<SimNode> {}

type CovenantCanvasArc = CovenantCanvasArc3D;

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
      covenant: '#F0B64A',
      covenantGlow: 'rgba(240, 182, 74, 0.34)',
      covenantPillBg: '#2E2518',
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
    covenant: '#C9821E',
    covenantGlow: 'rgba(214, 146, 36, 0.3)',
    covenantPillBg: '#FBF4E4',
    edgeDefault: 'rgba(65, 49, 35, 0.48)',
    selectionRing: '#2B2118',
  };
}

interface GraphCanvasProps {
  graph: ProjectedGraph | null;
  chapters?: ChapterSummaryNode[];
  projectedCovenants?: ProjectedCovenantState | null;
  theme: ManuscriptTheme;
  maxFloor: number | null;
  selection: GraphSelection;
  onSelect: (sel: GraphSelection) => void;
  lastRecall: RecallSnapshot | null;
  xrayOverlay: boolean;
  onToggleXray: () => void;
  hasExtractPreset: boolean;
  hasChronicleFloors: boolean;
  canExtractPrevious: boolean;
  onGoConfigure: () => void;
  onGoRules?: () => void;
  onExtractPrevious: () => void;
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

function drawQuadMote2D(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  time: number,
  color: string,
  glowColor: string,
  speed: number,
  radius: number,
  alpha: number,
): void {
  const phase = (time * speed) % 1;
  const [mx, my] = quadPoint(x0, y0, cx, cy, x1, y1, phase);
  const fade = Math.sin(phase * Math.PI);
  const a = alpha * (0.35 + 0.65 * fade);
  if (a <= 0.02) return;

  ctx.save();
  ctx.globalAlpha = a * 0.55;
  ctx.fillStyle = glowColor;
  ctx.beginPath();
  ctx.arc(mx, my, radius * 2.2, 0, Math.PI * 2);
  ctx.fill();

  ctx.globalAlpha = Math.min(1, a * 1.15);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(mx, my, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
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

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function assignDeterministicRingPositions(
  nodes: SimNode[],
  posCache: Map<string, { x: number; y: number; fx?: number | null; fy?: number | null }>,
): void {
  const uncachedEntities: SimNode[] = [];
  const uncachedEvents: SimNode[] = [];

  for (const n of nodes) {
    if (posCache.has(n.id)) continue;
    if (n.nodeType === 'entity') {
      uncachedEntities.push(n);
    } else {
      uncachedEvents.push(n);
    }
  }

  if (uncachedEntities.length === 0 && uncachedEvents.length === 0) return;

  uncachedEntities.sort(
    (a, b) =>
      (a.entity?.firstFloor ?? 0) - (b.entity?.firstFloor ?? 0) || a.id.localeCompare(b.id),
  );
  uncachedEvents.sort(
    (a, b) => (a.event?.floorId ?? 0) - (b.event?.floorId ?? 0) || a.id.localeCompare(b.id),
  );

  for (let i = 0; i < uncachedEntities.length; i += 1) {
    const n = uncachedEntities[i];
    const r = 68 + Math.sqrt(i + 1) * 34;
    const angle = i * GOLDEN_ANGLE;
    n.x = Math.cos(angle) * r;
    n.y = Math.sin(angle) * r;
  }

  const eventBaseR = Math.max(170, 92 + Math.sqrt(uncachedEntities.length + 1) * 34);
  for (let i = 0; i < uncachedEvents.length; i += 1) {
    const n = uncachedEvents[i];
    const r = eventBaseR + Math.sqrt(i + 1) * 36;
    const angle = i * GOLDEN_ANGLE + (n.event?.floorId ?? 0) * 0.13;
    n.x = Math.cos(angle) * r;
    n.y = Math.sin(angle) * r;
  }
}

interface CovenantBranchSliceContext {
  activeSwipeMap: Map<number, number>;
  activeHashMap: Map<number, string>;
  knowsByEventId: Map<string, GraphEdge[]>;
  contradictionsByEventId: Map<string, Array<{ atFloor: number; invalidAtFloor?: number }>>;
}

interface ResolvedCovenantParticipant {
  entityId: string;
  status: Exclude<CovenantKnowledgeStatus, 'revoked'>;
  acquiredAtFloor: number;
}

interface ResolvedCovenantTimeSlice {
  participants: ResolvedCovenantParticipant[];
  isAwaiting: boolean;
}

function matchesCovenantBranchPath(
  path: readonly SimulationSource[] | undefined,
  activeSwipeMap: ReadonlyMap<number, number>,
  activeHashMap: ReadonlyMap<number, string>,
): boolean {
  if (!path) return true;
  return path.every(({ floorId, swipeId, proseHash }) => {
    const activeHash = activeHashMap.get(floorId);
    return (
      activeSwipeMap.get(floorId) === swipeId &&
      (!proseHash || activeHash === undefined || activeHash === proseHash)
    );
  });
}

function getCovenantOpFloor(
  sourcePath: readonly SimulationSource[] | undefined,
  fallbackFloor: number,
): number {
  if (!sourcePath || sourcePath.length === 0) return fallbackFloor;
  let maxF = -1;
  for (const source of sourcePath) {
    if (source.floorId > maxF) maxF = source.floorId;
  }
  return maxF;
}

function getHistoryTargetEntityId(entry: CovenantHistoryEntry): string | undefined {
  return entry.responderId?.trim() || entry.actorId?.trim() || undefined;
}

function buildCovenantBranchSliceContext(
  projectedCovenants: ProjectedCovenantState,
  graph: ProjectedGraph,
): CovenantBranchSliceContext {
  const activeSwipeMap = new Map<number, number>();
  const activeHashMap = new Map<number, string>();
  for (const source of projectedCovenants.activeFloorSwipes ?? []) {
    activeSwipeMap.set(source.floorId, source.swipeId);
    const hash = source.proseHash ?? graph.floorProseHashes?.get(source.floorId);
    if (hash !== undefined) activeHashMap.set(source.floorId, hash);
  }

  const relevantSourceEventIds = new Set<string>();
  for (const cov of projectedCovenants.covenants.values()) {
    for (const evId of cov.sourceEventIds) {
      relevantSourceEventIds.add(evId);
    }
  }

  const knowsByEventId = new Map<string, GraphEdge[]>();
  const contradictionsByEventId = new Map<
    string,
    Array<{ atFloor: number; invalidAtFloor?: number }>
  >();

  if (relevantSourceEventIds.size > 0) {
    for (const edge of graph.edges.values()) {
      if (edge.kind === 'KNOWS' && relevantSourceEventIds.has(edge.toId)) {
        const list = knowsByEventId.get(edge.toId);
        if (list) list.push(edge);
        else knowsByEventId.set(edge.toId, [edge]);
      } else if (edge.kind === 'CONTRADICTS') {
        const from = graph.events.get(edge.fromId);
        const to = graph.events.get(edge.toId);
        if (
          from?.modality === 'FACT' &&
          to &&
          from.floorId >= to.floorId &&
          relevantSourceEventIds.has(to.id)
        ) {
          const item = {
            atFloor: Math.max(edge.validFromFloor, from.floorId),
            invalidAtFloor: edge.invalidAtFloor,
          };
          const list = contradictionsByEventId.get(to.id);
          if (list) list.push(item);
          else contradictionsByEventId.set(to.id, [item]);
        }
        if (
          to?.modality === 'FACT' &&
          from &&
          to.floorId > from.floorId &&
          relevantSourceEventIds.has(from.id)
        ) {
          const item = {
            atFloor: Math.max(edge.validFromFloor, to.floorId),
            invalidAtFloor: edge.invalidAtFloor,
          };
          const list = contradictionsByEventId.get(from.id);
          if (list) list.push(item);
          else contradictionsByEventId.set(from.id, [item]);
        }
      }
    }
  }

  return { activeSwipeMap, activeHashMap, knowsByEventId, contradictionsByEventId };
}

function isCovenantActiveAtFloor(
  cov: CovenantRecord,
  graph: ProjectedGraph,
  projectedCovenants: ProjectedCovenantState,
  maxFloor: number | null,
  ctx: CovenantBranchSliceContext | null,
): { active: boolean; creationFloor: number; creationRecord?: CovenantRecord } {
  if (cov.vetoed) return { active: false, creationFloor: 0 };
  if (maxFloor === null) {
    return {
      active: cov.lifecycle !== 'retired' && cov.lifecycle !== 'broken',
      creationFloor: cov.source?.floorId ?? 0,
    };
  }

  const overrides = projectedCovenants.manualOverrides;
  const activeSwipeMap = ctx?.activeSwipeMap ?? new Map<number, number>();
  const activeHashMap = ctx?.activeHashMap ?? new Map<number, string>();
  const matches = (path?: readonly SimulationSource[]) =>
    matchesCovenantBranchPath(path, activeSwipeMap, activeHashMap);

  const creationRecord = (overrides?.creations ?? [])
    .filter((c) => c.id === cov.id && matches(c.sourcePath) && (!c.source || matches([c.source])))
    .sort((a, b) => a.createdAt - b.createdAt)
    .at(-1);

  const sourceEventFloors = cov.sourceEventIds
    .map((evId) => graph.events.get(evId)?.floorId)
    .filter((f): f is number => f !== undefined);
  const nonRevokedParticipantFloors = cov.participants
    .filter((p) => p.status !== 'revoked')
    .map((p) => p.acquiredAtFloor);
  const historyFloors = cov.history.map((h) => h.floorId);

  const creationFloor =
    cov.source?.floorId ??
    creationRecord?.source?.floorId ??
    (sourceEventFloors.length > 0
      ? Math.min(...sourceEventFloors)
      : nonRevokedParticipantFloors.length > 0
        ? Math.min(...nonRevokedParticipantFloors)
        : historyFloors.length > 0
          ? Math.min(...historyFloors)
          : 0);

  if (creationFloor > maxFloor) {
    return { active: false, creationFloor, creationRecord };
  }

  const lifecycleOps: Array<{ floorId: number; createdAt: number; lifecycle: CovenantLifecycle }> =
    [];
  for (const op of overrides?.patches ?? []) {
    if (op.id !== cov.id || !op.patch.lifecycle || !matches(op.sourcePath)) continue;
    lifecycleOps.push({
      floorId: getCovenantOpFloor(op.sourcePath, -1),
      createdAt: op.createdAt,
      lifecycle: op.patch.lifecycle,
    });
  }

  let lockedAtOrBeforeMax = false;
  const lockOps = (overrides?.locks ?? [])
    .filter((op) => op.id === cov.id && matches(op.sourcePath))
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const op of lockOps) {
    const opFloor = getCovenantOpFloor(op.sourcePath, -1);
    if (opFloor <= maxFloor) {
      lockedAtOrBeforeMax = op.locked;
    }
    if (op.locked && op.snapshot && matches(op.snapshot.sourcePath)) {
      lifecycleOps.push({
        floorId: opFloor,
        createdAt: op.createdAt,
        lifecycle: op.snapshot.lifecycle,
      });
    }
  }
  lifecycleOps.sort((a, b) => a.floorId - b.floorId || a.createdAt - b.createdAt);

  let manualLifecycleAtMax: CovenantLifecycle | undefined;
  let hasLaterInactiveManualOp = false;
  for (const op of lifecycleOps) {
    if (op.floorId <= maxFloor) {
      manualLifecycleAtMax = op.lifecycle;
    } else if (op.lifecycle === 'retired' || op.lifecycle === 'broken') {
      hasLaterInactiveManualOp = true;
    }
  }

  if (manualLifecycleAtMax === 'retired' || manualLifecycleAtMax === 'broken') {
    return { active: false, creationFloor, creationRecord };
  }

  let brokenAtMax = false;
  let brokenAfterMax = false;
  if (!lockedAtOrBeforeMax) {
    for (const edgeId of cov.requiredStateEdgeIds ?? []) {
      const edge = graph.edges.get(edgeId);
      if (!edge || edge.kind !== 'STATE') {
        brokenAtMax = true;
      } else if (edge.invalidAtFloor !== undefined) {
        if (edge.invalidAtFloor <= maxFloor) brokenAtMax = true;
        else brokenAfterMax = true;
      }
    }
    for (const evId of cov.sourceEventIds) {
      for (const item of ctx?.contradictionsByEventId.get(evId) ?? []) {
        if (
          item.atFloor <= maxFloor &&
          (item.invalidAtFloor === undefined || item.invalidAtFloor > maxFloor)
        ) {
          brokenAtMax = true;
        } else if (item.atFloor > maxFloor && item.invalidAtFloor === undefined) {
          brokenAfterMax = true;
        }
      }
    }
  }

  if (brokenAtMax) {
    return { active: false, creationFloor, creationRecord };
  }

  if (cov.lifecycle === 'retired' || cov.lifecycle === 'broken') {
    const explainedAfterMax =
      hasLaterInactiveManualOp || (cov.lifecycle === 'broken' && brokenAfterMax);
    if (!explainedAfterMax) {
      return { active: false, creationFloor, creationRecord };
    }
  }

  return { active: true, creationFloor, creationRecord };
}

function resolveCovenantTimeSlice(
  cov: CovenantRecord,
  graph: ProjectedGraph,
  projectedCovenants: ProjectedCovenantState,
  maxFloor: number | null,
  ctx: CovenantBranchSliceContext | null,
  displayGraph: ProjectedGraph = graph,
): ResolvedCovenantTimeSlice | null {
  const { active, creationFloor, creationRecord } = isCovenantActiveAtFloor(
    cov,
    graph,
    projectedCovenants,
    maxFloor,
    ctx,
  );
  if (!active) return null;

  if (maxFloor === null) {
    const participants: ResolvedCovenantParticipant[] = [];
    for (const p of cov.participants) {
      if (p.status === 'revoked' || !displayGraph.entities.has(p.entityId)) continue;
      participants.push({
        entityId: p.entityId,
        status: p.status,
        acquiredAtFloor: p.acquiredAtFloor,
      });
    }
    return {
      participants,
      isAwaiting: Boolean(cov.pendingOffer && cov.lifecycle === 'awaiting_response'),
    };
  }

  const overrides = projectedCovenants.manualOverrides;
  const activeSwipeMap = ctx?.activeSwipeMap ?? new Map<number, number>();
  const activeHashMap = ctx?.activeHashMap ?? new Map<number, string>();
  const matches = (path?: readonly SimulationSource[]) =>
    matchesCovenantBranchPath(path, activeSwipeMap, activeHashMap);

  const manualPartUpdates = (overrides?.participantUpdates ?? []).filter(
    (op) =>
      op.covenantId === cov.id && matches(op.sourcePath) && matches(op.participant.sourcePath),
  );
  const activeLockSnapshots = (overrides?.locks ?? []).filter(
    (op) =>
      op.id === cov.id &&
      op.locked &&
      op.snapshot &&
      matches(op.sourcePath) &&
      matches(op.snapshot.sourcePath),
  );

  const currentByEntity = new Map<string, CovenantParticipantKnowledge>();
  const candidateIds: string[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (id?: string) => {
    const trimmed = id?.trim();
    if (!trimmed || seenCandidates.has(trimmed)) return;
    seenCandidates.add(trimmed);
    candidateIds.push(trimmed);
  };
  for (const p of cov.participants) {
    currentByEntity.set(p.entityId, p);
    addCandidate(p.entityId);
  }
  if (creationRecord) {
    for (const p of creationRecord.participants) addCandidate(p.entityId);
  }
  for (const entry of cov.history) {
    if (entry.outcome === 'initiated') {
      addCandidate(entry.actorId);
    } else if (
      entry.outcome === 'learned' ||
      entry.outcome === 'revoked' ||
      entry.outcome === 'answered' ||
      entry.outcome === 'intercepted'
    ) {
      addCandidate(getHistoryTargetEntityId(entry));
    }
  }
  for (const op of manualPartUpdates) addCandidate(op.participant.entityId);

  const sourceEventParticipantIds = new Set<string>();
  for (const evId of cov.sourceEventIds) {
    const ev = displayGraph.events.get(evId) ?? graph.events.get(evId);
    if (!ev || ev.floorId > maxFloor) continue;
    for (const id of ev.actorIds) sourceEventParticipantIds.add(id);
    for (const id of ev.targetIds) sourceEventParticipantIds.add(id);
  }

  const participants: ResolvedCovenantParticipant[] = [];

  for (const entityId of candidateIds) {
    const entity = displayGraph.entities.get(entityId);
    if (!entity || entity.firstFloor > maxFloor) continue;

    const curP = currentByEntity.get(entityId);
    const hasLaterHistoryWithinMax =
      curP !== undefined &&
      cov.history.some((entry) => {
        if (entry.floorId <= curP.acquiredAtFloor || entry.floorId > maxFloor) return false;
        if (entry.outcome !== 'learned' && entry.outcome !== 'revoked') return false;
        return getHistoryTargetEntityId(entry) === entityId;
      });

    if (curP && curP.acquiredAtFloor <= maxFloor && !hasLaterHistoryWithinMax) {
      if (curP.status !== 'revoked') {
        participants.push({
          entityId,
          status: curP.status,
          acquiredAtFloor: curP.acquiredAtFloor,
        });
      }
      continue;
    }

    let knowledgeState: { status: CovenantKnowledgeStatus; acquiredAtFloor: number } | null = null;

    let earliestRevokeFloor =
      curP && curP.status === 'revoked' ? curP.acquiredAtFloor : Infinity;
    let earliestNonOriginatorAcq = Infinity;
    for (const entry of cov.history) {
      const targetId = getHistoryTargetEntityId(entry);
      if (targetId !== entityId) continue;
      if (entry.outcome === 'revoked' && entry.floorId < earliestRevokeFloor) {
        earliestRevokeFloor = entry.floorId;
      }
      if (
        (entry.outcome === 'learned' || entry.outcome === 'intercepted') &&
        entry.floorId < earliestNonOriginatorAcq
      ) {
        earliestNonOriginatorAcq = entry.floorId;
      }
    }
    for (const evId of cov.sourceEventIds) {
      for (const edge of ctx?.knowsByEventId.get(evId) ?? []) {
        if (edge.fromId !== entityId) continue;
        const knowsFloor = Math.max(edge.validFromFloor, edge.sourceFloor);
        if (knowsFloor < earliestNonOriginatorAcq) {
          earliestNonOriginatorAcq = knowsFloor;
        }
      }
    }
    let hasManualUpdateAfterMax = false;
    for (const op of manualPartUpdates) {
      if (op.participant.entityId !== entityId) continue;
      if (op.participant.acquiredAtFloor > maxFloor) {
        hasManualUpdateAfterMax = true;
      }
      if (
        op.participant.status !== 'revoked' &&
        op.participant.acquiredAtFloor < earliestNonOriginatorAcq
      ) {
        earliestNonOriginatorAcq = op.participant.acquiredAtFloor;
      }
    }

    // 1. Creation baseline (explicit creation snapshot, or originator overwritten later)
    if (creationRecord) {
      const origP = creationRecord.participants.find((p) => p.entityId === entityId);
      if (origP && origP.acquiredAtFloor <= maxFloor) {
        knowledgeState = { status: origP.status, acquiredAtFloor: origP.acquiredAtFloor };
      }
    } else if (
      earliestRevokeFloor < Infinity &&
      earliestNonOriginatorAcq > earliestRevokeFloor
    ) {
      // Revoked without any prior non-originator acquisition -> must have been an originator at creation
      knowledgeState = { status: 'originator', acquiredAtFloor: creationFloor };
    } else if (
      (earliestRevokeFloor < Infinity || hasManualUpdateAfterMax) &&
      (cov.initiatorIds.includes(entityId) || sourceEventParticipantIds.has(entityId)) &&
      earliestNonOriginatorAcq > creationFloor
    ) {
      knowledgeState = { status: 'originator', acquiredAtFloor: creationFloor };
    }

    // 2. Graph KNOWS edge sync as of maxFloor
    if (knowledgeState === null) {
      let earliestKnowsValidFrom = Infinity;
      for (const evId of cov.sourceEventIds) {
        for (const edge of ctx?.knowsByEventId.get(evId) ?? []) {
          if (edge.fromId !== entityId) continue;
          if (Math.max(edge.validFromFloor, edge.sourceFloor) > maxFloor) continue;
          if (edge.invalidAtFloor !== undefined && edge.invalidAtFloor <= maxFloor) continue;
          if (edge.validFromFloor < earliestKnowsValidFrom) {
            earliestKnowsValidFrom = edge.validFromFloor;
          }
        }
      }
      if (earliestKnowsValidFrom <= maxFloor) {
        knowledgeState = { status: 'learned', acquiredAtFloor: earliestKnowsValidFrom };
      }
    }

    // 3. Chronological replay of history + active-branch manual participant updates/locks <= maxFloor
    type ReplayStep =
      | {
          kind: 'history';
          floorId: number;
          createdAt: number;
          seq: number;
          entry: CovenantHistoryEntry;
        }
      | {
          kind: 'manual';
          floorId: number;
          createdAt: number;
          seq: number;
          participant: CovenantParticipantKnowledge;
        };

    const steps: ReplayStep[] = [];
    let seq = 0;

    for (const entry of cov.history) {
      if (entry.floorId > maxFloor) continue;
      const targetId = getHistoryTargetEntityId(entry);
      const actorId = entry.actorId?.trim();
      if (targetId === entityId || actorId === entityId) {
        steps.push({
          kind: 'history',
          floorId: entry.floorId,
          createdAt: entry.createdAt,
          seq: seq++,
          entry,
        });
      }
    }

    for (const op of manualPartUpdates) {
      if (op.participant.entityId !== entityId) continue;
      if (op.participant.acquiredAtFloor > maxFloor) continue;
      steps.push({
        kind: 'manual',
        floorId: op.participant.acquiredAtFloor,
        createdAt: op.createdAt,
        seq: seq++,
        participant: op.participant,
      });
    }

    for (const op of activeLockSnapshots) {
      const opFloor = getCovenantOpFloor(op.sourcePath, -1);
      if (opFloor > maxFloor) continue;
      const snapP = op.snapshot?.participants.find((p) => p.entityId === entityId);
      if (!snapP || snapP.acquiredAtFloor > maxFloor) continue;
      steps.push({
        kind: 'manual',
        floorId: opFloor,
        createdAt: op.createdAt,
        seq: seq++,
        participant: snapP,
      });
    }

    steps.sort(
      (a, b) =>
        a.floorId - b.floorId ||
        a.createdAt - b.createdAt ||
        (a.kind === 'history' ? 0 : 1) - (b.kind === 'history' ? 0 : 1) ||
        a.seq - b.seq,
    );

    for (const step of steps) {
      if (step.kind === 'manual') {
        knowledgeState = {
          status: step.participant.status,
          acquiredAtFloor: step.participant.acquiredAtFloor,
        };
        continue;
      }
      const { entry } = step;
      const targetId = getHistoryTargetEntityId(entry);
      if (entry.outcome === 'learned' && targetId === entityId) {
        if (knowledgeState?.status !== 'originator') {
          knowledgeState = { status: 'learned', acquiredAtFloor: entry.floorId };
        }
      } else if (entry.outcome === 'revoked' && targetId === entityId) {
        knowledgeState = { status: 'revoked', acquiredAtFloor: entry.floorId };
      } else if (entry.outcome === 'initiated' && entry.actorId?.trim() === entityId) {
        if (!knowledgeState || knowledgeState.status === 'revoked') {
          knowledgeState = {
            status: cov.initiatorIds.includes(entityId) ? 'originator' : 'learned',
            acquiredAtFloor: cov.initiatorIds.includes(entityId)
              ? Math.min(creationFloor, entry.floorId)
              : entry.floorId,
          };
        }
      } else if (entry.outcome === 'answered' && targetId === entityId) {
        if (!knowledgeState || knowledgeState.status === 'revoked') {
          knowledgeState = {
            status: 'originator',
            acquiredAtFloor: Math.min(creationFloor, entry.floorId),
          };
        }
      } else if (entry.outcome === 'intercepted' && targetId === entityId) {
        if (!knowledgeState || knowledgeState.status === 'revoked') {
          knowledgeState = { status: 'learned', acquiredAtFloor: entry.floorId };
        }
      }
    }

    if (
      knowledgeState &&
      knowledgeState.status !== 'revoked' &&
      knowledgeState.acquiredAtFloor <= maxFloor
    ) {
      participants.push({
        entityId,
        status: knowledgeState.status,
        acquiredAtFloor: knowledgeState.acquiredAtFloor,
      });
    }
  }

  // Only show awaiting highlight when pendingOffer exists at <= maxFloor and wasn't closed at <= maxFloor
  const isAwaiting = (() => {
    const offer = cov.pendingOffer;
    if (!offer || offer.offeredAtFloor > maxFloor) return false;

    let initIdx = -1;
    let initCreatedAt = -Infinity;
    for (let i = cov.history.length - 1; i >= 0; i -= 1) {
      const entry = cov.history[i];
      if (entry.outcome === 'initiated' && entry.floorId === offer.offeredAtFloor) {
        initIdx = i;
        initCreatedAt = entry.createdAt;
        break;
      }
    }

    for (let i = 0; i < cov.history.length; i += 1) {
      const entry = cov.history[i];
      if (entry.floorId > maxFloor) continue;
      if (
        entry.outcome !== 'answered' &&
        entry.outcome !== 'intercepted' &&
        entry.outcome !== 'missed' &&
        entry.outcome !== 'refused'
      ) {
        continue;
      }
      if (
        entry.floorId > offer.offeredAtFloor ||
        (entry.floorId === offer.offeredAtFloor && (initIdx < 0 || i > initIdx))
      ) {
        return false;
      }
    }

    for (const op of overrides?.patches ?? []) {
      if (
        op.id !== cov.id ||
        !op.patch.lifecycle ||
        op.patch.lifecycle === 'awaiting_response'
      ) {
        continue;
      }
      if (!matches(op.sourcePath)) continue;
      const opFloor = getCovenantOpFloor(op.sourcePath, -1);
      if (
        opFloor <= maxFloor &&
        (opFloor > offer.offeredAtFloor ||
          (opFloor === offer.offeredAtFloor && op.createdAt >= initCreatedAt))
      ) {
        return false;
      }
    }

    return true;
  })();

  return { participants, isAwaiting };
}

interface ActorLensMenuProps {
  value: string | null;
  candidates: ReadonlyArray<SimNode>;
  theme: ManuscriptTheme;
  align: 'left' | 'right';
  mobile?: boolean;
  title?: string;
  onChange: (nextActorId: string | null) => void;
}

function ActorLensMenu({
  value,
  candidates,
  theme,
  align,
  mobile = false,
  title = '切换角色心镜，在画布中区分该角色已知事实与盲区认知差',
  onChange,
}: ActorLensMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      const root = rootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const activeNode = value ? candidates.find((c) => c.id === value) ?? null : null;
  const kindColors = getSharedAtlasTokens(theme).worldline;

  return (
    <div
      ref={rootRef}
      class={`mg-lens-wrap ${mobile ? 'mg-lens-wrap--mobile' : ''}`}
    >
      <button
        type="button"
        class={`mg-lens-trigger ${mobile ? 'mg-lens-trigger--mobile' : ''} ${
          activeNode ? 'mg-lens-trigger--active' : ''
        } ${open ? 'mg-lens-trigger--open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择角色心镜视角"
        title={title}
        onClick={() => setOpen((v) => !v)}
      >
        <Eye size={mobile ? 13 : 12} class="mg-lens-icon" />
        {activeNode ? (
          <span class="mg-lens-text">
            <span class="mg-lens-prefix">心镜</span>
            <span class="mg-lens-sep" aria-hidden="true">·</span>
            <span class="mg-lens-name">{truncateText(activeNode.label, mobile ? 8 : 11)}</span>
          </span>
        ) : (
          <span class="mg-lens-text">导演全知</span>
        )}
        <ChevronDown
          size={12}
          class={`mg-lens-caret ${open ? 'mg-lens-caret--open' : ''}`}
        />
      </button>

      {open && (
        <div
          class={`mg-lens-popover mg-lens-popover--${align}`}
          role="listbox"
          aria-label="角色心镜视角列表"
        >
          <div class="mg-lens-popover-head">
            <span class="mg-lens-popover-title">视角心镜</span>
            {activeNode && (
              <button
                type="button"
                class="mg-lens-popover-reset"
                onClick={() => {
                  onChange(null);
                  setOpen(false);
                }}
              >
                恢复全知
              </button>
            )}
          </div>

          <button
            type="button"
            role="option"
            aria-selected={!activeNode}
            class={`mg-lens-option ${!activeNode ? 'mg-lens-option--selected' : ''}`}
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
          >
            <Eye size={12} class="mg-lens-option-eye" />
            <span class="mg-lens-option-label">导演全知</span>
            <span class="mg-lens-option-meta">全视角</span>
            {!activeNode && <Check size={12} class="mg-lens-option-check" />}
          </button>

          {candidates.length > 0 && <div class="mg-lens-divider" aria-hidden="true" />}

          <div class="mg-lens-options-list">
            {candidates.map((ent) => {
              const selected = value === ent.id;
              const dotColor = ent.entity?.kind ? kindColors[ent.entity.kind] : 'var(--mg-entity)';
              return (
                <button
                  key={ent.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  class={`mg-lens-option ${selected ? 'mg-lens-option--selected' : ''}`}
                  onClick={() => {
                    onChange(ent.id);
                    setOpen(false);
                  }}
                >
                  <span
                    class="mg-lens-option-dot"
                    style={{ background: dotColor }}
                    aria-hidden="true"
                  />
                  <span class="mg-lens-option-label">{ent.label}</span>
                  {selected && <Check size={12} class="mg-lens-option-check" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function GraphCanvas({
  graph,
  chapters,
  projectedCovenants,
  theme,
  maxFloor,
  selection,
  onSelect,
  lastRecall,
  xrayOverlay,
  onToggleXray,
  hasExtractPreset,
  hasChronicleFloors,
  canExtractPrevious,
  onGoConfigure,
  onGoRules,
  onExtractPrevious,
  isExtracting,
}: GraphCanvasProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [dimensionMode, setDimensionMode] = useState<DimensionMode>('2d');
  const [layout3dMode, setLayout3dMode] = useState<Graph3DLayoutMode>('loom');
  const [orreryFocalNodeId, setOrreryFocalNodeId] = useState<string | null>(null);
  const [prismActorId, setPrismActorId] = useState<string | null>(null);
  const [show3dHint, setShow3dHint] = useState(true);
  const [covenantOverlay, setCovenantOverlay] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState<GraphViewMode>('auto');
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [showFilters, setShowFilters] = useState(false);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [showEntities, setShowEntities] = useState(true);
  const [showEvents, setShowEvents] = useState(true);
  const [showInvalidEdges, setShowInvalidEdges] = useState(true);
  const [edgeFilter, setEdgeFilter] = useState<EdgeFilterKind>('all');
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
  const camera3dRef = useRef<Camera3D>(createDefaultCamera3D('loom'));
  const positions3dRef = useRef<Map<string, Vec3>>(new Map());
  const renderedPositions3dRef = useRef<Map<string, Vec3>>(new Map());
  const layoutScene3dRef = useRef<LayoutSceneData3D | null>(null);
  const projected3dRef = useRef<{
    nodes: ProjectedNode3DRender<SimNode>[];
    links: ProjectedLink3DRender<SimLink>[];
  }>({ nodes: [], links: [] });
  const hasFitted3DRef = useRef(false);
  const prevLayout3dModeRef = useRef<Graph3DLayoutMode>('loom');
  const prevOrreryFocalRef = useRef<string | null>(null);
  const prevPrismActorRef = useRef<string | null>(null);
  const cameraAnim3dRef = useRef<CameraAnim3D | null>(null);
  const morph3dRef = useRef<MorphAnim3D | null>(null);
  const orbitInertia3dRef = useRef<OrbitInertia3D | null>(null);
  const orbitSampleRef = useRef<{ vyaw: number; vpitch: number; lastTime: number } | null>(null);
  const show3dHintRef = useRef(show3dHint);
  show3dHintRef.current = show3dHint;
  const dimensionModeRef = useRef<DimensionMode>(dimensionMode);
  dimensionModeRef.current = dimensionMode;
  const layout3dModeRef = useRef<Graph3DLayoutMode>(layout3dMode);
  layout3dModeRef.current = layout3dMode;
  const orreryFocalNodeIdRef = useRef<string | null>(orreryFocalNodeId);
  orreryFocalNodeIdRef.current = orreryFocalNodeId;
  const prismActorIdRef = useRef<string | null>(prismActorId);
  prismActorIdRef.current = prismActorId;
  const maxFloorRef = useRef<number | null>(maxFloor);
  maxFloorRef.current = maxFloor;
  const slicedGraph = useMemo(
    () =>
      graph && maxFloor !== null
        ? sliceProjectedGraphAsOfFloor(graph, Math.max(0, Math.floor(maxFloor)), {
            preserveDeletions: true,
          })
        : graph,
    [graph, maxFloor],
  );
  const timelineRef = useRef(slicedGraph?.timeline);
  timelineRef.current = slicedGraph?.timeline;
  const sizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const needsDrawRef = useRef(true);
  const scheduleDrawRef = useRef<() => void>(() => {});
  const cancelPrewarmRef = useRef<(() => void) | null>(null);
  const hasPrewarmedRef = useRef(false);
  const hasCenteredRef = useRef(false);
  const prevNodeCountRef = useRef(0);
  const prevChatIdRef = useRef<string | null>(null);
  const userInteractedCameraRef = useRef(false);
  const lastCanvasSelectionKeyRef = useRef<string | null>(null);
  const pendingExternalFocusRef = useRef<GraphSelection>(null);
  const inFlightExternalFocusRef = useRef<GraphSelection>(null);
  const interrupted3DFocusRef = useRef<GraphSelection>(null);

  const getSelectionKey = (sel: GraphSelection): string | null =>
    sel ? `${sel.kind}:${sel.id}` : null;

  const selectFromCanvas = (next: GraphSelection) => {
    lastCanvasSelectionKeyRef.current = getSelectionKey(next);
    pendingExternalFocusRef.current = null;
    inFlightExternalFocusRef.current = null;
    interrupted3DFocusRef.current = null;
    onSelect(next);
  };

  const requestDraw = () => {
    needsDrawRef.current = true;
    scheduleDrawRef.current();
  };

  // X-Ray highlight sets (computed before visible graph so focused mode keeps X-Ray nodes visible)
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

  const covenantBranchContext = useMemo(() => {
    if (!projectedCovenants || !graph || maxFloor === null || projectedCovenants.covenants.size === 0) {
      return null;
    }
    return buildCovenantBranchSliceContext(projectedCovenants, graph);
  }, [projectedCovenants, graph, maxFloor]);

  const activeCovenantCount = useMemo(() => {
    if (!projectedCovenants) return 0;
    if (!graph) {
      let count = 0;
      for (const c of projectedCovenants.covenants.values()) {
        if (!c.vetoed && c.lifecycle !== 'retired' && c.lifecycle !== 'broken') count += 1;
      }
      return count;
    }
    let count = 0;
    for (const c of projectedCovenants.covenants.values()) {
      if (isCovenantActiveAtFloor(c, graph, projectedCovenants, maxFloor, covenantBranchContext).active) {
        count += 1;
      }
    }
    return count;
  }, [projectedCovenants, graph, maxFloor, covenantBranchContext]);

  const covenantLayerData = useMemo(() => {
    const arcs: CovenantCanvasArc[] = [];
    const nodeIds = new Set<string>();
    if (!covenantOverlay || !projectedCovenants || !graph) {
      return { arcs, nodeIds };
    }
    const pairCounts = new Map<string, number>();
    const entityLookupGraph = slicedGraph ?? graph;
    for (const cov of projectedCovenants.covenants.values()) {
      const slice = resolveCovenantTimeSlice(
        cov,
        graph,
        projectedCovenants,
        maxFloor,
        covenantBranchContext,
        entityLookupGraph,
      );
      if (!slice || slice.participants.length === 0) continue;

      const validParticipants = slice.participants;

      const validSourceEventId = cov.sourceEventIds.find((evId) => {
        const ev = entityLookupGraph.events.get(evId);
        return Boolean(ev && (maxFloor === null || ev.floorId <= maxFloor));
      });

      const fallbackAnchorEntityId =
        validParticipants.find((p) => p.status === 'originator')?.entityId ??
        cov.initiatorIds.find((id) => validParticipants.some((p) => p.entityId === id)) ??
        validParticipants[0].entityId;

      const anchorId = validSourceEventId ?? fallbackAnchorEntityId;
      const isAwaiting = slice.isAwaiting;

      for (const participant of validParticipants) {
        if (participant.entityId === anchorId) continue;
        const pairKey =
          anchorId < participant.entityId
            ? `${anchorId}::${participant.entityId}`
            : `${participant.entityId}::${anchorId}`;
        const idx = pairCounts.get(pairKey) ?? 0;
        pairCounts.set(pairKey, idx + 1);
        const sign = idx % 2 === 0 ? 1 : -1;
        const canonOffset = sign * (32 + Math.floor(idx / 2) * 24);
        const curveOffset = anchorId > participant.entityId ? -canonOffset : canonOffset;

        nodeIds.add(anchorId);
        nodeIds.add(participant.entityId);
        arcs.push({
          id: `cov-arc::${cov.id}::${anchorId}::${participant.entityId}`,
          covenantId: cov.id,
          title: cov.title,
          sourceId: anchorId,
          targetId: participant.entityId,
          status: participant.status,
          acquiredAtFloor: participant.acquiredAtFloor,
          isAwaiting,
          curveOffset,
        });
      }
    }
    return { arcs, nodeIds };
  }, [covenantOverlay, projectedCovenants, graph, slicedGraph, maxFloor, covenantBranchContext]);

  // In 'all' (and 'entities') mode without search, avoid rebuilding visible nodes or restarting d3-force on selection change
  const totalGraphNodes = slicedGraph ? slicedGraph.entities.size + slicedGraph.events.size : 0;
  const { requestedMode: requestedViewMode } = resolveRequestedViewMode(totalGraphNodes, viewMode);
  const selectionForVisibility =
    requestedViewMode === 'focused' ||
    requestedViewMode === 'ego' ||
    searchQuery.trim().length > 0
      ? selection
      : null;

  // Build filtered visible nodes & links via single source of truth
  const { visibleNodes, visibleLinks, stats, viewMeta } = useMemo(() => {
    const result = computeVisibleGraphElements({
      graph: slicedGraph,
      maxFloor,
      searchQuery,
      viewMode,
      selection: selectionForVisibility,
      xrayOverlay,
      xraySets,
      covenantOverlay,
      covenantNodeIds: covenantLayerData.nodeIds,
      showEntities,
      showEvents,
      showInvalidEdges,
      edgeFilter,
      entityKindFilter,
    });

    const nodes: SimNode[] = result.nodes.map((node) => {
      const simNode: SimNode = { ...node };
      const cached = posCacheRef.current.get(node.id);
      if (cached) {
        simNode.x = cached.x;
        simNode.y = cached.y;
        if (cached.fx !== undefined) simNode.fx = cached.fx;
        if (cached.fy !== undefined) simNode.fy = cached.fy;
      }
      return simNode;
    });

    const links: SimLink[] = result.links.map((link) => ({
      ...link,
      source: link.sourceId,
      target: link.targetId,
    }));

    return {
      visibleNodes: nodes,
      visibleLinks: links,
      stats: result.stats,
      viewMeta: result.viewMeta,
    };
  }, [
    slicedGraph,
    maxFloor,
    searchQuery,
    viewMode,
    selectionForVisibility,
    xrayOverlay,
    xraySets,
    covenantOverlay,
    covenantLayerData,
    showEntities,
    showEvents,
    showInvalidEdges,
    edgeFilter,
    entityKindFilter,
  ]);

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

  // Shared 3D/2D graph inputs for causality ray & actor lens
  const node3DInputs = useMemo<Node3DInput[]>(() => {
    return visibleNodes.map((n) => {
      let floorMin = 0;
      let floorMax = 0;
      if (n.nodeType === 'event' && n.event) {
        floorMin = n.event.floorId;
        floorMax = n.event.floorId;
      } else if (n.nodeType === 'entity' && n.entity) {
        floorMin = n.entity.firstFloor;
        floorMax =
          maxFloor !== null
            ? Math.max(floorMin, Math.min(n.entity.lastFloor, maxFloor))
            : Math.max(floorMin, n.entity.lastFloor);
      }
      return {
        id: n.id,
        nodeType: n.nodeType,
        entityKind: n.entity?.kind,
        modality: n.event?.modality,
        radius: n.radius,
        floorMin,
        floorMax,
        degree: n.degree,
        salience: n.event?.salience,
        hasOpenLoop: n.hasOpenLoop,
        locked: n.locked,
        actorIds: n.event?.actorIds,
        targetIds: n.event?.targetIds,
      };
    });
  }, [visibleNodes, maxFloor]);

  const link3DInputs = useMemo<Link3DInput[]>(() => {
    return visibleLinks.map((l) => ({
      id: l.id,
      sourceId: l.sourceId,
      targetId: l.targetId,
      edgeKind: l.edge?.kind,
      isParticipation: l.isParticipation,
      isInvalid: l.isInvalid,
      isTomGap: l.isTomGap,
    }));
  }, [visibleLinks]);

  const causality2d = useMemo<CausalityHighlight3D | null>(() => {
    const focusNodeId =
      hoveredKind === 'node' && hoveredId
        ? hoveredId
        : selection && selection.kind !== 'edge'
          ? selection.id
          : null;
    if (!focusNodeId) return null;
    return computeCausalityHighlight(focusNodeId, link3DInputs, 3);
  }, [hoveredId, hoveredKind, selection, link3DInputs]);

  const epistemic2d = useMemo<ActorEpistemicResolution | null>(() => {
    if (!prismActorId) return null;
    return resolveActorEpistemicMap(graph, maxFloor, prismActorId, node3DInputs, link3DInputs);
  }, [graph, maxFloor, prismActorId, node3DInputs, link3DInputs]);

  const causality2dRef = useRef<CausalityHighlight3D | null>(causality2d);
  causality2dRef.current = causality2d;
  const epistemic2dRef = useRef<ActorEpistemicResolution | null>(epistemic2d);
  epistemic2dRef.current = epistemic2d;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const hoveredRef = useRef({ id: hoveredId, kind: hoveredKind });
  hoveredRef.current = { id: hoveredId, kind: hoveredKind };
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const xrayRef = useRef({ enabled: xrayOverlay, sets: xraySets });
  xrayRef.current = { enabled: xrayOverlay, sets: xraySets };
  const covenantLayerRef = useRef({
    enabled: covenantOverlay,
    arcs: covenantLayerData.arcs,
    nodeIds: covenantLayerData.nodeIds,
  });
  covenantLayerRef.current = {
    enabled: covenantOverlay,
    arcs: covenantLayerData.arcs,
    nodeIds: covenantLayerData.nodeIds,
  };

  // Reset viewMode, covenantOverlay & 3D focal/lens state when switching chats
  useEffect(() => {
    setViewMode('auto');
    setCovenantOverlay(false);
    setOrreryFocalNodeId(null);
    setPrismActorId(null);
  }, [graph?.chatId]);

  const prismActorCandidates = useMemo(() => {
    const entities = visibleNodes.filter((n) => n.nodeType === 'entity');
    const characters = entities.filter((n) => n.entity?.kind === 'character');
    const pool = characters.length > 0 ? characters : entities;
    return pool
      .slice()
      .sort((a, b) => b.degree - a.degree || a.label.localeCompare(b.label, 'zh-CN'));
  }, [visibleNodes]);

  const orreryFocalNode = useMemo(
    () => (orreryFocalNodeId ? visibleNodes.find((n) => n.id === orreryFocalNodeId) ?? null : null),
    [visibleNodes, orreryFocalNodeId],
  );

  const prismActorNode = useMemo(
    () => (prismActorId ? visibleNodes.find((n) => n.id === prismActorId) ?? null : null),
    [visibleNodes, prismActorId],
  );
  const prismActorLabelRef = useRef<string | null>(prismActorNode?.label ?? null);
  prismActorLabelRef.current = prismActorNode?.label ?? null;

  const handleChangeViewMode = (nextMode: GraphViewMode) => {
    setViewMode(nextMode);
    userInteractedCameraRef.current = false;
    hasCenteredRef.current = false;
    hasFitted3DRef.current = false;
  };

  const dismiss3dHint = () => {
    if (show3dHintRef.current) {
      show3dHintRef.current = false;
      setShow3dHint(false);
    }
  };

  const clear3DRuntimeState = () => {
    positions3dRef.current.clear();
    renderedPositions3dRef.current.clear();
    layoutScene3dRef.current = null;
    projected3dRef.current = { nodes: [], links: [] };
    morph3dRef.current = null;
    cameraAnim3dRef.current = null;
    orbitInertia3dRef.current = null;
    hasFitted3DRef.current = false;
  };

  const animateCamera3DTo = (
    targetCam: Camera3D,
    duration = CAMERA_FLIGHT_DURATION_MS,
    instant = false,
  ) => {
    orbitInertia3dRef.current = null;
    if (instant || prefersReducedMotion()) {
      cameraAnim3dRef.current = null;
      camera3dRef.current = { ...targetCam };
      requestDraw();
      return;
    }
    cameraAnim3dRef.current = {
      startTime: -1,
      duration,
      from: { ...camera3dRef.current },
      to: { ...targetCam },
    };
    requestDraw();
  };

  const sync3DLayout = (
    nodes: SimNode[],
    links: SimLink[],
    mode: Graph3DLayoutMode,
    currentChapters: ChapterSummaryNode[] | undefined,
    currentMaxFloor: number | null,
    effectiveFocalId: string | null,
    effectiveActorId: string | null,
    options: { modeChanged: boolean; focalChanged: boolean; actorChanged: boolean },
  ) => {
    const nodeInputs: Node3DInput[] = nodes.map((n) => {
      let floorMin = 0;
      let floorMax = 0;
      if (n.nodeType === 'event' && n.event) {
        floorMin = n.event.floorId;
        floorMax = n.event.floorId;
      } else if (n.nodeType === 'entity' && n.entity) {
        floorMin = n.entity.firstFloor;
        floorMax =
          currentMaxFloor !== null
            ? Math.max(floorMin, Math.min(n.entity.lastFloor, currentMaxFloor))
            : Math.max(floorMin, n.entity.lastFloor);
      }
      return {
        id: n.id,
        nodeType: n.nodeType,
        entityKind: n.entity?.kind,
        modality: n.event?.modality,
        radius: n.radius,
        floorMin,
        floorMax,
        degree: n.degree,
        salience: n.event?.salience,
        hasOpenLoop: n.hasOpenLoop,
        locked: n.locked,
        actorIds: n.event?.actorIds,
        targetIds: n.event?.targetIds,
      };
    });

    const linkInputs: Link3DInput[] = links.map((l) => ({
      id: l.id,
      sourceId: l.sourceId,
      targetId: l.targetId,
      edgeKind: l.edge?.kind,
      isParticipation: l.isParticipation,
      isInvalid: l.isInvalid,
      isTomGap: l.isTomGap,
    }));

    let nextPositions: Map<string, Vec3>;
    if (mode === 'loom') {
      const validChapters: ChapterStratumInput[] = [];
      for (const ch of currentChapters ?? []) {
        if (ch.status !== 'ok') continue;
        if (currentMaxFloor !== null && ch.floorStart > currentMaxFloor) continue;
        const clampedEnd =
          currentMaxFloor !== null ? Math.min(ch.floorEnd, currentMaxFloor) : ch.floorEnd;
        if (clampedEnd < ch.floorStart) continue;
        validChapters.push({
          id: ch.id,
          title: ch.title,
          floorStart: ch.floorStart,
          floorEnd: clampedEnd,
          storyTimeSpan: ch.storyTimeSpan,
        });
      }
      const loom = computeLoomLayout(nodeInputs, linkInputs, validChapters);
      nextPositions = loom.positions;
      layoutScene3dRef.current = { mode: 'loom', loom };
    } else if (mode === 'orrery') {
      const warmStart =
        !options.modeChanged && !options.focalChanged && positions3dRef.current.size > 0
          ? positions3dRef.current
          : undefined;
      const orrery = computeOrreryLayout(nodeInputs, linkInputs, {
        focalNodeId: effectiveFocalId,
        prevPositions: warmStart,
      });
      nextPositions = orrery.positions;
      layoutScene3dRef.current = { mode: 'orrery', orrery };
    } else {
      const epistemic = resolveActorEpistemicMap(
        graph,
        currentMaxFloor,
        effectiveActorId,
        nodeInputs,
        linkInputs,
      );
      const prism = computePrismLayout(nodeInputs, linkInputs, epistemic);
      nextPositions = prism.positions;
      layoutScene3dRef.current = { mode: 'prism', prism };
    }

    const prevRendered =
      renderedPositions3dRef.current.size > 0
        ? new Map(renderedPositions3dRef.current)
        : new Map(positions3dRef.current);
    positions3dRef.current = nextPositions;

    const isMajorTransition = options.modeChanged || options.focalChanged || options.actorChanged;
    if (prevRendered.size > 0 && hasFitted3DRef.current && !prefersReducedMotion()) {
      morph3dRef.current = {
        startTime: -1,
        duration: isMajorTransition ? MORPH_DURATION_MAJOR_MS : MORPH_DURATION_MINOR_MS,
        fromPositions: prevRendered,
        toPositions: nextPositions,
        modeChanged: options.modeChanged,
      };
    } else {
      morph3dRef.current = null;
      renderedPositions3dRef.current = new Map(nextPositions);
    }
  };

  const fitCamera3DToNodes = (
    resetAngles = true,
    modeOverride?: Graph3DLayoutMode,
    options?: { animate?: boolean; preset?: CameraPreset3D },
  ) => {
    const mode = modeOverride ?? layout3dModeRef.current;
    const { w, h } = sizeRef.current;
    orbitInertia3dRef.current = null;
    const defaultCam = createDefaultCamera3D(mode);
    let baseCam = resetAngles ? defaultCam : { ...camera3dRef.current };
    if (options?.preset) {
      const angles = getPresetCameraAngles(mode, options.preset);
      baseCam = { ...defaultCam, yaw: angles.yaw, pitch: angles.pitch };
    }
    const pts = Array.from(positions3dRef.current.values());
    if (pts.length === 0 || w <= 0 || h <= 0) {
      animateCamera3DTo(baseCam, CAMERA_FLIGHT_DURATION_MS, !options?.animate);
      return;
    }
    const fitted = fitCamera3D(pts, { width: w, height: h }, baseCam);
    hasFitted3DRef.current = true;
    animateCamera3DTo(fitted, CAMERA_FLIGHT_DURATION_MS, !options?.animate);
  };

  const handleCameraPreset3D = (preset: CameraPreset3D | 'reset') => {
    pendingExternalFocusRef.current = null;
    inFlightExternalFocusRef.current = null;
    interrupted3DFocusRef.current = null;
    userInteractedCameraRef.current = true;
    dismiss3dHint();
    if (preset === 'reset') {
      fitCamera3DToNodes(true, layout3dModeRef.current, { animate: true });
    } else {
      fitCamera3DToNodes(true, layout3dModeRef.current, { animate: true, preset });
    }
  };

  const getUnobstructedCenter = (
    w: number,
    h: number,
    assumeInspectorOpen: boolean,
  ): { cx: number; cy: number } => {
    const wrapRect = wrapRef.current?.getBoundingClientRect();
    const inspectorEl = wrapRef.current?.parentElement?.querySelector<HTMLElement>('.mg-inspector');
    if (wrapRect && inspectorEl) {
      const insRect = inspectorEl.getBoundingClientRect();
      if (insRect.width >= wrapRect.width * 0.7 && insRect.top > wrapRect.top) {
        const visibleH = Math.max(0, Math.min(wrapRect.bottom, insRect.top) - wrapRect.top);
        return { cx: w * 0.5, cy: visibleH * 0.5 };
      }
      if (insRect.left > wrapRect.left && insRect.left < wrapRect.right) {
        const visibleW = Math.max(0, insRect.left - wrapRect.left);
        return { cx: visibleW * 0.5, cy: Math.max(48, (h - 50) * 0.5) };
      }
    }
    if (assumeInspectorOpen && typeof window !== 'undefined') {
      if (window.innerWidth <= 768) {
        const visibleH = Math.max(0, h - window.innerHeight * 0.48);
        return { cx: w * 0.5, cy: visibleH * 0.5 };
      }
      const drawerW = Math.min(390, w * 0.92);
      const visibleW = Math.max(0, w - drawerW);
      return { cx: visibleW * 0.5, cy: Math.max(48, (h - 50) * 0.5) };
    }
    return { cx: w * 0.5, cy: Math.max(48, (h - 50) * 0.5) };
  };

  const focusOn3DPoint = (
    tx: number,
    ty: number,
    tz: number,
    options?: { instant?: boolean; useUnobstructedCenter?: boolean },
  ) => {
    userInteractedCameraRef.current = true;
    hasFitted3DRef.current = true;
    dismiss3dHint();
    const cam = camera3dRef.current;
    let targetX = tx;
    let targetY = ty;
    let targetZ = tz;
    if (options?.useUnobstructedCenter) {
      const { w, h } = sizeRef.current;
      if (w > 0 && h > 0) {
        const { cx, cy } = getUnobstructedCenter(w, h, true);
        const shifted = panCamera3D(
          { ...cam, targetX: tx, targetY: ty, targetZ: tz },
          cx - w * 0.5,
          cy - h * 0.5,
        );
        targetX = shifted.targetX;
        targetY = shifted.targetY;
        targetZ = shifted.targetZ;
      }
    }
    animateCamera3DTo(
      { ...cam, targetX, targetY, targetZ },
      CAMERA_FOCUS_DURATION_MS,
      Boolean(options?.instant),
    );
  };

  const handleChangeDimensionMode = (nextMode: DimensionMode) => {
    if (nextMode === dimensionModeRef.current) return;
    if (nextMode === '2d') {
      const interrupted =
        cameraAnim3dRef.current && inFlightExternalFocusRef.current
          ? inFlightExternalFocusRef.current
          : null;
      if (interrupted) {
        interrupted3DFocusRef.current = interrupted;
        if (!pendingExternalFocusRef.current) {
          pendingExternalFocusRef.current = interrupted;
        }
      }
    } else if (nextMode === '3d') {
      if (!pendingExternalFocusRef.current && interrupted3DFocusRef.current) {
        pendingExternalFocusRef.current = interrupted3DFocusRef.current;
      }
      interrupted3DFocusRef.current = null;
    }
    inFlightExternalFocusRef.current = null;
    cameraAnim3dRef.current = null;
    orbitInertia3dRef.current = null;
    orbitSampleRef.current = null;
    setIsDraggingCanvas(false);
    setHoveredId(null);
    setHoveredKind(null);
    dimensionModeRef.current = nextMode;
    setDimensionMode(nextMode);
    if (nextMode === '2d') {
      const isSimSettling = Boolean(
        simRef.current && simRef.current.alpha() > simRef.current.alphaMin(),
      );
      if (flushPendingExternalFocus(isSimSettling) || pendingExternalFocusRef.current) {
        // Restore pending/in-flight external focus target in 2D
      } else if (
        !hasCenteredRef.current &&
        nodesRef.current.length > 0 &&
        sizeRef.current.w > 0 &&
        sizeRef.current.h > 0
      ) {
        fitToView();
        hasCenteredRef.current = true;
      } else {
        requestDraw();
      }
    }
  };

  const handleChangeLayout3dMode = (nextMode: Graph3DLayoutMode) => {
    if (nextMode === layout3dModeRef.current) return;
    inFlightExternalFocusRef.current = null;
    interrupted3DFocusRef.current = null;
    cameraAnim3dRef.current = null;
    orbitInertia3dRef.current = null;
    orbitSampleRef.current = null;
    layout3dModeRef.current = nextMode;
    setLayout3dMode(nextMode);
  };

  // Fit viewport to current nodes
  const fitToView = () => {
    pendingExternalFocusRef.current = null;
    inFlightExternalFocusRef.current = null;
    interrupted3DFocusRef.current = null;
    if (dimensionModeRef.current === '3d') {
      fitCamera3DToNodes(true, layout3dModeRef.current, { animate: true });
      return;
    }
    const nodes = nodesRef.current;
    const { w, h } = sizeRef.current;
    if (nodes.length === 0 || w === 0 || h === 0) {
      cameraRef.current = { x: w * 0.5, y: h * 0.5, k: 1 };
      requestDraw();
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
    hasCenteredRef.current = true;
    requestDraw();
  };

  const zoomBy = (factor: number) => {
    const { w, h } = sizeRef.current;
    if (w <= 0 || h <= 0) return;
    pendingExternalFocusRef.current = null;
    inFlightExternalFocusRef.current = null;
    interrupted3DFocusRef.current = null;
    userInteractedCameraRef.current = true;
    if (dimensionModeRef.current === '3d') {
      cameraAnim3dRef.current = null;
      orbitInertia3dRef.current = null;
      dismiss3dHint();
      camera3dRef.current = zoomCamera3D(camera3dRef.current, factor > 0 ? 1 / factor : 1);
      requestDraw();
      return;
    }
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
    requestDraw();
  };

  const focusOnWorldPoint = (
    wx: number,
    wy: number,
    targetScale?: number,
    useUnobstructedCenter = false,
  ) => {
    const { w, h } = sizeRef.current;
    userInteractedCameraRef.current = true;
    hasCenteredRef.current = true;
    const k = targetScale ?? Math.max(cameraRef.current.k, 1.15);
    const { cx, cy } = useUnobstructedCenter
      ? getUnobstructedCenter(w, h, true)
      : { cx: w * 0.5, cy: (h - 50) * 0.5 };
    cameraRef.current = {
      x: cx - wx * k,
      y: cy - wy * k,
      k,
    };
    requestDraw();
  };

  const tryFocusOnExternalSelection = (
    sel: GraphSelection,
    requireCachedPos = false,
    instant = false,
  ): boolean => {
    if (!sel) return false;
    const { w, h } = sizeRef.current;
    if (w <= 0 || h <= 0) return false;

    if (dimensionModeRef.current === '3d') {
      if (sel.kind === 'entity' || sel.kind === 'event') {
        const pos = positions3dRef.current.get(sel.id);
        if (!pos) return false;
        focusOn3DPoint(pos.x, pos.y, pos.z, {
          instant,
          useUnobstructedCenter: true,
        });
        inFlightExternalFocusRef.current = !instant && !prefersReducedMotion() ? sel : null;
        return true;
      }
      if (sel.kind === 'edge') {
        const link = linksRef.current.find((l) => !l.isParticipation && l.id === sel.id);
        if (!link) return false;
        const p0 = positions3dRef.current.get(link.sourceId);
        const p1 = positions3dRef.current.get(link.targetId);
        if (!p0 || !p1) return false;
        focusOn3DPoint((p0.x + p1.x) * 0.5, (p0.y + p1.y) * 0.5, (p0.z + p1.z) * 0.5, {
          instant,
          useUnobstructedCenter: true,
        });
        inFlightExternalFocusRef.current = !instant && !prefersReducedMotion() ? sel : null;
        return true;
      }
      return false;
    }

    const isNodeReady = (node: SimNode | undefined): node is SimNode & { x: number; y: number } =>
      Boolean(
        node &&
          node.x !== undefined &&
          node.y !== undefined &&
          Number.isFinite(node.x) &&
          Number.isFinite(node.y) &&
          (!requireCachedPos || posCacheRef.current.has(node.id)),
      );

    let targetX: number | null = null;
    let targetY: number | null = null;

    if (sel.kind === 'entity' || sel.kind === 'event') {
      const node = nodesRef.current.find((n) => n.id === sel.id);
      if (!isNodeReady(node)) return false;
      targetX = node.x;
      targetY = node.y;
    } else if (sel.kind === 'edge') {
      const link = linksRef.current.find((l) => !l.isParticipation && l.id === sel.id);
      if (!link) return false;
      const src = nodesRef.current.find((n) => n.id === link.sourceId);
      const dst = nodesRef.current.find((n) => n.id === link.targetId);
      if (!isNodeReady(src) || !isNodeReady(dst)) return false;
      targetX = (src.x + dst.x) * 0.5;
      targetY = (src.y + dst.y) * 0.5;
    }

    if (targetX === null || targetY === null) return false;

    focusOnWorldPoint(targetX, targetY, Math.max(cameraRef.current.k, 1.05), true);
    return true;
  };

  const flushPendingExternalFocus = (keepPending = false): boolean => {
    const pending = pendingExternalFocusRef.current;
    if (!pending) return false;
    const focused = tryFocusOnExternalSelection(pending, false, keepPending);
    if (!keepPending && (focused || (sizeRef.current.w > 0 && sizeRef.current.h > 0))) {
      pendingExternalFocusRef.current = null;
    }
    return focused;
  };

  // Focus camera when selection changes externally (e.g. from NodeInspector or GraphSearchModal),
  // while leaving direct canvas clicks undisturbed. Must run before d3-force layout effect so
  // auto-fit respects pending external focus on the same render.
  useEffect(() => {
    const nextKey = getSelectionKey(selection);
    interrupted3DFocusRef.current = null;
    if (!selection) {
      lastCanvasSelectionKeyRef.current = null;
      pendingExternalFocusRef.current = null;
      inFlightExternalFocusRef.current = null;
      return;
    }
    if (lastCanvasSelectionKeyRef.current === nextKey) {
      lastCanvasSelectionKeyRef.current = null;
      pendingExternalFocusRef.current = null;
      return;
    }
    lastCanvasSelectionKeyRef.current = null;
    const isTargetVisible =
      selection.kind === 'edge'
        ? visibleLinks.some((l) => !l.isParticipation && l.id === selection.id)
        : visibleNodes.some((n) => n.id === selection.id);
    if (!isTargetVisible) {
      pendingExternalFocusRef.current = null;
      inFlightExternalFocusRef.current = null;
      return;
    }
    const willRestartLayout = nodesRef.current !== visibleNodes;
    if (dimensionModeRef.current === '3d') {
      if (!willRestartLayout && tryFocusOnExternalSelection(selection, false, false)) {
        pendingExternalFocusRef.current = null;
      } else {
        pendingExternalFocusRef.current = selection;
      }
      return;
    }
    const isSimSettling = Boolean(
      simRef.current && simRef.current.alpha() > simRef.current.alphaMin(),
    );
    if (!willRestartLayout && !isSimSettling && tryFocusOnExternalSelection(selection, true, false)) {
      pendingExternalFocusRef.current = null;
    } else {
      pendingExternalFocusRef.current = selection;
    }
  }, [selection]);

  // Setup / update d3-force simulation
  useEffect(() => {
    const currentChatId = graph?.chatId ?? null;
    if (prevChatIdRef.current !== currentChatId) {
      const isRealChatSwitch = prevChatIdRef.current !== null;
      prevChatIdRef.current = currentChatId;
      posCacheRef.current.clear();
      clear3DRuntimeState();
      prevOrreryFocalRef.current = null;
      prevPrismActorRef.current = null;
      hasPrewarmedRef.current = false;
      hasCenteredRef.current = false;
      prevNodeCountRef.current = 0;
      userInteractedCameraRef.current = false;
      if (isRealChatSwitch) {
        pendingExternalFocusRef.current = null;
        inFlightExternalFocusRef.current = null;
        interrupted3DFocusRef.current = null;
        lastCanvasSelectionKeyRef.current = null;
      }
    }

    cancelPrewarmRef.current?.();
    cancelPrewarmRef.current = null;

    nodesRef.current = visibleNodes;
    linksRef.current = visibleLinks;

    const pending = pendingExternalFocusRef.current;
    if (pending) {
      const isPendingVisible =
        pending.kind === 'edge'
          ? visibleLinks.some((l) => !l.isParticipation && l.id === pending.id)
          : visibleNodes.some((n) => n.id === pending.id);
      if (!isPendingVisible) {
        pendingExternalFocusRef.current = null;
        inFlightExternalFocusRef.current = null;
      }
    }

    if (simRef.current) {
      simRef.current.stop();
    }

    if (visibleNodes.length === 0) {
      prevNodeCountRef.current = 0;
      hasPrewarmedRef.current = false;
      hasCenteredRef.current = false;
      userInteractedCameraRef.current = false;
      requestDraw();
      return;
    }

    const isFreshGraph = prevNodeCountRef.current === 0 || !hasPrewarmedRef.current;
    prevNodeCountRef.current = visibleNodes.length;
    const isLargeGraph = visibleNodes.length > LARGE_GRAPH_SIM_THRESHOLD;

    let uncachedCount = 0;
    for (const n of visibleNodes) {
      if (!posCacheRef.current.has(n.id)) uncachedCount += 1;
    }

    if (isLargeGraph && uncachedCount > 0) {
      assignDeterministicRingPositions(visibleNodes, posCacheRef.current);
    }

    const sim = forceSimulation<SimNode>(visibleNodes)
      .force(
        'link',
        forceLink<SimNode, SimLink>(visibleLinks)
          .id((d) => d.id)
          .distance((d) => (d.isParticipation ? 96 : d.isTomGap ? 132 : 108))
          .strength((d) => (d.isParticipation ? 0.24 : d.isInvalid ? 0.22 : 0.55)),
      )
      .force('charge', forceManyBody<SimNode>().strength(-320).distanceMax(440).theta(1.15))
      .force('center', forceCenter(0, 0).strength(0.08))
      .force('x', forceX(0).strength(0.04))
      .force('y', forceY(0).strength(0.04))
      .force(
        'collide',
        forceCollide<SimNode>()
          .radius((d) => d.radius + 26)
          .iterations(isLargeGraph ? 1 : 2),
      )
      .alphaDecay(isLargeGraph ? 0.055 : 0.032)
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
        if (dimensionModeRef.current === '2d') {
          flushPendingExternalFocus(true);
          requestDraw();
        }
      })
      .on('end', () => {
        if (dimensionModeRef.current === '2d') {
          flushPendingExternalFocus(false);
          requestDraw();
        }
      });

    simRef.current = sim;

    let settleFitTimer: number | null = null;
    let prewarmRafId = 0;
    let disposed = false;

    if (!isLargeGraph) {
      // Small/medium graph (<= 120 nodes): fast synchronous pre-warm
      if (isFreshGraph) {
        sim.tick(60);
        for (const n of visibleNodes) {
          if (n.x !== undefined && n.y !== undefined) {
            posCacheRef.current.set(n.id, { x: n.x, y: n.y });
          }
        }
        hasPrewarmedRef.current = true;
        hasCenteredRef.current = false;
        userInteractedCameraRef.current = false;
        if (dimensionModeRef.current === '2d') {
          flushPendingExternalFocus(sim.alpha() > sim.alphaMin());
        }
      }

      if (
        dimensionModeRef.current === '2d' &&
        !hasCenteredRef.current &&
        !pendingExternalFocusRef.current &&
        sizeRef.current.w > 0 &&
        sizeRef.current.h > 0
      ) {
        fitToView();
        hasCenteredRef.current = true;
      }

      if (
        dimensionModeRef.current === '2d' &&
        !pendingExternalFocusRef.current &&
        (isFreshGraph || !hasCenteredRef.current)
      ) {
        settleFitTimer = window.setTimeout(() => {
          if (
            dimensionModeRef.current === '2d' &&
            !userInteractedCameraRef.current &&
            !pendingExternalFocusRef.current &&
            nodesRef.current.length > 0 &&
            sizeRef.current.w > 0 &&
            sizeRef.current.h > 0
          ) {
            fitToView();
            hasCenteredRef.current = true;
          }
        }, 160);
      }
    } else {
      // Large graph (> 120 nodes): never block main thread; chunked rAF micro-step prewarm
      const shouldChunkPrewarm = isFreshGraph || uncachedCount > 20;

      if (
        dimensionModeRef.current === '2d' &&
        !hasCenteredRef.current &&
        !pendingExternalFocusRef.current &&
        sizeRef.current.w > 0 &&
        sizeRef.current.h > 0
      ) {
        fitToView();
        hasCenteredRef.current = true;
      }

      if (shouldChunkPrewarm) {
        sim.stop();
        let completedTicks = 0;
        const cancelPrewarm = () => {
          disposed = true;
          if (prewarmRafId !== 0) {
            cancelAnimationFrame(prewarmRafId);
            prewarmRafId = 0;
          }
        };
        cancelPrewarmRef.current = cancelPrewarm;

        const stepPrewarm = () => {
          prewarmRafId = 0;
          if (disposed) return;

          const remaining = PREWARM_MAX_TICKS - completedTicks;
          const stepCount = Math.min(PREWARM_TICKS_PER_FRAME, remaining);
          if (stepCount > 0 && sim.alpha() > sim.alphaMin()) {
            sim.tick(stepCount);
            completedTicks += stepCount;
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
            if (dimensionModeRef.current === '2d') {
              flushPendingExternalFocus(true);
              requestDraw();
            }
          }

          if (completedTicks < PREWARM_MAX_TICKS && sim.alpha() > sim.alphaMin()) {
            prewarmRafId = requestAnimationFrame(stepPrewarm);
          } else {
            hasPrewarmedRef.current = true;
            cancelPrewarmRef.current = null;
            if (
              !userInteractedCameraRef.current &&
              !pendingExternalFocusRef.current &&
              nodesRef.current.length > 0 &&
              sizeRef.current.w > 0 &&
              sizeRef.current.h > 0
            ) {
              if (dimensionModeRef.current === '2d') {
                fitToView();
                hasCenteredRef.current = true;
              }
            }
            if (sim.alpha() > 0.08) {
              sim.alphaMin(0.03).restart();
            } else {
              sim.stop();
              if (dimensionModeRef.current === '2d') {
                flushPendingExternalFocus(false);
              }
            }
          }
        };

        prewarmRafId = requestAnimationFrame(stepPrewarm);
      } else {
        sim.alphaMin(0.03);
      }
    }

    requestDraw();

    return () => {
      disposed = true;
      if (prewarmRafId !== 0) {
        cancelAnimationFrame(prewarmRafId);
      }
      cancelPrewarmRef.current = null;
      if (settleFitTimer !== null) {
        window.clearTimeout(settleFitTimer);
      }
      sim.stop();
    };
  }, [graph?.chatId, visibleNodes, visibleLinks, layoutVersion]);

  // Keep orrery focal node & prism lens actor valid whenever visible node set changes (time scrub / filter)
  useEffect(() => {
    const visibleIdSet = new Set(visibleNodes.map((n) => n.id));
    if (orreryFocalNodeId && !visibleIdSet.has(orreryFocalNodeId)) {
      setOrreryFocalNodeId(null);
    }
    if (prismActorId && !visibleIdSet.has(prismActorId)) {
      setPrismActorId(null);
    }
  }, [visibleNodes, orreryFocalNodeId, prismActorId]);

  // Sync true-3D layout (Loom / Orrery / Prism) when in 3D mode
  useEffect(() => {
    if (dimensionMode !== '3d') return;
    const visibleIdSet = new Set(visibleNodes.map((n) => n.id));
    const effectiveFocalId =
      orreryFocalNodeId && visibleIdSet.has(orreryFocalNodeId) ? orreryFocalNodeId : null;
    const effectiveActorId =
      prismActorId && visibleIdSet.has(prismActorId) ? prismActorId : null;

    const modeChanged = prevLayout3dModeRef.current !== layout3dMode;
    const focalChanged = prevOrreryFocalRef.current !== effectiveFocalId;
    const actorChanged = prevPrismActorRef.current !== effectiveActorId;
    prevLayout3dModeRef.current = layout3dMode;
    prevOrreryFocalRef.current = effectiveFocalId;
    prevPrismActorRef.current = effectiveActorId;

    if (visibleNodes.length === 0) {
      clear3DRuntimeState();
      requestDraw();
      return;
    }

    const hadFittedBefore = hasFitted3DRef.current;
    sync3DLayout(
      visibleNodes,
      visibleLinks,
      layout3dMode,
      chapters,
      maxFloor,
      effectiveFocalId,
      effectiveActorId,
      { modeChanged, focalChanged, actorChanged },
    );

    const focusedPending = flushPendingExternalFocus(false);
    if (
      !focusedPending &&
      !pendingExternalFocusRef.current &&
      sizeRef.current.w > 0 &&
      sizeRef.current.h > 0
    ) {
      if (!hadFittedBefore) {
        fitCamera3DToNodes(true, layout3dMode, { animate: false });
      } else if (modeChanged) {
        fitCamera3DToNodes(true, layout3dMode, { animate: true });
      } else if (layout3dMode === 'orrery' && focalChanged) {
        if (effectiveFocalId) {
          animateCamera3DTo(
            { ...camera3dRef.current, targetX: 0, targetY: 0, targetZ: 0 },
            CAMERA_FLIGHT_DURATION_MS,
          );
        } else {
          fitCamera3DToNodes(true, 'orrery', { animate: true });
        }
      } else if (layout3dMode === 'prism' && actorChanged) {
        fitCamera3DToNodes(false, 'prism', { animate: true });
      } else {
        requestDraw();
      }
    } else {
      requestDraw();
    }
  }, [
    dimensionMode,
    layout3dMode,
    orreryFocalNodeId,
    prismActorId,
    visibleNodes,
    visibleLinks,
    chapters,
    maxFloor,
    graph,
    slicedGraph,
    layoutVersion,
  ]);

  // Trigger redraw on theme/selection/hover/xray/covenant/dimension change
  useEffect(() => {
    requestDraw();
  }, [
    theme,
    selection,
    hoveredId,
    hoveredKind,
    xrayOverlay,
    lastRecall,
    covenantOverlay,
    covenantLayerData,
    dimensionMode,
    layout3dMode,
    orreryFocalNodeId,
    prismActorId,
    causality2d,
    epistemic2d,
  ]);

  // ResizeObserver & On-Demand High-DPI Canvas Renderer (0% idle spin)
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let animTimerId: number | null = null;
    let disposed = false;
    let lastFrameHadVisibleAnim = false;

    const clearAnimTimer = () => {
      if (animTimerId !== null) {
        window.clearTimeout(animTimerId);
        animTimerId = null;
      }
    };

    const scheduleFrame = () => {
      if (disposed || rafId !== 0) return;
      clearAnimTimer();
      rafId = requestAnimationFrame(drawFrame);
    };

    scheduleDrawRef.current = scheduleFrame;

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
        const isSimSettling =
          dimensionModeRef.current === '2d' &&
          Boolean(simRef.current && simRef.current.alpha() > simRef.current.alphaMin());
        if (flushPendingExternalFocus(isSimSettling) || pendingExternalFocusRef.current) {
          // External focus already positioned camera or will track layout convergence
        } else if (dimensionModeRef.current === '3d') {
          if (!hasFitted3DRef.current && nodesRef.current.length > 0) {
            fitCamera3DToNodes(true);
          }
        } else if (!hasCenteredRef.current && nodesRef.current.length > 0) {
          fitToView();
          hasCenteredRef.current = true;
        } else if (cameraRef.current.x === 0 && cameraRef.current.y === 0) {
          cameraRef.current = { x: w * 0.5, y: h * 0.5, k: 1 };
        }
      }
      needsDrawRef.current = true;
      scheduleFrame();
    };

    const drawFrame = (time: number) => {
      rafId = 0;
      if (disposed) return;

      const { w, h } = sizeRef.current;
      if (w <= 0 || h <= 0) {
        needsDrawRef.current = false;
        return;
      }

      if (!needsDrawRef.current) {
        return;
      }
      needsDrawRef.current = false;

      const pal = getPalette(themeRef.current);
      const spot = spotlightRef.current;
      const sel = selectionRef.current;
      const hov = hoveredRef.current;
      const xray = xrayRef.current;
      const reducedMotion = prefersReducedMotion();

      if (dimensionModeRef.current === '3d') {
        let archAlpha = 1;

        // 1. 3D position morphing (60fps rAF only while active)
        const morph = morph3dRef.current;
        if (morph) {
          if (morph.startTime < 0) morph.startTime = time;
          const t = clamp((time - morph.startTime) / morph.duration, 0, 1);
          const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) * 0.5;
          renderedPositions3dRef.current = lerpPositions3D(
            morph.fromPositions,
            morph.toPositions,
            ease,
          );
          if (morph.modeChanged) {
            archAlpha = clamp(ease * 1.18, 0.15, 1);
          }
          if (t < 1) {
            needsDrawRef.current = true;
          } else {
            renderedPositions3dRef.current = new Map(morph.toPositions);
            morph3dRef.current = null;
          }
        } else if (
          renderedPositions3dRef.current.size === 0 &&
          positions3dRef.current.size > 0
        ) {
          renderedPositions3dRef.current = new Map(positions3dRef.current);
        }

        // 2. Smooth 3D camera flight / preset transition (60fps rAF only while active)
        const camAnim = cameraAnim3dRef.current;
        if (camAnim) {
          if (camAnim.startTime < 0) camAnim.startTime = time;
          const t = clamp((time - camAnim.startTime) / camAnim.duration, 0, 1);
          const ease = 1 - (1 - t) * (1 - t) * (1 - t);
          camera3dRef.current = lerpCamera3D(camAnim.from, camAnim.to, ease);
          if (t < 1) {
            needsDrawRef.current = true;
          } else {
            camera3dRef.current = { ...camAnim.to };
            cameraAnim3dRef.current = null;
            inFlightExternalFocusRef.current = null;
          }
        }

        // 3. Orbit inertia damping (stops cleanly below threshold -> 0% idle CPU)
        const inertia = orbitInertia3dRef.current;
        if (inertia && !camAnim) {
          const dtMs = inertia.lastTime > 0 ? clamp(time - inertia.lastTime, 4, 48) : 16;
          inertia.lastTime = time;
          const dtScale = dtMs / 16.67;
          const cur = camera3dRef.current;
          camera3dRef.current = {
            ...cur,
            yaw: cur.yaw + inertia.vyaw * dtScale,
            pitch: clamp(
              cur.pitch + inertia.vpitch * dtScale,
              -MAX_CAMERA_PITCH_3D,
              MAX_CAMERA_PITCH_3D,
            ),
          };
          const decay = Math.pow(0.9, dtScale);
          inertia.vyaw *= decay;
          inertia.vpitch *= decay;
          if (Math.hypot(inertia.vyaw, inertia.vpitch) >= ORBIT_INERTIA_STOP_EPS) {
            needsDrawRef.current = true;
          } else {
            orbitInertia3dRef.current = null;
          }
        }

        const res3d = render3DCanvas({
          ctx,
          width: w,
          height: h,
          time,
          theme: themeRef.current,
          pal,
          cam3d: camera3dRef.current,
          mode: layout3dModeRef.current,
          archAlpha,
          nodes: nodesRef.current,
          links: linksRef.current,
          positions: renderedPositions3dRef.current,
          sceneData: layoutScene3dRef.current,
          maxFloor: maxFloorRef.current,
          timeline: timelineRef.current,
          prismActorId: prismActorIdRef.current,
          prismActorLabel: prismActorLabelRef.current,
          spot,
          sel,
          hov,
          xray,
          covenantLayer: covenantLayerRef.current,
          causality: causality2dRef.current,
          reducedMotion,
        });
        projected3dRef.current = {
          nodes: res3d.projectedNodes,
          links: res3d.projectedLinks,
        };

        const shouldLoopAnim = !reducedMotion && res3d.hasVisibleAnimation;
        lastFrameHadVisibleAnim = shouldLoopAnim;
        if (needsDrawRef.current) {
          scheduleFrame();
        } else if (shouldLoopAnim && document.visibilityState === 'visible') {
          animTimerId = window.setTimeout(() => {
            animTimerId = null;
            if (!disposed && !prefersReducedMotion() && document.visibilityState === 'visible') {
              needsDrawRef.current = true;
              scheduleFrame();
            }
          }, ANIMATION_INTERVAL_MS);
        }
        return;
      }

      const cam = cameraRef.current;

      // 1. Parchment paper base
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, w, h);

      // 2. Parallax pencil dot-grid (fast fillRect)
      const gridStep = Math.max(16, 24 * cam.k);
      const offsetX = ((cam.x % gridStep) + gridStep) % gridStep;
      const offsetY = ((cam.y % gridStep) + gridStep) % gridStep;
      ctx.fillStyle = pal.dot;
      for (let gx = offsetX; gx < w; gx += gridStep) {
        for (let gy = offsetY; gy < h; gy += gridStep) {
          ctx.fillRect(gx, gy, 2, 2);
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

      // Visible world-space frustum bounds with margin
      const safeK = Math.max(0.1, cam.k);
      const pad = 80 / safeK;
      const viewMinX = -cam.x / safeK - pad;
      const viewMaxX = (w - cam.x) / safeK + pad;
      const viewMinY = -cam.y / safeK - pad;
      const viewMaxY = (h - cam.y) / safeK + pad;
      const isZoomedOutLod = cam.k < 0.6;

      // World space transform
      ctx.save();
      ctx.translate(cam.x, cam.y);
      ctx.scale(cam.k, cam.k);

      const pulse = reducedMotion ? 0.65 : 0.5 + 0.5 * Math.sin(time * 0.0024);
      let hasVisibleAnimation = false;
      const tokens = getSharedAtlasTokens(themeRef.current);
      const causality = causality2dRef.current;
      const epistemic = epistemic2dRef.current;
      const focusNodeId =
        hov.kind === 'node' && hov.id
          ? hov.id
          : sel && sel.kind !== 'edge'
            ? sel.id
            : null;

      const isQuadVisibleOnScreen = (
        x0: number,
        y0: number,
        cx: number,
        cy: number,
        x1: number,
        y1: number,
        padPx: number,
      ): boolean => {
        const samples = 6;
        const pts = [];
        for (let i = 0; i <= samples; i += 1) {
          const [wx, wy] = quadPoint(x0, y0, cx, cy, x1, y1, i / samples);
          pts.push({
            sx: wx * cam.k + cam.x,
            sy: wy * cam.k + cam.y,
            depth: 1,
            scale: 1,
            visible: true,
            depthAlpha: 1,
          });
        }
        return isPolylineInViewport(pts, w, h, padPx);
      };

      // 4. Draw Edges (with frustum culling & zoom LOD)
      for (const link of linksRef.current) {
        const s = link.source as SimNode;
        const t = link.target as SimNode;
        if (s.x === undefined || s.y === undefined || t.x === undefined || t.y === undefined) {
          continue;
        }

        if (link.isParticipation) {
          if (isZoomedOutLod) continue;
          if (
            Math.max(s.x, t.x) < viewMinX ||
            Math.min(s.x, t.x) > viewMaxX ||
            Math.max(s.y, t.y) < viewMinY ||
            Math.min(s.y, t.y) > viewMaxY
          ) {
            continue;
          }

          const inSpot = !spot || spot.hotEdges.has(link.id);
          const bothXrayActive =
            xray.enabled &&
            xray.sets.activeNodes.has(link.sourceId) &&
            xray.sets.activeNodes.has(link.targetId);

          let alpha = spot ? (inSpot ? 0.7 : 0.06) : 0.32;
          if (xray.enabled) {
            alpha = bothXrayActive ? Math.max(alpha, 0.45) : Math.min(alpha, 0.08);
          }
          if (epistemic) {
            const sStatus = epistemic.statusById.get(link.sourceId);
            const tStatus = epistemic.statusById.get(link.targetId);
            if (sStatus === 'unaware' || tStatus === 'unaware') {
              alpha *= 0.35;
            }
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

        const curvePad = Math.abs(link.curveOffset);
        if (
          Math.max(s.x, t.x) + curvePad < viewMinX ||
          Math.min(s.x, t.x) - curvePad > viewMaxX ||
          Math.max(s.y, t.y) + curvePad < viewMinY ||
          Math.min(s.y, t.y) - curvePad > viewMaxY
        ) {
          continue;
        }

        const isSelected = sel?.kind === 'edge' && sel.id === link.id;
        const isHovered = hov.kind === 'edge' && hov.id === link.id;
        const isXrayEdge = xray.enabled && xray.sets.activeEdges.has(link.id);
        const isCausalEdge = Boolean(causality?.causalEdges.has(link.id));
        const inSpot = !spot || spot.hotEdges.has(link.id) || isCausalEdge;

        const [cx, cy] = computeControlPoint(s.x, s.y, t.x, t.y, link.curveOffset);
        if (
          (isXrayEdge || isCausalEdge) &&
          isQuadVisibleOnScreen(s.x, s.y, cx, cy, t.x, t.y, 7 * cam.k + 2)
        ) {
          hasVisibleAnimation = true;
        }

        let alpha = inSpot ? 0.88 : 0.12;
        if (xray.enabled && !isXrayEdge && !isSelected && !isHovered) {
          alpha = Math.min(alpha, 0.16);
        }
        if (link.isInvalid && !isSelected && !isHovered) {
          alpha *= 0.65;
        }
        if (epistemic) {
          const sStatus = epistemic.statusById.get(link.sourceId);
          const tStatus = epistemic.statusById.get(link.targetId);
          if (sStatus === 'unaware' || tStatus === 'unaware') {
            alpha *= isSelected || isHovered || isCausalEdge ? 0.75 : 0.35;
          }
        }

        const isUpstreamCausal =
          isCausalEdge &&
          Boolean(
            causality &&
              (causality.upstreamNodes.has(link.sourceId) || link.targetId === focusNodeId),
          );
        const causalColor = isUpstreamCausal ? tokens.causalUp : tokens.causalDown;

        ctx.save();
        ctx.globalAlpha = alpha;

        // X-Ray warm gold ink wash halo or Causality ray glow
        if (isXrayEdge) {
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(cx, cy, t.x, t.y);
          ctx.strokeStyle = pal.xrayGlow;
          ctx.lineWidth = 7 + pulse * 2.5;
          ctx.lineCap = 'round';
          ctx.stroke();
        } else if (isCausalEdge) {
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(cx, cy, t.x, t.y);
          ctx.strokeStyle = causalColor;
          ctx.globalAlpha = alpha * 0.28;
          ctx.lineWidth = 5.4 + pulse * 1.4;
          ctx.lineCap = 'round';
          ctx.stroke();
          ctx.globalAlpha = alpha;
        }

        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.quadraticCurveTo(cx, cy, t.x, t.y);

        let strokeColor = pal.edgeDefault;
        if (isXrayEdge) {
          strokeColor = pal.xray;
          ctx.lineWidth = 2.4;
        } else if (isCausalEdge) {
          strokeColor = causalColor;
          ctx.lineWidth = isSelected || isHovered ? 2.4 : 1.95;
          if (link.edge?.kind === 'CONTRADICTS') ctx.setLineDash([3.5, 3]);
        } else if (link.isInvalid) {
          strokeColor = pal.invalid;
          ctx.setLineDash([4, 5]);
          ctx.lineWidth = 1.25;
        } else if (link.isTomGap) {
          strokeColor = pal.tom;
          ctx.setLineDash([6, 4]);
          ctx.lineWidth = isSelected || isHovered ? 2.4 : 1.75;
        } else if (link.edge?.kind === 'CONTRADICTS') {
          strokeColor = pal.event;
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = isSelected || isHovered ? 2.4 : 1.65;
        } else {
          strokeColor = isSelected || isHovered ? pal.ink : pal.edgeDefault;
          ctx.lineWidth = isSelected || isHovered ? 2.3 : 1.45;
        }

        ctx.strokeStyle = strokeColor;
        ctx.stroke();
        ctx.setLineDash([]);

        // Precision nib-pen arrowhead seated on target node perimeter
        const arrowTip = resolveQuadBezierArrowTip(
          s.x,
          s.y,
          cx,
          cy,
          t.x,
          t.y,
          s.radius,
          t.radius,
        );
        if (arrowTip) {
          const arrowLen = isSelected || isXrayEdge || isCausalEdge ? 8.5 : 7;
          ctx.beginPath();
          ctx.moveTo(arrowTip.x, arrowTip.y);
          ctx.lineTo(
            arrowTip.x - arrowLen * Math.cos(arrowTip.angle - Math.PI / 6.5),
            arrowTip.y - arrowLen * Math.sin(arrowTip.angle - Math.PI / 6.5),
          );
          ctx.lineTo(
            arrowTip.x - arrowLen * Math.cos(arrowTip.angle + Math.PI / 6.5),
            arrowTip.y - arrowLen * Math.sin(arrowTip.angle + Math.PI / 6.5),
          );
          ctx.closePath();
          ctx.fillStyle = strokeColor;
          ctx.fill();
        }

        // Edge semantic label (zoom LOD skips non-selected/non-hovered labels when cam.k < 0.6)
        const showEdgeLabel = isZoomedOutLod
          ? isSelected || isHovered
          : isSelected ||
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
            : isCausalEdge
              ? causalColor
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

        // Gentle traveling light mote along active X-Ray or Causality ray
        if (!reducedMotion) {
          if (isXrayEdge) {
            drawQuadMote2D(
              ctx,
              s.x,
              s.y,
              cx,
              cy,
              t.x,
              t.y,
              time,
              pal.xray,
              pal.xrayGlow,
              0.00048,
              2.7,
              0.94,
            );
          } else if (isCausalEdge) {
            drawQuadMote2D(
              ctx,
              s.x,
              s.y,
              cx,
              cy,
              t.x,
              t.y,
              time,
              causalColor,
              tokens.brassGlow,
              0.00042,
              2.4,
              0.86,
            );
          }
        }
      }

      // Build node lookup map when needed by covenant arcs or epistemic rift arcs
      const covLayer = covenantLayerRef.current;
      const needsNodeById =
        (covLayer.enabled && covLayer.arcs.length > 0) ||
        Boolean(epistemic && epistemic.rifts.length > 0);
      let nodeById2d: Map<string, SimNode> | null = null;
      if (needsNodeById) {
        nodeById2d = new Map<string, SimNode>();
        for (const n of nodesRef.current) {
          nodeById2d.set(n.id, n);
        }
      }

      // 4a. Draw Epistemic Rift Fault Arcs (misbelieved event -> truth event in Actor Lens)
      if (epistemic && epistemic.rifts.length > 0 && nodeById2d) {
        for (const rift of epistemic.rifts) {
          if (rift.kind !== 'misbelieved' || !rift.truthEventId) continue;
          const s = nodeById2d.get(rift.eventId);
          const t = nodeById2d.get(rift.truthEventId);
          if (
            !s ||
            !t ||
            s.x === undefined ||
            s.y === undefined ||
            t.x === undefined ||
            t.y === undefined ||
            s.id === t.id
          ) {
            continue;
          }
          const [cx, cy] = computeControlPoint(s.x, s.y, t.x, t.y, 28);
          ctx.save();
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(cx, cy, t.x, t.y);
          ctx.strokeStyle = tokens.riftGlow;
          ctx.globalAlpha = 0.45;
          ctx.lineWidth = 4.2;
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(cx, cy, t.x, t.y);
          ctx.strokeStyle = tokens.riftPrimary;
          ctx.globalAlpha = 0.85;
          ctx.lineWidth = 1.45;
          ctx.setLineDash([5, 4]);
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(cx, cy, t.x, t.y);
          ctx.strokeStyle = tokens.riftAccent;
          ctx.globalAlpha = 0.65;
          ctx.lineWidth = 1.0;
          ctx.lineDashOffset = -5;
          ctx.setLineDash([2.5, 6.5]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      }

      // 4b. Draw Living Covenants & Epistemic Knowledge Arcs (2D Golden/Amber Layer)
      if (covLayer.enabled && covLayer.arcs.length > 0 && nodeById2d) {
        for (const arc of covLayer.arcs) {
          const s = nodeById2d.get(arc.sourceId);
          const t = nodeById2d.get(arc.targetId);
          if (
            !s ||
            !t ||
            s.x === undefined ||
            s.y === undefined ||
            t.x === undefined ||
            t.y === undefined ||
            s.id === t.id
          ) {
            continue;
          }

          const curvePad = Math.abs(arc.curveOffset) + 16;
          if (
            Math.max(s.x, t.x) + curvePad < viewMinX ||
            Math.min(s.x, t.x) - curvePad > viewMaxX ||
            Math.max(s.y, t.y) + curvePad < viewMinY ||
            Math.min(s.y, t.y) - curvePad > viewMaxY
          ) {
            continue;
          }

          const [cx, cy] = computeControlPoint(s.x, s.y, t.x, t.y, arc.curveOffset);
          if (arc.isAwaiting && isQuadVisibleOnScreen(s.x, s.y, cx, cy, t.x, t.y, 7 * cam.k + 2)) {
            hasVisibleAnimation = true;
          }
          const isEndpointFocused =
            (sel !== null &&
              sel.kind !== 'edge' &&
              (sel.id === arc.sourceId || sel.id === arc.targetId)) ||
            (hov.kind === 'node' &&
              (hov.id === arc.sourceId || hov.id === arc.targetId));

          ctx.save();
          ctx.globalAlpha = isEndpointFocused ? 0.98 : 0.88;

          // Warm amber halo wash
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(cx, cy, t.x, t.y);
          ctx.strokeStyle = pal.covenantGlow;
          ctx.lineWidth = (isEndpointFocused ? 7.5 : 5.5) + (arc.isAwaiting ? pulse * 2.4 : 0);
          ctx.lineCap = 'round';
          ctx.stroke();

          // Primary golden/amber arc by participant cognitive status
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(cx, cy, t.x, t.y);
          ctx.strokeStyle = pal.covenant;
          if (arc.status === 'originator') {
            ctx.setLineDash([]);
            ctx.lineWidth = isEndpointFocused ? 2.8 : 2.4;
          } else if (arc.status === 'learned') {
            ctx.setLineDash([10, 5]);
            ctx.lineWidth = isEndpointFocused ? 2.5 : 2.15;
          } else {
            ctx.setLineDash([2.5, 4.5]);
            ctx.lineWidth = isEndpointFocused ? 2.3 : 1.95;
          }
          ctx.stroke();
          ctx.setLineDash([]);

          // Precision golden nib arrow seated on participant perimeter
          const covTip = resolveQuadBezierArrowTip(
            s.x,
            s.y,
            cx,
            cy,
            t.x,
            t.y,
            s.radius,
            t.radius,
          );
          if (covTip) {
            const arrowLen = isEndpointFocused ? 8.5 : 7.2;
            ctx.beginPath();
            ctx.moveTo(covTip.x, covTip.y);
            ctx.lineTo(
              covTip.x - arrowLen * Math.cos(covTip.angle - Math.PI / 6),
              covTip.y - arrowLen * Math.sin(covTip.angle - Math.PI / 6),
            );
            ctx.lineTo(
              covTip.x - arrowLen * Math.cos(covTip.angle + Math.PI / 6),
              covTip.y - arrowLen * Math.sin(covTip.angle + Math.PI / 6),
            );
            ctx.closePath();
            ctx.fillStyle = pal.covenant;
            ctx.fill();
          }

          // Midpoint cognitive status pill when zoomed in or focused
          if (isEndpointFocused || (!isZoomedOutLod && cam.k >= 0.72)) {
            const [lx, ly] = quadPoint(s.x, s.y, cx, cy, t.x, t.y, 0.5);
            const pillText = `${truncateText(arc.title, 9)} · ${COVENANT_KNOWLEDGE_LABELS[arc.status]} @f${arc.acquiredAtFloor}`;
            ctx.font = `600 10px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`;
            const tw = ctx.measureText(pillText).width;
            const px = 6;
            const ph = 16;
            ctx.fillStyle = pal.covenantPillBg;
            ctx.globalAlpha = 0.94;
            ctx.beginPath();
            ctx.roundRect(lx - tw * 0.5 - px, ly - ph * 0.5, tw + px * 2, ph, 5);
            ctx.fill();
            ctx.strokeStyle = pal.covenant;
            ctx.lineWidth = 0.9;
            ctx.stroke();

            ctx.fillStyle = pal.covenant;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(pillText, lx, ly + 0.5);
          }

          ctx.restore();

          if (arc.isAwaiting && !reducedMotion) {
            drawQuadMote2D(
              ctx,
              s.x,
              s.y,
              cx,
              cy,
              t.x,
              t.y,
              time,
              pal.covenant,
              pal.covenantGlow,
              0.00038,
              2.6,
              0.92,
            );
          }
        }
      }

      // 5. Draw Nodes (with frustum culling, unified manuscript styling & deferred screen-space labels)
      interface DeferredLabel2D {
        node: SimNode;
        sx: number;
        sy: number;
        rPx: number;
        alpha: number;
        alwaysShow: boolean;
        priority: number;
      }
      const deferredLabels: DeferredLabel2D[] = [];

      for (const node of nodesRef.current) {
        if (node.x === undefined || node.y === undefined) continue;

        const nodeMargin = node.radius + 32;
        if (
          node.x + nodeMargin < viewMinX ||
          node.x - nodeMargin > viewMaxX ||
          node.y + nodeMargin < viewMinY ||
          node.y - nodeMargin > viewMaxY
        ) {
          continue;
        }

        const isSelected =
          sel !== null && sel.kind !== 'edge' && sel.id === node.id;
        const isHovered = hov.kind === 'node' && hov.id === node.id;
        const isXraySeed = xray.enabled && xray.sets.seeds.has(node.id);
        const isXrayActive = xray.enabled && xray.sets.activeNodes.has(node.id);
        const epistemicStatus: ActorEpistemicStatus | undefined = epistemic
          ? epistemic.statusById.get(node.id)
          : undefined;
        const isSelfActor = epistemicStatus === 'self';
        const isUnaware = epistemicStatus === 'unaware';
        const isMisbelieved = epistemicStatus === 'misbelieved';
        const isConcealed = epistemicStatus === 'concealed';
        const isCausalUp = Boolean(causality?.upstreamNodes.has(node.id));
        const isCausalDown = Boolean(causality?.downstreamNodes.has(node.id));

        if (node.hasOpenLoop || isXraySeed || isXrayActive) {
          const sxNode = node.x * cam.k + cam.x;
          const syNode = node.y * cam.k + cam.y;
          const animR = (node.radius + (isXraySeed ? 17 : isXrayActive ? 11 : 10.5)) * cam.k + 2;
          if (isPointInViewport(sxNode, syNode, w, h, animR)) {
            hasVisibleAnimation = true;
          }
        }

        let alpha = 1;
        if (spot) {
          if (spot.hop1Nodes.has(node.id) || isCausalUp || isCausalDown) {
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
        if (isUnaware && !isSelected && !isHovered && !isXrayActive) {
          alpha = Math.min(alpha, 0.36);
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

        // Misbelieved soft violet epistemic aura (Actor Lens)
        if (isMisbelieved) {
          const riftR = node.radius + 9;
          const grad = ctx.createRadialGradient(
            node.x,
            node.y,
            node.radius * 0.35,
            node.x,
            node.y,
            riftR,
          );
          grad.addColorStop(0, tokens.riftGlow);
          grad.addColorStop(1, 'rgba(122, 75, 123, 0)');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(node.x, node.y, riftR, 0, Math.PI * 2);
          ctx.fill();
        }

        // Causality upstream / downstream subtle outer ring
        if (isCausalUp || isCausalDown) {
          ctx.save();
          ctx.strokeStyle = isCausalUp ? tokens.causalUp : tokens.causalDown;
          ctx.globalAlpha = Math.min(1, alpha * 0.92);
          ctx.lineWidth = 1.7;
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius + 4.5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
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

        // Covenant layer golden ring highlight on participating nodes
        if (covLayer.enabled && covLayer.nodeIds.has(node.id)) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius + 4.5, 0, Math.PI * 2);
          ctx.strokeStyle = pal.covenant;
          ctx.globalAlpha = Math.max(alpha, 0.85);
          ctx.lineWidth = 1.9;
          ctx.stroke();
          ctx.restore();
        }

        // Actor Lens self entity warm golden double corona
        if (isSelfActor) {
          ctx.save();
          ctx.strokeStyle = tokens.brassBright;
          ctx.globalAlpha = Math.min(1, alpha * 0.92);
          ctx.lineWidth = 1.9;
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius + 4.5, 0, Math.PI * 2);
          ctx.stroke();

          ctx.strokeStyle = tokens.brass;
          ctx.globalAlpha = alpha * 0.56;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius + 8.5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        if (node.nodeType === 'entity') {
          const r = node.radius;
          const entityKindColor = node.entity?.kind ? tokens.worldline[node.entity.kind] : pal.entity;
          const entityRimColor = isXraySeed
            ? pal.xray
            : isSelfActor
              ? tokens.brassBright
              : isUnaware
                ? tokens.unawareStroke
                : entityKindColor;

          // Double-ring manuscript ink stamp circle with subtle radial highlight
          ctx.beginPath();
          ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
          if (isUnaware) {
            ctx.fillStyle = tokens.unawareFill;
          } else {
            const sphereGrad = ctx.createRadialGradient(
              node.x - r * 0.34,
              node.y - r * 0.34,
              r * 0.08,
              node.x,
              node.y,
              r * 1.08,
            );
            sphereGrad.addColorStop(0, tokens.entityLit);
            sphereGrad.addColorStop(0.48, tokens.entityMid);
            sphereGrad.addColorStop(1, tokens.entityShade);
            ctx.fillStyle = sphereGrad;
          }
          ctx.fill();
          ctx.lineWidth = isSelected || isHovered ? 2.6 : 1.9;
          ctx.strokeStyle = entityRimColor;
          ctx.stroke();

          // Inner archival seal ring
          ctx.beginPath();
          ctx.arc(node.x, node.y, Math.max(4, r - 3.6), 0, Math.PI * 2);
          ctx.lineWidth = 0.85;
          ctx.strokeStyle = entityRimColor;
          ctx.globalAlpha = alpha * 0.48;
          ctx.stroke();
          ctx.globalAlpha = alpha;

          // Entity monogram character
          const glyph = node.label.slice(0, 1).toUpperCase();
          ctx.font = `700 ${Math.round(r * 0.68)}px 'Noto Serif SC', Georgia, serif`;
          ctx.fillStyle = isUnaware ? tokens.unawareStroke : entityKindColor;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(glyph, node.x, node.y + 0.5);
        } else {
          const r = node.radius;
          // Event node: vermilion wax rounded diamond badge with restrained linear highlight
          drawRoundedDiamond(ctx, node.x, node.y, r);
          if (isUnaware) {
            ctx.fillStyle = tokens.unawareFill;
          } else {
            const diamGrad = ctx.createLinearGradient(
              node.x - r,
              node.y - r,
              node.x + r,
              node.y + r,
            );
            diamGrad.addColorStop(0, tokens.eventLit);
            diamGrad.addColorStop(0.52, pal.eventFill);
            diamGrad.addColorStop(1, tokens.eventShade);
            ctx.fillStyle = diamGrad;
          }
          ctx.fill();

          const mod = node.event?.modality ?? 'FACT';
          const eventRimColor = isXraySeed
            ? pal.xray
            : isMisbelieved
              ? tokens.riftPrimary
              : isUnaware
                ? tokens.unawareStroke
                : pal.event;
          if (mod === 'BELIEF') {
            ctx.setLineDash([2.5, 2.5]);
          } else if (mod === 'PLAN') {
            ctx.setLineDash([5, 3]);
          }
          ctx.lineWidth = isSelected || isHovered ? 2.5 : mod === 'FACT' ? 2 : 1.5;
          ctx.strokeStyle = eventRimColor;
          ctx.stroke();
          ctx.setLineDash([]);

          if (mod === 'FACT') {
            drawRoundedDiamond(ctx, node.x, node.y, Math.max(4, r - 3.5));
            ctx.lineWidth = 0.75;
            ctx.globalAlpha = alpha * 0.42;
            ctx.strokeStyle = eventRimColor;
            ctx.stroke();
            ctx.globalAlpha = alpha;
          }

          // Concealed dark-gold dashed outer diamond frame (Actor Lens)
          if (isConcealed) {
            ctx.save();
            drawRoundedDiamond(ctx, node.x, node.y, r + 4.5);
            ctx.strokeStyle = tokens.riftAccent;
            ctx.setLineDash([3.5, 3]);
            ctx.lineWidth = 1.25;
            ctx.globalAlpha = Math.min(1, alpha * 0.92);
            ctx.stroke();
            ctx.restore();
          }

          // Tiny floor mark inside diamond
          ctx.font = `600 9px 'JetBrains Mono', monospace`;
          ctx.fillStyle = isUnaware ? tokens.unawareStroke : eventRimColor;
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

        ctx.restore();

        // Collect screen-space label candidate for post-restore AABB anti-overlap pass
        const alwaysShow = isSelected || isHovered || isXraySeed || isSelfActor;
        const sx = node.x * cam.k + cam.x;
        const sy = node.y * cam.k + cam.y;
        const rPx = node.radius * cam.k;
        const eligibleForLabel = isZoomedOutLod
          ? alwaysShow || (node.nodeType === 'entity' && node.degree >= 3 && alpha >= 0.4)
          : alwaysShow || (alpha >= 0.22 && rPx >= 4.5);

        if (eligibleForLabel) {
          const basePriority =
            node.nodeType === 'entity'
              ? 42 + Math.min(node.degree * 4, 40)
              : 20 + (node.event?.salience ?? 0.5) * 20 + (node.hasOpenLoop ? 15 : 0);
          const priority =
            basePriority +
            (isXrayActive ? 30 : 0) +
            (isCausalUp || isCausalDown ? 26 : 0) +
            (spot && spot.hop1Nodes.has(node.id) ? 24 : 0) -
            (isUnaware ? 16 : 0);
          deferredLabels.push({
            node,
            sx,
            sy,
            rPx,
            alpha,
            alwaysShow,
            priority,
          });
        }
      }

      ctx.restore();

      // 6. Screen-space Chinese label AABB anti-overlap pass (unified crisp font size)
      if (deferredLabels.length > 0) {
        const labelCandidates: LabelCandidate3D[] = [];
        const labelMetaById = new Map<
          string,
          { caption: string; font: string; alpha: number; sx: number; sy: number; tw: number; accent: boolean }
        >();

        for (let i = 0; i < deferredLabels.length; i += 1) {
          const item = deferredLabels[i];
          const caption = truncateText(
            item.node.label,
            item.node.nodeType === 'entity' ? 14 : 16,
          );
          const font =
            item.node.nodeType === 'entity'
              ? `600 11.5px 'Noto Serif SC', 'Songti SC', serif`
              : `500 10.5px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`;
          ctx.font = font;
          const tw = ctx.measureText(caption).width;
          const ly = item.sy + item.rPx + 10.5;

          labelCandidates.push({
            id: item.node.id,
            sx: item.sx,
            sy: ly,
            width: tw + 10,
            height: 17,
            depth: -item.priority,
            priority: item.priority,
            alwaysShow: item.alwaysShow,
          });
          labelMetaById.set(item.node.id, {
            caption,
            font,
            alpha: Math.max(item.alpha, item.alwaysShow ? 0.92 : 0),
            sx: item.sx,
            sy: ly,
            tw,
            accent: item.alwaysShow,
          });
        }

        const visibleLabelIds = selectVisibleLabels3D(labelCandidates, 48);
        for (let i = 0; i < deferredLabels.length; i += 1) {
          const id = deferredLabels[i].node.id;
          if (!visibleLabelIds.has(id)) continue;
          const meta = labelMetaById.get(id);
          if (!meta) continue;

          ctx.save();
          ctx.font = meta.font;
          ctx.fillStyle = pal.bg;
          ctx.globalAlpha = clamp(meta.alpha * 0.88, 0.36, 0.93);
          ctx.beginPath();
          ctx.roundRect(meta.sx - meta.tw * 0.5 - 4.5, meta.sy - 7.5, meta.tw + 9, 15, 4);
          ctx.fill();

          if (meta.accent) {
            ctx.strokeStyle = tokens.brass;
            ctx.globalAlpha = clamp(meta.alpha * 0.52, 0.24, 0.65);
            ctx.lineWidth = 0.85;
            ctx.stroke();
          }

          ctx.globalAlpha = clamp(meta.alpha, 0.34, 1);
          ctx.fillStyle = pal.ink;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(meta.caption, meta.sx, meta.sy + 0.5);
          ctx.restore();
        }
      }

      const shouldLoopAnim = !reducedMotion && hasVisibleAnimation;
      lastFrameHadVisibleAnim = shouldLoopAnim;

      if (needsDrawRef.current) {
        scheduleFrame();
      } else if (shouldLoopAnim && document.visibilityState === 'visible') {
        // Throttle open-loop pulse / X-Ray halo to ~15fps only while page is visible
        animTimerId = window.setTimeout(() => {
          animTimerId = null;
          if (!disposed && !prefersReducedMotion() && document.visibilityState === 'visible') {
            needsDrawRef.current = true;
            scheduleFrame();
          }
        }, ANIMATION_INTERVAL_MS);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        if (
          (lastFrameHadVisibleAnim && !prefersReducedMotion()) ||
          needsDrawRef.current ||
          morph3dRef.current !== null ||
          cameraAnim3dRef.current !== null ||
          orbitInertia3dRef.current !== null
        ) {
          needsDrawRef.current = true;
          scheduleFrame();
        }
      } else {
        clearAnimTimer();
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      }
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(wrap);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      disposed = true;
      scheduleDrawRef.current = () => {};
      clearAnimTimer();
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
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
      const curvePad = Math.abs(link.curveOffset) + bestDist;
      if (
        wx < Math.min(s.x, t.x) - curvePad ||
        wx > Math.max(s.x, t.x) + curvePad ||
        wy < Math.min(s.y, t.y) - curvePad ||
        wy > Math.max(s.y, t.y) + curvePad
      ) {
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

  const hitTest3D = (
    sx: number,
    sy: number,
    isTouch = false,
  ): { kind: 'node'; node: SimNode } | { kind: 'edge'; link: SimLink } | null => {
    const snap = projected3dRef.current;
    const nodePadPx = isTouch ? 14 : 5;
    const hitNodeId = hitTestNodes3D(sx, sy, snap.nodes, nodePadPx);
    if (hitNodeId) {
      const found = snap.nodes.find((n) => n.id === hitNodeId);
      if (found) return { kind: 'node', node: found.simNode };
    }
    const edgeThreshold = isTouch ? 16 : 8;
    const hitLinkId = hitTestPolylines3D(sx, sy, snap.links, edgeThreshold);
    if (hitLinkId) {
      const found = snap.links.find((l) => l.id === hitLinkId);
      if (found) return { kind: 'edge', link: found.simLink };
    }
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
    mode: 'none' | 'pan' | 'drag-node' | 'pinch' | 'orbit3d' | 'pan3d';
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
      pendingExternalFocusRef.current = null;
      inFlightExternalFocusRef.current = null;
      interrupted3DFocusRef.current = null;
      cameraAnim3dRef.current = null;
      orbitInertia3dRef.current = null;
      orbitSampleRef.current = null;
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

    if (dimensionModeRef.current === '3d') {
      inFlightExternalFocusRef.current = null;
      cameraAnim3dRef.current = null;
      orbitInertia3dRef.current = null;
      orbitSampleRef.current = { vyaw: 0, vpitch: 0, lastTime: performance.now() };
      const isPanGesture = e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey);
      pointerRef.current = {
        mode: isPanGesture ? 'pan3d' : 'orbit3d',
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
        pendingExternalFocusRef.current = null;
        interrupted3DFocusRef.current = null;
        userInteractedCameraRef.current = true;
        if (dimensionModeRef.current === '3d') {
          dismiss3dHint();
          const dx = midX - prev.lastMidX;
          const dy = midY - prev.lastMidY;
          let nextCam = panCamera3D(camera3dRef.current, dx, dy);
          nextCam = zoomCamera3D(nextCam, prev.lastDist / dist);
          camera3dRef.current = nextCam;
          requestDraw();
        } else {
          const cam = cameraRef.current;
          const scaleFactor = dist / prev.lastDist;
          const nextK = Math.max(0.25, Math.min(3.2, cam.k * scaleFactor));
          const ratio = nextK / cam.k;
          cameraRef.current = {
            x: midX - (prev.lastMidX - cam.x) * ratio,
            y: midY - (prev.lastMidY - cam.y) * ratio,
            k: nextK,
          };
          requestDraw();
        }
      }
      pinchRef.current = { lastMidX: midX, lastMidY: midY, lastDist: dist };
      return;
    }

    if ((p.mode === 'orbit3d' || p.mode === 'pan3d') && p.pointerId === e.pointerId) {
      const dx = sx - p.lastX;
      const dy = sy - p.lastY;
      const threshold = p.pointerType === 'touch' ? 6 : 4;
      if (!p.moved) {
        if (Math.hypot(sx - p.startX, sy - p.startY) <= threshold) {
          return;
        }
        p.moved = true;
        pendingExternalFocusRef.current = null;
        interrupted3DFocusRef.current = null;
        userInteractedCameraRef.current = true;
        dismiss3dHint();
      }
      if (p.mode === 'orbit3d') {
        camera3dRef.current = orbitCamera3D(camera3dRef.current, dx, dy);
        const now = performance.now();
        const prevSample = orbitSampleRef.current;
        const dt = prevSample ? Math.max(4, now - prevSample.lastTime) : 16;
        const instVyaw = clamp((-dx * ORBIT_SENSITIVITY_3D * 16.67) / dt, -0.14, 0.14);
        const instVpitch = clamp((dy * ORBIT_SENSITIVITY_3D * 16.67) / dt, -0.1, 0.1);
        orbitSampleRef.current = {
          vyaw: prevSample ? prevSample.vyaw * 0.45 + instVyaw * 0.55 : instVyaw,
          vpitch: prevSample ? prevSample.vpitch * 0.45 + instVpitch * 0.55 : instVpitch,
          lastTime: now,
        };
      } else {
        camera3dRef.current = panCamera3D(camera3dRef.current, dx, dy);
      }
      p.lastX = sx;
      p.lastY = sy;
      requestDraw();
      return;
    }

    if (p.mode === 'drag-node' && p.node && p.pointerId === e.pointerId) {
      const dragThreshold = p.pointerType === 'touch' ? 6 : 4;
      if (!p.moved) {
        if (Math.hypot(sx - p.startX, sy - p.startY) <= dragThreshold) {
          return;
        }
        p.moved = true;
        pendingExternalFocusRef.current = null;
        interrupted3DFocusRef.current = null;
      }
      cancelPrewarmRef.current?.();
      cancelPrewarmRef.current = null;
      const [wx, wy] = screenToWorld(sx, sy);
      p.node.fx = wx;
      p.node.fy = wy;
      p.node.x = wx;
      p.node.y = wy;
      posCacheRef.current.set(p.node.id, { x: wx, y: wy, fx: wx, fy: wy });
      simRef.current?.alphaMin(0.001).alphaTarget(0.18).restart();
      requestDraw();
      return;
    }

    if (p.mode === 'pan' && p.pointerId === e.pointerId) {
      const dx = sx - p.lastX;
      const dy = sy - p.lastY;
      const panThreshold = p.pointerType === 'touch' ? 6 : 4;
      if (Math.hypot(sx - p.startX, sy - p.startY) > panThreshold) {
        p.moved = true;
        pendingExternalFocusRef.current = null;
        interrupted3DFocusRef.current = null;
        userInteractedCameraRef.current = true;
      }
      cameraRef.current.x += dx;
      cameraRef.current.y += dy;
      p.lastX = sx;
      p.lastY = sy;
      requestDraw();
      return;
    }

    // Hover detection (skip touch to prevent sticky hover spotlight)
    if (e.pointerType === 'touch') return;
    const hit = dimensionModeRef.current === '3d' ? hitTest3D(sx, sy, false) : hitTest(sx, sy, false);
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
      orbitInertia3dRef.current = null;
      orbitSampleRef.current = null;
      if (activePointersRef.current.size >= 2) {
        initPinchFromActivePointers();
        return;
      }
      pinchRef.current = null;
      if (activePointersRef.current.size === 1) {
        const [remId, remPos] = Array.from(activePointersRef.current.entries())[0];
        pointerRef.current = {
          mode: dimensionModeRef.current === '3d' ? 'orbit3d' : 'pan',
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

    if (p.mode === 'orbit3d' || p.mode === 'pan3d') {
      setIsDraggingCanvas(false);
      const sample = orbitSampleRef.current;
      orbitSampleRef.current = null;
      if (!p.moved && p.mode === 'orbit3d') {
        const hit = hitTest3D(sx, sy, isTouch);
        if (hit?.kind === 'node') {
          selectFromCanvas({ kind: hit.node.nodeType, id: hit.node.id });
        } else if (hit?.kind === 'edge') {
          selectFromCanvas({ kind: 'edge', id: hit.link.id });
        } else {
          selectFromCanvas(null);
        }
      } else if (p.moved && p.mode === 'orbit3d' && sample && !prefersReducedMotion()) {
        const staleMs = performance.now() - sample.lastTime;
        if (staleMs < 85 && Math.hypot(sample.vyaw, sample.vpitch) > 0.0012) {
          orbitInertia3dRef.current = {
            vyaw: sample.vyaw,
            vpitch: sample.vpitch,
            lastTime: 0,
          };
          requestDraw();
        }
      }
      resetPointerState();
      return;
    }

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
        selectFromCanvas({ kind: p.node.nodeType, id: p.node.id });
      }
    } else if (p.mode === 'pan') {
      setIsDraggingCanvas(false);
      if (!p.moved) {
        const hit = hitTest(sx, sy, isTouch);
        if (hit?.kind === 'edge') {
          selectFromCanvas({ kind: 'edge', id: hit.link.id });
        } else if (!hit) {
          selectFromCanvas(null);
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
      orbitInertia3dRef.current = null;
      orbitSampleRef.current = null;
      if (activePointersRef.current.size >= 2) {
        initPinchFromActivePointers();
        return;
      }
      pinchRef.current = null;
      if (activePointersRef.current.size === 1) {
        const [remId, remPos] = Array.from(activePointersRef.current.entries())[0];
        pointerRef.current = {
          mode: dimensionModeRef.current === '3d' ? 'orbit3d' : 'pan',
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

    if (p.mode === 'orbit3d' || p.mode === 'pan3d') {
      orbitInertia3dRef.current = null;
      orbitSampleRef.current = null;
      setIsDraggingCanvas(false);
      resetPointerState();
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
      requestDraw();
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
    if (dimensionModeRef.current === '3d') {
      orbitInertia3dRef.current = null;
      const hit = hitTest3D(sx, sy, false);
      if (layout3dModeRef.current === 'orrery') {
        if (hit?.kind === 'node') {
          dismiss3dHint();
          setOrreryFocalNodeId(hit.node.id);
          selectFromCanvas({ kind: hit.node.nodeType, id: hit.node.id });
        } else if (orreryFocalNodeIdRef.current !== null) {
          dismiss3dHint();
          setOrreryFocalNodeId(null);
        } else {
          handleCameraPreset3D('reset');
        }
        return;
      }
      if (hit?.kind === 'node') {
        const pos =
          renderedPositions3dRef.current.get(hit.node.id) ??
          positions3dRef.current.get(hit.node.id);
        if (pos) {
          focusOn3DPoint(pos.x, pos.y, pos.z);
        }
        selectFromCanvas({ kind: hit.node.nodeType, id: hit.node.id });
      } else {
        handleCameraPreset3D('reset');
      }
      return;
    }
    const hit = hitTest(sx, sy);
    if (hit?.kind === 'node' && hit.node.x !== undefined && hit.node.y !== undefined) {
      focusOnWorldPoint(hit.node.x, hit.node.y, Math.max(cameraRef.current.k, 1.3));
      selectFromCanvas({ kind: hit.node.nodeType, id: hit.node.id });
    } else {
      fitToView();
    }
  };

  const handleWheel = (e: WheelEvent) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    pendingExternalFocusRef.current = null;
    inFlightExternalFocusRef.current = null;
    interrupted3DFocusRef.current = null;
    userInteractedCameraRef.current = true;
    if (dimensionModeRef.current === '3d') {
      cameraAnim3dRef.current = null;
      orbitInertia3dRef.current = null;
      dismiss3dHint();
      const factor = e.deltaY < 0 ? 0.89 : 1.12;
      camera3dRef.current = zoomCamera3D(camera3dRef.current, factor);
      requestDraw();
      return;
    }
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
    requestDraw();
  };

  const handleResetLayout = () => {
    pendingExternalFocusRef.current = null;
    inFlightExternalFocusRef.current = null;
    interrupted3DFocusRef.current = null;
    userInteractedCameraRef.current = false;
    posCacheRef.current.clear();
    clear3DRuntimeState();
    setOrreryFocalNodeId(null);
    hasPrewarmedRef.current = false;
    hasCenteredRef.current = false;
    for (const n of nodesRef.current) {
      n.fx = null;
      n.fy = null;
    }
    setLayoutVersion((v) => v + 1);
  };

  const isEmptyGraph = !graph || (graph.entities.size === 0 && graph.events.size === 0);
  const showViewModeBar =
    !isEmptyGraph && (viewMeta.totalGraphNodes > AUTO_FOCUS_THRESHOLD || viewMode !== 'auto');
  const showAllModePerfWarning =
    viewMeta.activeMode === 'all' && visibleNodes.length > ALL_VIEW_WARN_THRESHOLD;
  const activeFilterCount =
    (searchQuery.trim().length > 0 ? 1 : 0) +
    (!showEntities ? 1 : 0) +
    (!showEvents ? 1 : 0) +
    (!showInvalidEdges ? 1 : 0) +
    (edgeFilter !== 'all' ? 1 : 0) +
    (entityKindFilter !== 'all' ? 1 : 0) +
    (viewMode !== 'auto' ? 1 : 0);
  const hasActiveFilters = activeFilterCount > 0;

  const resetAllFilters = () => {
    setShowEntities(true);
    setShowEvents(true);
    setShowInvalidEdges(true);
    setEdgeFilter('all');
    setEntityKindFilter('all');
    setSearchQuery('');
    handleChangeViewMode('auto');
  };

  const VIEW_MODE_OPTIONS: Array<{
    id: Exclude<GraphViewMode, 'auto'>;
    label: string;
    title: string;
  }> = [
    {
      id: 'focused',
      label: '聚焦近40楼',
      title: '未闭合伏笔与近 40 楼',
    },
    {
      id: 'entities',
      label: '仅实体骨架',
      title: '仅实体及实体间关系',
    },
    {
      id: 'ego',
      label: '局部邻域',
      title: '选中节点的 1~2 跳邻域',
    },
    {
      id: 'all',
      label: '全部视图',
      title: '显示全部节点',
    },
  ];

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
        onContextMenu={(e) => {
          if (dimensionModeRef.current === '3d') {
            e.preventDefault();
          }
        }}
      />

      {/* Top-Left Compact Archival Legend & Collapsible Filter Popover (Desktop) + Mobile Capsule */}
      <div class="mg-atlas-top-left">
        <div class="mg-atlas-desktop-top-row">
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
              认知关系
            </span>
            <span class="mg-legend-item">
              <span class="mg-legend-dot" style={{ background: 'var(--mg-loop)' }} />
              未决伏笔
            </span>
            {covenantOverlay && (
              <span
                class="mg-legend-item"
                title="实线缔结 · 虚线习得 · 点线存疑"
              >
                <span class="mg-legend-covenant-line" />
                默契认知层 <strong class="mg-mono">{covenantLayerData.arcs.length}</strong>
              </span>
            )}
          </div>

          <button
            type="button"
            class={`mg-atlas-filter-trigger ${showFilters || hasActiveFilters ? 'mg-atlas-filter-trigger--active' : ''}`}
            aria-expanded={showFilters}
            onClick={() => setShowFilters((v) => !v)}
          >
            <Filter size={13} />
            <span>筛选</span>
            {activeFilterCount > 0 && (
              <span class="mg-atlas-filter-count mg-mono">{activeFilterCount}</span>
            )}
            {viewMeta.isAutoFocused && activeFilterCount === 0 && (
              <span class="mg-atlas-filter-focus-tag mg-mono">
                {visibleNodes.length}/{viewMeta.totalGraphNodes}
              </span>
            )}
          </button>
        </div>

        {/* Desktop Expandable Compact Filter Popover */}
        {showFilters && (
          <div class="mg-atlas-desktop-popover" role="region" aria-label="星图筛选与视图模式">
            <div class="mg-row-between">
              <div class="mg-row" style={{ gap: '6px' }}>
                <span class="mg-label">图谱筛选</span>
                {showViewModeBar && (
                  <span class="mg-badge mg-mono">
                    {visibleNodes.length}/{viewMeta.totalGraphNodes}
                  </span>
                )}
              </div>
              <div class="mg-row" style={{ gap: '4px' }}>
                {hasActiveFilters && (
                  <button
                    type="button"
                    class="mg-btn mg-btn--xs mg-btn--ghost"
                    onClick={resetAllFilters}
                  >
                    重置筛选
                  </button>
                )}
                <button
                  type="button"
                  class="mg-icon-btn mg-atlas-popover-close"
                  aria-label="收起筛选弹层"
                  onClick={() => setShowFilters(false)}
                >
                  <X size={13} />
                </button>
              </div>
            </div>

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

            <div class="mg-carto-row">
              {VIEW_MODE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  class={`mg-chip ${viewMeta.requestedMode === opt.id ? 'mg-chip--active' : ''}`}
                  title={opt.title}
                  onClick={() => handleChangeViewMode(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {viewMeta.egoFallback && (
              <span class="mg-atlas-view-warn">未选中节点，已自动回退聚焦视图</span>
            )}
            {showAllModePerfWarning && (
              <span class="mg-atlas-view-warn">
                节点较多（{visibleNodes.length}），建议切回聚焦或实体骨架
              </span>
            )}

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
                title="显示历史失效边"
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
                        ? '认知关系'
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

        {/* Mobile Top-Left Compact Search & Filter Pill + Popover (<= 768px) */}
        <div class="mg-atlas-mobile-filter-wrap">
          <div class="mg-atlas-mobile-top-row">
            <button
              type="button"
              class={`mg-atlas-mobile-pill ${mobileFilterOpen || hasActiveFilters ? 'mg-atlas-mobile-pill--active' : ''}`}
              aria-expanded={mobileFilterOpen}
              onClick={() => setMobileFilterOpen((v) => !v)}
            >
              <Filter size={13} />
              <span>筛选</span>
              {activeFilterCount > 0 ? (
                <span class="mg-atlas-filter-count mg-mono">{activeFilterCount}</span>
              ) : (
                <span class="mg-mono mg-atlas-mobile-pill-stat">
                  {stats.entities + stats.events}
                </span>
              )}
            </button>

            {dimensionMode === '2d' && !mobileFilterOpen && prismActorCandidates.length > 0 && (
              <ActorLensMenu
                value={prismActorId}
                candidates={prismActorCandidates}
                theme={theme}
                align="left"
                mobile
                onChange={(val) => setPrismActorId(val)}
              />
            )}

            {dimensionMode === '3d' && !mobileFilterOpen && (
              <div
                class="mg-3d-submode mg-atlas-3d-mobile-pill"
                role="group"
                aria-label="3D 空间布局模式"
                title={HINT_3D_BY_MODE[layout3dMode]}
              >
                <button
                  type="button"
                  class={`mg-3d-submode-btn ${layout3dMode === 'loom' ? 'mg-3d-submode-btn--active' : ''}`}
                  aria-pressed={layout3dMode === 'loom'}
                  title="沿时光螺旋展开人物织线与跨章因果弧"
                  onClick={() => handleChangeLayout3dMode('loom')}
                >
                  <Dna size={11} />
                  时光织机
                </button>
                <button
                  type="button"
                  class={`mg-3d-submode-btn ${layout3dMode === 'orrery' ? 'mg-3d-submode-btn--active' : ''}`}
                  aria-pressed={layout3dMode === 'orrery'}
                  title="三维星壳宇宙；双击任意节点设为星核"
                  onClick={() => handleChangeLayout3dMode('orrery')}
                >
                  <Orbit size={11} />
                  浑天星盘
                </button>
                <button
                  type="button"
                  class={`mg-3d-submode-btn ${layout3dMode === 'prism' ? 'mg-3d-submode-btn--active' : ''}`}
                  aria-pressed={layout3dMode === 'prism'}
                  title="按客观真相、实体舞台与暗流心智三层剖视"
                  onClick={() => handleChangeLayout3dMode('prism')}
                >
                  <Pyramid size={11} />
                  认知棱镜
                </button>
              </div>
            )}
          </div>

          {dimensionMode === '3d' && !mobileFilterOpen && layout3dMode === 'orrery' && orreryFocalNode && (
            <div class="mg-3d-context-pill mg-3d-context-pill--mobile">
              <span class="mg-3d-context-label">
                星核：{truncateText(orreryFocalNode.label, 12)}
              </span>
              <button
                type="button"
                class="mg-3d-context-clear"
                title="恢复全局星盘"
                aria-label="恢复全局星盘"
                onClick={() => setOrreryFocalNodeId(null)}
              >
                <X size={11} />
              </button>
            </div>
          )}

          {dimensionMode === '3d' && !mobileFilterOpen && layout3dMode === 'prism' && (
            <ActorLensMenu
              value={prismActorId}
              candidates={prismActorCandidates}
              theme={theme}
              align="left"
              mobile
              title="切换角色视角，分离其已知明面与盲区认知差"
              onChange={(val) => {
                dismiss3dHint();
                setPrismActorId(val);
              }}
            />
          )}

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
                {VIEW_MODE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    class={`mg-chip ${viewMeta.requestedMode === opt.id ? 'mg-chip--active' : ''}`}
                    title={opt.title}
                    onClick={() => handleChangeViewMode(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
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
                          ? '认知关系'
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

              <div class="mg-edge-legend mg-edge-legend--mobile" aria-label="画布连线图例">
                <span class="mg-edge-legend-item">
                  <span class="mg-edge-swatch mg-edge-swatch--solid" aria-hidden="true" />
                  实线：状态 / 因果 / 知情
                </span>
                <span class="mg-edge-legend-item">
                  <span class="mg-edge-swatch mg-edge-swatch--tom" aria-hidden="true" />
                  紫虚线：认知差
                </span>
                <span class="mg-edge-legend-item">
                  <span class="mg-edge-swatch mg-edge-swatch--part" aria-hidden="true" />
                  灰点线：事件参与
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Top-Right 2D/3D Mode Toggle & Recall X-Ray Overlay Toggle (Desktop) */}
      <div class="mg-atlas-top-right">
        <div class="mg-atlas-top-right-row">
          <div class="mg-dim-toggle" role="group" aria-label="视图维度切换">
            <button
              type="button"
              class={`mg-dim-btn ${dimensionMode === '2d' ? 'mg-dim-btn--active' : ''}`}
              aria-pressed={dimensionMode === '2d'}
              onClick={() => handleChangeDimensionMode('2d')}
            >
              2D
            </button>
            <button
              type="button"
              class={`mg-dim-btn ${dimensionMode === '3d' ? 'mg-dim-btn--active' : ''}`}
              aria-pressed={dimensionMode === '3d'}
              onClick={() => handleChangeDimensionMode('3d')}
            >
              3D
            </button>
          </div>

          <button
            type="button"
            class={`mg-btn mg-btn--sm ${covenantOverlay ? 'mg-btn--covenant' : ''}`}
            disabled={activeCovenantCount === 0 && !covenantOverlay}
            aria-pressed={covenantOverlay}
            title={
              activeCovenantCount > 0 ? '叠加私人默契弧线' : '暂无私人默契'
            }
            onClick={() => setCovenantOverlay((v) => !v)}
          >
            <KeyRound size={14} />
            默契与认知层{covenantOverlay ? ' · 已开启' : ''}
          </button>

          <button
            type="button"
            class={`mg-btn mg-btn--sm ${xrayOverlay ? 'mg-btn--xray' : ''}`}
            disabled={!lastRecall}
            title={lastRecall ? '高亮上次召回路径' : '暂无召回快照'}
            onClick={onToggleXray}
          >
            <Zap size={14} />
            召回 X 光{xrayOverlay ? ' · 已开启' : ''}
          </button>
        </div>

        {dimensionMode === '2d' && prismActorCandidates.length > 0 && (
          <div class="mg-3d-context-row">
            <ActorLensMenu
              value={prismActorId}
              candidates={prismActorCandidates}
              theme={theme}
              align="right"
              onChange={(val) => setPrismActorId(val)}
            />
          </div>
        )}

        {dimensionMode === '3d' && (
          <>
            <div
              class="mg-atlas-3d-bar"
              role="region"
              aria-label="3D 空间布局与视角控制"
              title={HINT_3D_BY_MODE[layout3dMode]}
            >
              <div class="mg-3d-submode" role="group" aria-label="3D 布局模式">
                <button
                  type="button"
                  class={`mg-3d-submode-btn ${layout3dMode === 'loom' ? 'mg-3d-submode-btn--active' : ''}`}
                  aria-pressed={layout3dMode === 'loom'}
                  title="沿时光螺旋展开人物织线与跨章因果弧"
                  onClick={() => handleChangeLayout3dMode('loom')}
                >
                  <Dna size={12} />
                  时光织机
                </button>
                <button
                  type="button"
                  class={`mg-3d-submode-btn ${layout3dMode === 'orrery' ? 'mg-3d-submode-btn--active' : ''}`}
                  aria-pressed={layout3dMode === 'orrery'}
                  title="三维星壳宇宙；双击任意节点设为星核"
                  onClick={() => handleChangeLayout3dMode('orrery')}
                >
                  <Orbit size={12} />
                  浑天星盘
                </button>
                <button
                  type="button"
                  class={`mg-3d-submode-btn ${layout3dMode === 'prism' ? 'mg-3d-submode-btn--active' : ''}`}
                  aria-pressed={layout3dMode === 'prism'}
                  title="按客观真相、实体舞台与暗流心智三层剖视"
                  onClick={() => handleChangeLayout3dMode('prism')}
                >
                  <Pyramid size={12} />
                  认知棱镜
                </button>
              </div>

              <div class="mg-3d-bar-sep" aria-hidden="true" />

              <div class="mg-3d-presets" role="group" aria-label="3D 快捷机位">
                <button
                  type="button"
                  class="mg-3d-preset-btn"
                  title="全景视角"
                  onClick={() => handleCameraPreset3D('overview')}
                >
                  全景
                </button>
                <button
                  type="button"
                  class="mg-3d-preset-btn"
                  title="俯视平面"
                  onClick={() => handleCameraPreset3D('top')}
                >
                  俯视
                </button>
                <button
                  type="button"
                  class="mg-3d-preset-btn"
                  title="侧剖面视角"
                  onClick={() => handleCameraPreset3D('side')}
                >
                  侧视
                </button>
                <button
                  type="button"
                  class="mg-3d-reset-btn"
                  title="重置 3D 视角并居中适配"
                  aria-label="重置 3D 视角并居中适配"
                  onClick={() => handleCameraPreset3D('reset')}
                >
                  <Crosshair size={12} />
                </button>
              </div>
            </div>

            {layout3dMode === 'orrery' && orreryFocalNode && (
              <div class="mg-3d-context-row">
                <div class="mg-3d-context-pill">
                  <span class="mg-3d-context-label">
                    星核：{truncateText(orreryFocalNode.label, 14)}
                  </span>
                  <button
                    type="button"
                    class="mg-3d-context-clear"
                    title="恢复全局星盘"
                    aria-label="恢复全局星盘"
                    onClick={() => setOrreryFocalNodeId(null)}
                  >
                    <X size={11} />
                  </button>
                </div>
              </div>
            )}

            {layout3dMode === 'prism' && (
              <div class="mg-3d-context-row">
                <ActorLensMenu
                  value={prismActorId}
                  candidates={prismActorCandidates}
                  theme={theme}
                  align="right"
                  title="切换角色视角，分离其已知明面与盲区认知差"
                  onChange={(val) => {
                    dismiss3dHint();
                    setPrismActorId(val);
                  }}
                />
              </div>
            )}

            {show3dHint && (
              <div class="mg-atlas-3d-hint">{HINT_3D_BY_MODE[layout3dMode]}</div>
            )}
          </>
        )}
      </div>

      {/* Top-Right Compact Vertical Micro-Capsule Rail (Mobile <= 768px) */}
      <div class="mg-atlas-mobile-rail" aria-label="星图快捷缩放与透视工具">
        <div class="mg-mobile-dim-toggle" role="group" aria-label="视图维度切换">
          <button
            type="button"
            class={`mg-mobile-rail-dim-btn ${dimensionMode === '2d' ? 'mg-mobile-rail-dim-btn--active' : ''}`}
            aria-pressed={dimensionMode === '2d'}
            aria-label="切换至 2D 星图"
            onClick={() => handleChangeDimensionMode('2d')}
          >
            2D
          </button>
          <button
            type="button"
            class={`mg-mobile-rail-dim-btn ${dimensionMode === '3d' ? 'mg-mobile-rail-dim-btn--active' : ''}`}
            aria-pressed={dimensionMode === '3d'}
            aria-label="切换至 3D 星图"
            onClick={() => handleChangeDimensionMode('3d')}
          >
            3D
          </button>
        </div>
        <div class="mg-mobile-rail-sep" />
        <button
          type="button"
          class={`mg-mobile-rail-btn ${covenantOverlay ? 'mg-mobile-rail-btn--covenant' : ''}`}
          disabled={activeCovenantCount === 0 && !covenantOverlay}
          title={
            activeCovenantCount > 0 ? '切换默契认知层' : '暂无私人默契'
          }
          aria-label="切换默契与认知层"
          onClick={() => setCovenantOverlay((v) => !v)}
        >
          <KeyRound size={15} />
        </button>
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
          title={dimensionMode === '3d' ? '重置 3D 视角' : '居中适配'}
          aria-label={dimensionMode === '3d' ? '重置 3D 视角并居中适配' : '居中适配全部节点'}
          onClick={() => fitToView()}
        >
          <Crosshair size={15} />
        </button>
      </div>

      {/* Bottom-Left Compact Canvas Fit & Relayout Controls + Edge Line Legend (Desktop) */}
      <div class="mg-carto-bar">
        <div class="mg-carto-panel mg-carto-panel--compact mg-carto-toolbar">
          <div class="mg-row" style={{ gap: '6px' }}>
            <button
              type="button"
              class="mg-icon-btn"
              title={dimensionMode === '3d' ? '重置 3D 视角' : '居中适配'}
              onClick={() => fitToView()}
            >
              <Crosshair size={14} />
            </button>
            <button
              type="button"
              class="mg-icon-btn"
              title="重排布局"
              onClick={handleResetLayout}
            >
              <RotateCcw size={14} />
            </button>
          </div>
          <div class="mg-edge-legend-sep" aria-hidden="true" />
          <div class="mg-edge-legend" aria-label="画布连线图例">
            <span class="mg-edge-legend-item">
              <span class="mg-edge-swatch mg-edge-swatch--solid" aria-hidden="true" />
              实线：状态 / 因果 / 知情
            </span>
            <span class="mg-edge-legend-item">
              <span class="mg-edge-swatch mg-edge-swatch--tom" aria-hidden="true" />
              紫虚线：认知差
            </span>
            <span class="mg-edge-legend-item">
              <span class="mg-edge-swatch mg-edge-swatch--part" aria-hidden="true" />
              灰点线：事件参与
            </span>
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
            <h3 class="mg-empty-title">暂无记忆数据</h3>
            <p class="mg-empty-desc">
              {!hasExtractPreset
                ? '请先配置模型渠道'
                : !hasChronicleFloors
                  ? '请先打开对话'
                  : canExtractPrevious
                    ? '点击下方开始抽取'
                    : '暂无可抽取的上楼层'}
            </p>
            <div class="mg-empty-actions">
              {!hasExtractPreset ? (
                <button
                  type="button"
                  class="mg-btn mg-btn--accent"
                  onClick={onGoConfigure}
                >
                  <Settings size={14} />
                  配置模型渠道
                </button>
              ) : (
                <button
                  type="button"
                  class="mg-btn mg-btn--accent"
                  disabled={!canExtractPrevious || isExtracting}
                  onClick={onExtractPrevious}
                >
                  <Sparkles size={14} />
                  {isExtracting ? '抽取中…' : '开始抽取'}
                </button>
              )}
              <button
                type="button"
                class="mg-btn"
                onClick={onGoRules ?? onGoConfigure}
              >
                查看记忆规则
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Subtle Empty Filter Feedback when graph exists but filter hid everything */}
      {!isEmptyGraph && visibleNodes.length === 0 && (
        <div class="mg-empty-folio">
          <div class="mg-empty-card" style={{ maxWidth: '360px', padding: '20px 22px' }}>
            <h4 class="mg-empty-title" style={{ fontSize: '15.5px', marginBottom: '12px' }}>
              无匹配节点
            </h4>
            <button
              type="button"
              class="mg-btn mg-btn--sm"
              onClick={resetAllFilters}
            >
              清空筛选条件
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

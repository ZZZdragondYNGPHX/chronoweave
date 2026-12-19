import type { Assertion } from '../../types/cognitive';
import type { EdgeKind, EntityKind, EventModality, GraphEdge, ProjectedGraph } from '../../types/graph';
import {
  canReplayWorld,
  compareWorldVsActorBeliefs,
  projectActorView,
  type WorldSnapshot,
} from '../../core/cognitive/worldModel';
import { sliceProjectedGraphAsOfFloor } from '../../core/temporal';

export type Graph3DLayoutMode = 'loom' | 'orrery' | 'prism';
export type CameraPreset3D = 'overview' | 'top' | 'side';
export type EpistemicPrismTier = 'canon' | 'stage' | 'subtext';
export type ActorEpistemicStatus =
  | 'self'
  | 'known'
  | 'misbelieved'
  | 'concealed'
  | 'unaware'
  | 'neutral';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Camera3D {
  yaw: number;
  pitch: number;
  distance: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  fov: number;
}

export interface Viewport2D {
  width: number;
  height: number;
}

export interface Node3DInput {
  id: string;
  nodeType: 'entity' | 'event';
  entityKind?: EntityKind;
  modality?: EventModality;
  radius: number;
  floorMin: number;
  floorMax: number;
  degree: number;
  salience?: number;
  hasOpenLoop?: boolean;
  locked?: boolean;
  actorIds?: readonly string[];
  targetIds?: readonly string[];
  priority?: number;
}

export interface Link3DInput {
  id: string;
  sourceId: string;
  targetId: string;
  edgeKind?: EdgeKind;
  isParticipation?: boolean;
  isInvalid?: boolean;
  isTomGap?: boolean;
  curveOffset?: number;
}

export interface ChapterStratumInput {
  id: string;
  title: string;
  floorStart: number;
  floorEnd: number;
  storyTimeSpan?: string;
}

export interface ProjectedPoint3D {
  sx: number;
  sy: number;
  depth: number;
  scale: number;
  visible: boolean;
  depthAlpha: number;
}

export interface ProjectedNode3D extends ProjectedPoint3D {
  id: string;
}

export interface LabelCandidate3D {
  id: string;
  sx: number;
  sy: number;
  width: number;
  height: number;
  depth: number;
  priority: number;
  alwaysShow?: boolean;
}

export interface EntityWorldline3D {
  entityId: string;
  entityKind?: EntityKind;
  points: Vec3[];
}

export interface LoomChapterArc {
  id: string;
  title: string;
  floorStart: number;
  floorEnd: number;
  storyTimeSpan?: string;
  arcPoints: Vec3[];
  anchor: Vec3;
}

export interface LoomMilestone {
  floor: number;
  label: string;
  anchor: Vec3;
}

export interface LoomOpenLoopThread {
  eventId: string;
  resolvedByEventId?: string;
  points: Vec3[];
}

export interface LoomLayoutOptions {
  verticalSpan?: number;
  helixRadius?: number;
  entityOrbitRadius?: number;
}

export interface LoomLayoutResult {
  positions: Map<string, Vec3>;
  worldlines: EntityWorldline3D[];
  spinePoints: Vec3[];
  chapterArcs: LoomChapterArc[];
  milestones: LoomMilestone[];
  openLoopThreads: LoomOpenLoopThread[];
  baseY: number;
  topY: number;
  pedestalRadius: number;
  minFloor: number;
  maxFloor: number;
}

export interface OrreryTick3D {
  inner: Vec3;
  outer: Vec3;
  major: boolean;
  label?: string;
}

export interface OrreryRing3D {
  id: string;
  name: string;
  tiltX: number;
  tiltZ: number;
  radius: number;
  points: Vec3[];
  ticks: OrreryTick3D[];
}

export interface OrreryLayoutOptions {
  focalNodeId?: string | null;
  prevPositions?: ReadonlyMap<string, Vec3>;
  iterations?: number;
}

export interface OrreryLayoutResult {
  positions: Map<string, Vec3>;
  shellRadii: {
    core: number;
    mid: number;
    outer: number;
    ecliptic: number;
  };
  rings: OrreryRing3D[];
  focalNodeId: string | null;
  eclipticNodeIds: Set<string>;
}

export interface EpistemicRift3D {
  eventId: string;
  actorId: string;
  kind: 'misbelieved' | 'concealed' | 'stale';
  truthEventId?: string;
}

export interface ActorEpistemicResolution {
  actorId: string | null;
  tierById: Map<string, EpistemicPrismTier>;
  statusById: Map<string, ActorEpistemicStatus>;
  rifts: EpistemicRift3D[];
}

export interface PrismTierPlane3D {
  tier: EpistemicPrismTier;
  y: number;
  width: number;
  depth: number;
  corners: [Vec3, Vec3, Vec3, Vec3];
}

export interface PrismPlumbLine3D {
  eventId: string;
  tier: 'canon' | 'subtext';
  from: Vec3;
  to: Vec3;
}

export interface PrismLayoutOptions {
  canonY?: number;
  stageY?: number;
  subtextY?: number;
  iterations?: number;
}

export interface PrismLayoutResult {
  positions: Map<string, Vec3>;
  tiers: PrismTierPlane3D[];
  plumbLines: PrismPlumbLine3D[];
  nodeTierById: Map<string, EpistemicPrismTier>;
  epistemicById: Map<string, ActorEpistemicStatus>;
  rifts: EpistemicRift3D[];
}

export interface BuildCurve3DOptions {
  curveOffset?: number;
  isCovenant?: boolean;
  isCrossTier?: boolean;
  center?: Vec3;
  segments?: number;
}

export interface CausalityHighlight3D {
  upstreamNodes: Set<string>;
  downstreamNodes: Set<string>;
  causalEdges: Set<string>;
}

export interface ProjectedPolylineLink3D {
  id: string;
  points: ReadonlyArray<{ sx: number; sy: number; depth: number; visible?: boolean }>;
  depth: number;
  isParticipation?: boolean;
}

const MAX_PITCH = 1.42;
const ORBIT_SENSITIVITY = 0.0065;
const DEFAULT_MIN_DIST = 160;
const DEFAULT_MAX_DIST = 3400;
const NEAR_CLIP = 40;
const MIN_DEPTH_ALPHA = 0.28;
const DEFAULT_FOV = 680;
const DEFAULT_MAX_LABELS = 48;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const EXACT_PAIRWISE_LIMIT = 72;
const ORRERY_DEFAULT_ITERATIONS = 28;
const PRISM_DEFAULT_ITERATIONS = 28;
const PRISM_CANON_Y = 128;
const PRISM_STAGE_Y = 0;
const PRISM_SUBTEXT_Y = -128;

const ENTITY_KIND_ORDER: Record<EntityKind, number> = {
  character: 0,
  faction: 1,
  location: 2,
  item: 3,
  concept: 4,
};

const CAUSAL_EDGE_KINDS = new Set<EdgeKind>([
  'CAUSES',
  'ENABLES',
  'FULFILLS',
  'CONTRADICTS',
]);

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hashUnit(id: string, salt = 0): number {
  let h = hashId(id) ^ Math.imul(salt + 1, 2654435761);
  h = Math.imul(h ^ (h >>> 16), 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function wrapAngleDelta(delta: number): number {
  const twoPi = Math.PI * 2;
  let wrapped = (delta + Math.PI) % twoPi;
  if (wrapped < 0) wrapped += twoPi;
  return wrapped - Math.PI;
}

function entityKindOrder(kind?: EntityKind): number {
  return kind !== undefined ? ENTITY_KIND_ORDER[kind] : 5;
}

function dist3D(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function normalize3D(v: Vec3, fallback: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len <= 1e-8) return { ...fallback };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function cross3D(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function rotateXZ(v: Vec3, tiltX: number, tiltZ: number): Vec3 {
  const cosX = Math.cos(tiltX);
  const sinX = Math.sin(tiltX);
  const y1 = v.y * cosX - v.z * sinX;
  const z1 = v.y * sinX + v.z * cosX;

  const cosZ = Math.cos(tiltZ);
  const sinZ = Math.sin(tiltZ);
  return {
    x: v.x * cosZ - y1 * sinZ,
    y: v.x * sinZ + y1 * cosZ,
    z: z1,
  };
}

function computeDepthAlpha(depth: number, camDistance: number): number {
  const rel = (depth - camDistance) / Math.max(camDistance, 1);
  const t = clamp((rel + 0.35) / 1.35, 0, 1);
  return 1 - t * (1 - MIN_DEPTH_ALPHA);
}

function sampleCatmullRom3D(knots: ReadonlyArray<Vec3>, segmentsPerSpan = 6): Vec3[] {
  const count = knots.length;
  if (count === 0) return [];
  if (count === 1) return [{ ...knots[0] }];

  const steps = Math.max(1, Math.floor(segmentsPerSpan));
  const out: Vec3[] = [];
  for (let i = 0; i < count - 1; i += 1) {
    const p0 = knots[Math.max(0, i - 1)];
    const p1 = knots[i];
    const p2 = knots[i + 1];
    const p3 = knots[Math.min(count - 1, i + 2)];

    out.push({ ...p1 });
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      out.push({
        x:
          0.5 *
          (2 * p1.x +
            (-p0.x + p2.x) * t +
            (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
            (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
        y:
          0.5 *
          (2 * p1.y +
            (-p0.y + p2.y) * t +
            (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
            (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
        z:
          0.5 *
          (2 * p1.z +
            (-p0.z + p2.z) * t +
            (2 * p0.z - 5 * p1.z + 4 * p2.z - p3.z) * t2 +
            (-p0.z + 3 * p1.z - 3 * p2.z + p3.z) * t3),
      });
    }
  }
  out.push({ ...knots[count - 1] });
  return out;
}

function getCameraBasis(cam: Pick<Camera3D, 'yaw' | 'pitch'>): {
  right: Vec3;
  up: Vec3;
  back: Vec3;
} {
  const cosY = Math.cos(cam.yaw);
  const sinY = Math.sin(cam.yaw);
  const cosP = Math.cos(cam.pitch);
  const sinP = Math.sin(cam.pitch);
  return {
    right: { x: cosY, y: 0, z: -sinY },
    up: { x: -sinP * sinY, y: cosP, z: -sinP * cosY },
    back: { x: cosP * sinY, y: sinP, z: cosP * cosY },
  };
}

export function getPresetCameraAngles(
  mode: Graph3DLayoutMode,
  preset: CameraPreset3D,
): { yaw: number; pitch: number } {
  if (preset === 'top') {
    return { yaw: 0, pitch: 1.38 };
  }
  if (preset === 'side') {
    if (mode === 'prism') return { yaw: 0.35, pitch: 0.05 };
    if (mode === 'orrery') return { yaw: 0, pitch: 0.08 };
    return { yaw: 0.15, pitch: 0.04 };
  }
  if (mode === 'orrery') return { yaw: 0.52, pitch: 0.34 };
  if (mode === 'prism') return { yaw: 0.58, pitch: 0.36 };
  return { yaw: 0.42, pitch: 0.28 };
}

export function createDefaultCamera3D(mode: Graph3DLayoutMode = 'loom'): Camera3D {
  const { yaw, pitch } = getPresetCameraAngles(mode, 'overview');
  return {
    yaw,
    pitch,
    distance: mode === 'orrery' ? 860 : mode === 'prism' ? 840 : 820,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    fov: DEFAULT_FOV,
  };
}

export function orbitCamera3D(cam: Camera3D, deltaX: number, deltaY: number): Camera3D {
  return {
    ...cam,
    yaw: cam.yaw - deltaX * ORBIT_SENSITIVITY,
    pitch: clamp(cam.pitch + deltaY * ORBIT_SENSITIVITY, -MAX_PITCH, MAX_PITCH),
  };
}

export function panCamera3D(cam: Camera3D, deltaX: number, deltaY: number): Camera3D {
  const { right, up } = getCameraBasis(cam);
  const worldPerPx = cam.distance / Math.max(cam.fov, 1);
  return {
    ...cam,
    targetX: cam.targetX + (-deltaX * right.x + deltaY * up.x) * worldPerPx,
    targetY: cam.targetY + (-deltaX * right.y + deltaY * up.y) * worldPerPx,
    targetZ: cam.targetZ + (-deltaX * right.z + deltaY * up.z) * worldPerPx,
  };
}

export function zoomCamera3D(
  cam: Camera3D,
  factor: number,
  minDist = DEFAULT_MIN_DIST,
  maxDist?: number,
): Camera3D {
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const effectiveMax = maxDist ?? Math.max(DEFAULT_MAX_DIST, cam.distance * 1.5);
  return {
    ...cam,
    distance: clamp(cam.distance * safeFactor, minDist, effectiveMax),
  };
}

export function fitCamera3D(
  points: ReadonlyArray<Vec3>,
  viewport: Viewport2D,
  cam?: Camera3D,
  marginRatio = 0.11,
): Camera3D {
  const base = cam ? { ...cam } : createDefaultCamera3D();
  if (points.length === 0) return base;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }

  const targetX = (minX + maxX) * 0.5;
  const targetY = (minY + maxY) * 0.5;
  const targetZ = (minZ + maxZ) * 0.5;

  const safeMargin = clamp(marginRatio, 0.04, 0.35);
  const safeW = Math.max(viewport.width, 120);
  const safeH = Math.max(viewport.height, 120);
  const halfW = safeW * (0.5 - safeMargin);
  const halfH = safeH * (0.5 - safeMargin);
  const { right, up, back } = getCameraBasis(base);

  const pointPad = 18;
  let requiredDist = DEFAULT_MIN_DIST;
  let maxRadius = 0;

  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const dx = p.x - targetX;
    const dy = p.y - targetY;
    const dz = p.z - targetZ;
    const r = Math.hypot(dx, dy, dz);
    if (r > maxRadius) maxRadius = r;

    const cx = dx * right.x + dy * right.y + dz * right.z;
    const cy = dx * up.x + dy * up.y + dz * up.z;
    const dBack = dx * back.x + dy * back.y + dz * back.z;

    const distX = dBack + ((Math.abs(cx) + pointPad) * base.fov) / halfW;
    const distY = dBack + ((Math.abs(cy) + pointPad) * base.fov) / halfH;
    const distNear = dBack + NEAR_CLIP + 40;
    if (distX > requiredDist) requiredDist = distX;
    if (distY > requiredDist) requiredDist = distY;
    if (distNear > requiredDist) requiredDist = distNear;
  }

  if (maxRadius < 80) {
    const minHalf = Math.min(halfW, halfH);
    const minCloudDist = 80 * (1 + base.fov / minHalf);
    if (minCloudDist > requiredDist) requiredDist = minCloudDist;
  }

  return {
    ...base,
    targetX,
    targetY,
    targetZ,
    distance: requiredDist,
  };
}

export function projectPoint3D(
  x: number,
  y: number,
  z: number,
  cam: Camera3D,
  viewport: Viewport2D,
): ProjectedPoint3D {
  const dx = x - cam.targetX;
  const dy = y - cam.targetY;
  const dz = z - cam.targetZ;

  const cosY = Math.cos(cam.yaw);
  const sinY = Math.sin(cam.yaw);
  const cosP = Math.cos(cam.pitch);
  const sinP = Math.sin(cam.pitch);

  const cx = dx * cosY - dz * sinY;
  const z1 = dx * sinY + dz * cosY;
  const cy = dy * cosP - z1 * sinP;
  const cz = cam.distance - (dy * sinP + z1 * cosP);
  const depthAlpha = computeDepthAlpha(cz, cam.distance);

  if (cz <= NEAR_CLIP) {
    return {
      sx: viewport.width * 0.5,
      sy: viewport.height * 0.5,
      depth: cz,
      scale: 0,
      visible: false,
      depthAlpha,
    };
  }

  const scale = cam.fov / cz;
  return {
    sx: viewport.width * 0.5 + cx * scale,
    sy: viewport.height * 0.5 - cy * scale,
    depth: cz,
    scale,
    visible: true,
    depthAlpha,
  };
}

export function lerpCamera3D(from: Camera3D, to: Camera3D, t: number): Camera3D {
  const u = clamp(t, 0, 1);
  return {
    yaw: from.yaw + wrapAngleDelta(to.yaw - from.yaw) * u,
    pitch: clamp(from.pitch + (to.pitch - from.pitch) * u, -MAX_PITCH, MAX_PITCH),
    distance: from.distance + (to.distance - from.distance) * u,
    targetX: from.targetX + (to.targetX - from.targetX) * u,
    targetY: from.targetY + (to.targetY - from.targetY) * u,
    targetZ: from.targetZ + (to.targetZ - from.targetZ) * u,
    fov: from.fov + (to.fov - from.fov) * u,
  };
}

export function lerpPositions3D(
  fromMap: ReadonlyMap<string, Vec3>,
  toMap: ReadonlyMap<string, Vec3>,
  t: number,
): Map<string, Vec3> {
  const u = clamp(t, 0, 1);
  const out = new Map<string, Vec3>();
  for (const [id, to] of toMap) {
    const from = fromMap.get(id);
    if (from) {
      out.set(id, {
        x: from.x + (to.x - from.x) * u,
        y: from.y + (to.y - from.y) * u,
        z: from.z + (to.z - from.z) * u,
      });
    } else {
      out.set(id, { ...to });
    }
  }
  return out;
}

export function computeLoomLayout(
  nodes: ReadonlyArray<Node3DInput>,
  links: ReadonlyArray<Link3DInput>,
  chapters?: ReadonlyArray<ChapterStratumInput>,
  options: LoomLayoutOptions = {},
): LoomLayoutResult {
  const positions = new Map<string, Vec3>();
  const validChapters = (chapters ?? [])
    .filter(
      (ch) =>
        Number.isFinite(ch.floorStart) &&
        Number.isFinite(ch.floorEnd) &&
        ch.floorEnd >= ch.floorStart,
    )
    .sort(
      (a, b) =>
        a.floorStart - b.floorStart || a.floorEnd - b.floorEnd || a.id.localeCompare(b.id),
    );

  let minFloor = Infinity;
  let maxFloor = -Infinity;
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    const lo = Math.min(n.floorMin, n.floorMax);
    const hi = Math.max(n.floorMin, n.floorMax);
    if (Number.isFinite(lo) && lo < minFloor) minFloor = lo;
    if (Number.isFinite(hi) && hi > maxFloor) maxFloor = hi;
  }
  if (!Number.isFinite(minFloor) || !Number.isFinite(maxFloor)) {
    for (let i = 0; i < validChapters.length; i += 1) {
      const ch = validChapters[i];
      if (ch.floorStart < minFloor) minFloor = ch.floorStart;
      if (ch.floorEnd > maxFloor) maxFloor = ch.floorEnd;
    }
  }
  if (!Number.isFinite(minFloor) || !Number.isFinite(maxFloor)) {
    minFloor = 0;
    maxFloor = 0;
  }

  const floorRange = maxFloor - minFloor;
  const helixRadius =
    options.helixRadius ?? clamp(95 + Math.sqrt(nodes.length) * 6, 95, 165);
  const entityOrbitRadius = options.entityOrbitRadius ?? helixRadius + 95;
  const pedestalRadius = entityOrbitRadius + 44;

  if (nodes.length === 0) {
    return {
      positions,
      worldlines: [],
      spinePoints: [],
      chapterArcs: [],
      milestones: [],
      openLoopThreads: [],
      baseY: 0,
      topY: 0,
      pedestalRadius,
      minFloor,
      maxFloor,
    };
  }

  const verticalSpan =
    floorRange > 0
      ? options.verticalSpan ?? clamp(220 + floorRange * 16, 220, 560)
      : 0;
  const baseY = floorRange > 0 ? -verticalSpan * 0.5 : -24;
  const topY = floorRange > 0 ? verticalSpan * 0.5 : 24;

  const floorToU = (floor: number): number =>
    floorRange > 0 ? clamp((floor - minFloor) / floorRange, 0, 1) : 0.5;
  const floorToY = (floor: number): number =>
    floorRange > 0 ? baseY + ((floor - minFloor) / floorRange) * verticalSpan : 0;

  const baseAngle = -Math.PI * 0.65;
  const totalAngle =
    floorRange > 0 ? clamp(1.15 + floorRange * 0.08, 1.15, 3.25) * Math.PI * 2 : Math.PI * 1.3;

  const helixPointAt = (
    u: number,
    radiusOffset = 0,
    angleOffset = 0,
    yOverride?: number,
  ): Vec3 => {
    const theta = baseAngle + u * totalAngle + angleOffset;
    const r = Math.max(24, helixRadius + radiusOffset);
    const y = yOverride ?? (floorRange > 0 ? baseY + u * verticalSpan : 0);
    return {
      x: Math.cos(theta) * r,
      y,
      z: Math.sin(theta) * r,
    };
  };

  const spineSamples = clamp(Math.ceil(floorRange * 4) + 24, 28, 140);
  const spinePoints: Vec3[] = [];
  for (let i = 0; i <= spineSamples; i += 1) {
    spinePoints.push(helixPointAt(i / spineSamples));
  }

  const nodeById = new Map<string, Node3DInput>();
  const entityNodes: Node3DInput[] = [];
  const eventNodes: Node3DInput[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    nodeById.set(n.id, n);
    if (n.nodeType === 'entity') entityNodes.push(n);
    else eventNodes.push(n);
  }

  // Place events along the central time helix
  if (floorRange > 0) {
    const byFloor = new Map<number, Node3DInput[]>();
    for (let i = 0; i < eventNodes.length; i += 1) {
      const ev = eventNodes[i];
      const floor = (Math.min(ev.floorMin, ev.floorMax) + Math.max(ev.floorMin, ev.floorMax)) * 0.5;
      const bucket = byFloor.get(floor);
      if (bucket) bucket.push(ev);
      else byFloor.set(floor, [ev]);
    }

    const sortedFloors = [...byFloor.keys()].sort((a, b) => a - b);
    for (let fIdx = 0; fIdx < sortedFloors.length; fIdx += 1) {
      const floor = sortedFloors[fIdx];
      const bucket = byFloor.get(floor)!;
      bucket.sort(
        (a, b) =>
          (b.salience ?? 0.5) - (a.salience ?? 0.5) ||
          b.degree - a.degree ||
          a.id.localeCompare(b.id),
      );
      const u = floorToU(floor);
      const y = floorToY(floor);
      const count = bucket.length;
      const stepAngle = Math.min(0.24, 1.2 / Math.max(count, 1));
      for (let i = 0; i < count; i += 1) {
        const ev = bucket[i];
        const centered = i - (count - 1) * 0.5;
        const angleOffset = centered * stepAngle;
        const stagger =
          count > 1 ? (i % 2 === 0 ? 1 : -1) * Math.min(34, 14 + Math.floor(i / 2) * 12) : 0;
        const salienceShift = ((ev.salience ?? 0.5) - 0.5) * 14;
        positions.set(ev.id, helixPointAt(u, stagger + salienceShift, angleOffset, y));
      }
    }
  } else {
    const sortedEvents = eventNodes
      .slice()
      .sort(
        (a, b) =>
          (b.salience ?? 0.5) - (a.salience ?? 0.5) ||
          b.degree - a.degree ||
          a.id.localeCompare(b.id),
      );
    const count = sortedEvents.length;
    for (let i = 0; i < count; i += 1) {
      const ev = sortedEvents[i];
      const u = count > 1 ? i / (count - 1) : 0.5;
      const radialOffset = ((i % 3) - 1) * 26;
      const y = ((ev.salience ?? 0.5) - 0.5) * 32 + (i % 2 === 0 ? 6 : -6);
      positions.set(ev.id, helixPointAt(u, radialOffset, 0, y));
    }
  }

  // Build entity <-> event participation and entity co-occurrence weights
  const entityEvents = new Map<string, Set<string>>();
  const eventEntities = new Map<string, Set<string>>();
  const addParticipation = (entityId: string, eventId: string): void => {
    const ent = nodeById.get(entityId);
    const ev = nodeById.get(eventId);
    if (!ent || ent.nodeType !== 'entity' || !ev || ev.nodeType !== 'event') return;
    let evSet = entityEvents.get(entityId);
    if (!evSet) entityEvents.set(entityId, (evSet = new Set()));
    evSet.add(eventId);
    let entSet = eventEntities.get(eventId);
    if (!entSet) eventEntities.set(eventId, (entSet = new Set()));
    entSet.add(entityId);
  };

  for (let i = 0; i < eventNodes.length; i += 1) {
    const ev = eventNodes[i];
    if (ev.actorIds) {
      for (let j = 0; j < ev.actorIds.length; j += 1) addParticipation(ev.actorIds[j], ev.id);
    }
    if (ev.targetIds) {
      for (let j = 0; j < ev.targetIds.length; j += 1) addParticipation(ev.targetIds[j], ev.id);
    }
  }
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.isInvalid) continue;
    addParticipation(link.sourceId, link.targetId);
    addParticipation(link.targetId, link.sourceId);
  }

  // Order entities around outer cylindrical orbital lanes by co-occurrence proximity & kind
  const orderedEntities = orderEntitiesByProximity(entityNodes, links, eventEntities);
  const entityLane = new Map<string, { angle: number; radius: number }>();
  const entityCount = orderedEntities.length;
  for (let i = 0; i < entityCount; i += 1) {
    const ent = orderedEntities[i];
    const angle = (i / Math.max(entityCount, 1)) * Math.PI * 2 - Math.PI * 0.5;
    const radius = entityOrbitRadius + (i % 2 === 0 ? 0 : 28);
    entityLane.set(ent.id, { angle, radius });

    const hi = Math.max(ent.floorMin, ent.floorMax);
    const y =
      floorRange > 0
        ? floorToY(clamp(hi, minFloor, maxFloor))
        : ((ent.salience ?? 0.5) - 0.5) * 28 + (i % 2 === 0 ? 8 : -8);
    positions.set(ent.id, {
      x: Math.cos(angle) * radius,
      y,
      z: Math.sin(angle) * radius,
    });
  }

  // Build entity worldlines weaving from outer lane through participated events
  const worldlines: EntityWorldline3D[] = [];
  for (let i = 0; i < orderedEntities.length; i += 1) {
    const ent = orderedEntities[i];
    const lane = entityLane.get(ent.id)!;
    const entPos = positions.get(ent.id)!;
    const fStart = Math.min(ent.floorMin, ent.floorMax);
    const fEnd = Math.max(ent.floorMin, ent.floorMax);
    const evIds = [...(entityEvents.get(ent.id) ?? [])];
    if (evIds.length === 0 && fEnd <= fStart) continue;

    const lanePointAtY = (y: number): Vec3 => ({
      x: Math.cos(lane.angle) * lane.radius,
      y,
      z: Math.sin(lane.angle) * lane.radius,
    });

    const sortedEvs = evIds
      .map((id) => {
        const node = nodeById.get(id)!;
        const floor =
          (Math.min(node.floorMin, node.floorMax) + Math.max(node.floorMin, node.floorMax)) * 0.5;
        return { id, floor, pos: positions.get(id)! };
      })
      .sort((a, b) => a.floor - b.floor || a.pos.y - b.pos.y || a.id.localeCompare(b.id));

    const knots: Array<{ pt: Vec3; pinned: boolean }> = [];
    const startFloor =
      sortedEvs.length > 0 ? Math.min(fStart, sortedEvs[0].floor) : fStart;
    const startY =
      floorRange > 0 ? floorToY(clamp(startFloor, minFloor, maxFloor)) : entPos.y;
    knots.push({ pt: lanePointAtY(startY), pinned: false });

    for (let j = 0; j < sortedEvs.length; j += 1) {
      const ev = sortedEvs[j];
      const prev = knots[knots.length - 1].pt;
      if (floorRange > 0 && ev.pos.y - prev.y > 42 && !knots[knots.length - 1].pinned) {
        knots.push({ pt: lanePointAtY(ev.pos.y - 20), pinned: false });
      }
      knots.push({ pt: { ...ev.pos }, pinned: true });
      const nextY = j + 1 < sortedEvs.length ? sortedEvs[j + 1].pos.y : entPos.y;
      if (floorRange > 0 && nextY - ev.pos.y > 38) {
        const returnY = ev.pos.y + Math.min(24, (nextY - ev.pos.y) * 0.45);
        knots.push({ pt: lanePointAtY(returnY), pinned: false });
      }
    }

    knots.push({ pt: { ...entPos }, pinned: false });

    // Deduplicate near-coincident knots while preserving pinned event coordinates
    const cleanKnots: Vec3[] = [];
    for (let k = 0; k < knots.length; k += 1) {
      const curr = knots[k];
      if (cleanKnots.length === 0) {
        cleanKnots.push(curr.pt);
        continue;
      }
      const prev = cleanKnots[cleanKnots.length - 1];
      if (dist3D(prev, curr.pt) < 1) {
        if (curr.pinned) cleanKnots[cleanKnots.length - 1] = curr.pt;
      } else {
        cleanKnots.push(curr.pt);
      }
    }

    if (cleanKnots.length >= 2) {
      worldlines.push({
        entityId: ent.id,
        ...(ent.entityKind !== undefined ? { entityKind: ent.entityKind } : {}),
        points: sampleCatmullRom3D(cleanKnots, 6),
      });
    }
  }

  // Chapter halo arcs or fallback milestones
  const arcRadiusOffset = entityOrbitRadius - helixRadius + 22;
  const chapterArcs: LoomChapterArc[] = validChapters.map((ch) => {
    const uStart = floorToU(ch.floorStart);
    const uEnd = floorToU(ch.floorEnd);
    const arcPoints: Vec3[] = [];
    const samples = 12;
    if (floorRange === 0 || Math.abs(uEnd - uStart) < 1e-6) {
      const y = floorToY(ch.floorStart);
      for (let s = 0; s <= samples; s += 1) {
        const angleOff = (s / samples - 0.5) * 0.55;
        arcPoints.push(helixPointAt(uStart, arcRadiusOffset, angleOff, y));
      }
    } else {
      for (let s = 0; s <= samples; s += 1) {
        const u = uStart + (uEnd - uStart) * (s / samples);
        arcPoints.push(helixPointAt(u, arcRadiusOffset));
      }
    }
    const anchor = { ...arcPoints[Math.floor(arcPoints.length * 0.5)] };
    return {
      id: ch.id,
      title: ch.title,
      floorStart: ch.floorStart,
      floorEnd: ch.floorEnd,
      ...(ch.storyTimeSpan !== undefined ? { storyTimeSpan: ch.storyTimeSpan } : {}),
      arcPoints,
      anchor,
    };
  });

  const milestones: LoomMilestone[] = [];
  if (chapterArcs.length === 0 && floorRange > 1) {
    const midFloor = Math.round((minFloor + maxFloor) * 0.5);
    const floors = [...new Set([minFloor, midFloor, maxFloor])].sort((a, b) => a - b);
    for (let i = 0; i < floors.length; i += 1) {
      const f = floors[i];
      milestones.push({
        floor: f,
        label: `F${f}`,
        anchor: helixPointAt(floorToU(f), arcRadiusOffset, 0, floorToY(f)),
      });
    }
  }

  // Open-loop amber threads upward to topY + 26 or to a FULFILLS resolver event
  const fulfillsTarget = new Map<string, string>();
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.isInvalid || link.edgeKind !== 'FULFILLS') continue;
    const src = nodeById.get(link.sourceId);
    const dst = nodeById.get(link.targetId);
    if (!src || !dst || src.nodeType !== 'event' || dst.nodeType !== 'event') continue;
    if (dst.hasOpenLoop && !fulfillsTarget.has(dst.id)) {
      fulfillsTarget.set(dst.id, src.id);
    } else if (src.hasOpenLoop && !fulfillsTarget.has(src.id)) {
      fulfillsTarget.set(src.id, dst.id);
    }
  }

  const openLoopThreads: LoomOpenLoopThread[] = [];
  for (let i = 0; i < eventNodes.length; i += 1) {
    const ev = eventNodes[i];
    if (!ev.hasOpenLoop) continue;
    const start = positions.get(ev.id)!;
    const resolverId = fulfillsTarget.get(ev.id);
    const resolverPos = resolverId ? positions.get(resolverId) : undefined;
    if (resolverPos) {
      openLoopThreads.push({
        eventId: ev.id,
        resolvedByEventId: resolverId,
        points: buildCurve3D(start, resolverPos, 'loom', { isCovenant: true, segments: 10 }),
      });
    } else {
      const end: Vec3 = {
        x: start.x * 1.08,
        y: topY + 26,
        z: start.z * 1.08,
      };
      const ctrl: Vec3 = {
        x: start.x * 1.18,
        y: (start.y + end.y) * 0.5 + 10,
        z: start.z * 1.18,
      };
      const pts: Vec3[] = [];
      const steps = 10;
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const omt = 1 - t;
        pts.push({
          x: omt * omt * start.x + 2 * omt * t * ctrl.x + t * t * end.x,
          y: omt * omt * start.y + 2 * omt * t * ctrl.y + t * t * end.y,
          z: omt * omt * start.z + 2 * omt * t * ctrl.z + t * t * end.z,
        });
      }
      openLoopThreads.push({ eventId: ev.id, points: pts });
    }
  }

  return {
    positions,
    worldlines,
    spinePoints,
    chapterArcs,
    milestones,
    openLoopThreads,
    baseY,
    topY,
    pedestalRadius,
    minFloor,
    maxFloor,
  };
}

function orderEntitiesByProximity(
  entities: ReadonlyArray<Node3DInput>,
  links: ReadonlyArray<Link3DInput>,
  eventEntities: ReadonlyMap<string, Set<string>>,
): Node3DInput[] {
  if (entities.length <= 2) {
    return entities
      .slice()
      .sort((a, b) => entityKindOrder(a.entityKind) - entityKindOrder(b.entityKind) || a.id.localeCompare(b.id));
  }
  if (entities.length > 220) {
    return entities
      .slice()
      .sort(
        (a, b) =>
          entityKindOrder(a.entityKind) - entityKindOrder(b.entityKind) ||
          b.degree - a.degree ||
          a.id.localeCompare(b.id),
      );
  }

  const entIndex = new Map<string, number>();
  for (let i = 0; i < entities.length; i += 1) entIndex.set(entities[i].id, i);

  const weights = new Map<number, Map<number, number>>();
  const addWeight = (a: number, b: number, w: number): void => {
    if (a === b) return;
    let mapA = weights.get(a);
    if (!mapA) weights.set(a, (mapA = new Map()));
    mapA.set(b, (mapA.get(b) ?? 0) + w);
    let mapB = weights.get(b);
    if (!mapB) weights.set(b, (mapB = new Map()));
    mapB.set(a, (mapB.get(a) ?? 0) + w);
  };

  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.isInvalid) continue;
    const a = entIndex.get(link.sourceId);
    const b = entIndex.get(link.targetId);
    if (a !== undefined && b !== undefined) addWeight(a, b, 2);
  }
  for (const participants of eventEntities.values()) {
    const arr = [...participants];
    for (let i = 0; i < arr.length; i += 1) {
      const a = entIndex.get(arr[i]);
      if (a === undefined) continue;
      for (let j = i + 1; j < arr.length; j += 1) {
        const b = entIndex.get(arr[j]);
        if (b !== undefined) addWeight(a, b, 1);
      }
    }
  }

  const visited = new Uint8Array(entities.length);
  let seed = 0;
  for (let i = 1; i < entities.length; i += 1) {
    const curr = entities[i];
    const best = entities[seed];
    if (
      entityKindOrder(curr.entityKind) < entityKindOrder(best.entityKind) ||
      (entityKindOrder(curr.entityKind) === entityKindOrder(best.entityKind) &&
        (curr.degree > best.degree ||
          (curr.degree === best.degree && curr.id.localeCompare(best.id) < 0)))
    ) {
      seed = i;
    }
  }

  const ordered: Node3DInput[] = [entities[seed]];
  visited[seed] = 1;
  let lastIdx = seed;

  for (let step = 1; step < entities.length; step += 1) {
    const lastKind = entities[lastIdx].entityKind;
    const adj = weights.get(lastIdx);
    let bestIdx = -1;
    let bestScore = -Infinity;

    for (let i = 0; i < entities.length; i += 1) {
      if (visited[i]) continue;
      const co = adj?.get(i) ?? 0;
      const kindBonus = entities[i].entityKind === lastKind ? 0.45 : 0;
      const score = co + kindBonus + entities[i].degree * 0.01;
      if (
        score > bestScore + 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 &&
          (bestIdx === -1 || entities[i].id.localeCompare(entities[bestIdx].id) < 0))
      ) {
        bestScore = score;
        bestIdx = i;
      }
    }

    visited[bestIdx] = 1;
    ordered.push(entities[bestIdx]);
    lastIdx = bestIdx;
  }

  return ordered;
}

function buildArmillaryRing(
  id: string,
  name: string,
  radius: number,
  tiltX: number,
  tiltZ: number,
  cardinals: readonly [string, string, string, string],
): { ring: OrreryRing3D; uAxis: Vec3; vAxis: Vec3; normal: Vec3 } {
  const uAxis = rotateXZ({ x: 1, y: 0, z: 0 }, tiltX, tiltZ);
  const vAxis = rotateXZ({ x: 0, y: 0, z: 1 }, tiltX, tiltZ);
  const normal = normalize3D(cross3D(uAxis, vAxis), { x: 0, y: 1, z: 0 });

  const pointOnRing = (angle: number, r: number): Vec3 => {
    const c = Math.cos(angle) * r;
    const s = Math.sin(angle) * r;
    return {
      x: uAxis.x * c + vAxis.x * s,
      y: uAxis.y * c + vAxis.y * s,
      z: uAxis.z * c + vAxis.z * s,
    };
  };

  const segments = 72;
  const points: Vec3[] = [];
  for (let i = 0; i <= segments; i += 1) {
    points.push(pointOnRing((i / segments) * Math.PI * 2, radius));
  }

  const ticks: OrreryTick3D[] = [];
  const tickCount = 24;
  for (let i = 0; i < tickCount; i += 1) {
    const angle = (i / tickCount) * Math.PI * 2;
    const major = i % 6 === 0;
    const innerR = radius - (major ? 10 : 5);
    const outerR = radius + (major ? 4 : 2);
    ticks.push({
      inner: pointOnRing(angle, innerR),
      outer: pointOnRing(angle, outerR),
      major,
      ...(major ? { label: cardinals[Math.floor(i / 6)] } : {}),
    });
  }

  return {
    ring: { id, name, tiltX, tiltZ, radius, points, ticks },
    uAxis,
    vAxis,
    normal,
  };
}

export function computeOrreryLayout(
  nodes: ReadonlyArray<Node3DInput>,
  links: ReadonlyArray<Link3DInput>,
  options: OrreryLayoutOptions = {},
): OrreryLayoutResult {
  const n = nodes.length;
  const positions = new Map<string, Vec3>();
  const eclipticNodeIds = new Set<string>();

  const idToIdx = new Map<string, number>();
  for (let i = 0; i < n; i += 1) idToIdx.set(nodes[i].id, i);

  const resolvedFocalId =
    options.focalNodeId && idToIdx.has(options.focalNodeId) ? options.focalNodeId : null;
  const sizeScale = n > 120 ? clamp(1 + (Math.sqrt(n) - 11) * 0.03, 1, 1.25) : 1;

  const shellRadii = resolvedFocalId
    ? {
        core: 135 * sizeScale,
        mid: 230 * sizeScale,
        outer: 315 * sizeScale,
        ecliptic: 345 * sizeScale,
      }
    : {
        core: 65 * sizeScale,
        mid: 185 * sizeScale,
        outer: 295 * sizeScale,
        ecliptic: 325 * sizeScale,
      };

  const eclipticRingData = buildArmillaryRing(
    'ecliptic',
    '黄道环',
    shellRadii.ecliptic + 10,
    0.41,
    0.14,
    ['N', 'E', 'S', 'W'],
  );
  const meridianRingData = buildArmillaryRing(
    'meridian',
    '子午环',
    shellRadii.ecliptic + 28,
    1.24,
    -0.62,
    ['I', 'II', 'III', 'IV'],
  );
  const rings: OrreryRing3D[] = [eclipticRingData.ring, meridianRingData.ring];

  if (n === 0) {
    return {
      positions,
      shellRadii,
      rings,
      focalNodeId: null,
      eclipticNodeIds,
    };
  }

  // Build adjacency & resolved link list
  const adj: number[][] = Array.from({ length: n }, () => []);
  const srcArr: number[] = [];
  const dstArr: number[] = [];
  const stiffArr: number[] = [];
  const restArr: number[] = [];

  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.isInvalid) continue;
    const a = idToIdx.get(link.sourceId);
    const b = idToIdx.get(link.targetId);
    if (a === undefined || b === undefined || a === b) continue;
    adj[a].push(b);
    adj[b].push(a);
    srcArr.push(a);
    dstArr.push(b);
    stiffArr.push(link.isParticipation ? 0.055 : 0.09);
    restArr.push(link.isParticipation ? 66 : 78);
  }

  const targetR = new Float64Array(n);
  const shellGroup = new Uint8Array(n); // 0=focal, 1=core, 2=mid, 3=outer, 4=ecliptic
  const focalIdx = resolvedFocalId ? idToIdx.get(resolvedFocalId)! : -1;

  if (focalIdx >= 0) {
    const hops = new Int32Array(n).fill(3);
    const queue = new Int32Array(n);
    let head = 0;
    let tail = 0;
    hops[focalIdx] = 0;
    queue[tail++] = focalIdx;
    while (head < tail) {
      const curr = queue[head++];
      const nextHop = hops[curr] + 1;
      if (nextHop > 2) continue;
      const neighbors = adj[curr];
      for (let i = 0; i < neighbors.length; i += 1) {
        const nb = neighbors[i];
        if (hops[nb] > nextHop) {
          hops[nb] = nextHop;
          queue[tail++] = nb;
        }
      }
    }

    for (let i = 0; i < n; i += 1) {
      const h = hops[i];
      if (h === 0) {
        shellGroup[i] = 0;
        targetR[i] = 0;
      } else if (h === 1) {
        shellGroup[i] = 1;
        targetR[i] = shellRadii.core;
      } else if (h === 2) {
        shellGroup[i] = 2;
        targetR[i] = shellRadii.mid;
      } else {
        shellGroup[i] = 3;
        targetR[i] = shellRadii.outer;
      }
      if (nodes[i].hasOpenLoop && h >= 2) {
        eclipticNodeIds.add(nodes[i].id);
      }
    }
  } else {
    const gravityScore = (node: Node3DInput): number =>
      node.degree * 1.4 +
      (node.salience ?? 0.5) * 4 +
      (node.locked ? 3.5 : 0) +
      (node.nodeType === 'entity' ? 2.5 : 0);

    const candidateCore = nodes
      .map((node, idx) => ({ idx, node, score: gravityScore(node) }))
      .filter((x) => x.node.nodeType === 'entity');
    const corePool =
      candidateCore.length > 0
        ? candidateCore
        : nodes.map((node, idx) => ({ idx, node, score: gravityScore(node) }));

    corePool.sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id));
    const coreCount = Math.min(4, Math.max(1, Math.floor(corePool.length * 0.15)));
    const coreEntries = corePool.slice(0, coreCount);
    const singleDominant =
      coreEntries.length === 1 ||
      (coreEntries.length >= 2 && coreEntries[0].score >= coreEntries[1].score * 1.45);

    const coreSet = new Set<number>(coreEntries.map((c) => c.idx));

    for (let i = 0; i < n; i += 1) {
      const node = nodes[i];
      if (coreSet.has(i)) {
        shellGroup[i] = 1;
        targetR[i] = singleDominant && i === coreEntries[0].idx ? 14 : shellRadii.core;
      } else if (node.hasOpenLoop) {
        shellGroup[i] = 4;
        targetR[i] = shellRadii.ecliptic * 0.96;
        eclipticNodeIds.add(node.id);
      } else if (node.nodeType === 'entity') {
        shellGroup[i] = 2;
        targetR[i] = shellRadii.mid;
      } else {
        shellGroup[i] = 3;
        targetR[i] =
          (node.salience ?? 0.5) >= 0.8 ? shellRadii.mid + 52 : shellRadii.outer;
      }
    }
  }

  // Deterministic Fibonacci sphere initialization (never reads 2D x/y)
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const pz = new Float64Array(n);
  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const vz = new Float64Array(n);

  const buckets: number[][] = [[], [], [], [], []];
  for (let i = 0; i < n; i += 1) {
    buckets[shellGroup[i]].push(i);
  }

  for (let g = 1; g <= 3; g += 1) {
    const group = buckets[g];
    group.sort(
      (a, b) =>
        entityKindOrder(nodes[a].entityKind) - entityKindOrder(nodes[b].entityKind) ||
        hashId(nodes[a].id) - hashId(nodes[b].id) ||
        nodes[a].id.localeCompare(nodes[b].id),
    );
    const m = group.length;
    for (let k = 0; k < m; k += 1) {
      const idx = group[k];
      const r = targetR[idx];
      const phi = Math.acos(clamp(1 - (2 * (k + 0.5)) / Math.max(m, 1), -1, 1));
      const sectorOffset =
        nodes[idx].nodeType === 'entity'
          ? (entityKindOrder(nodes[idx].entityKind) / 5) * Math.PI * 2
          : 0;
      const theta = GOLDEN_ANGLE * k + sectorOffset * 0.35 + hashUnit(nodes[idx].id, 3) * 0.18;
      px[idx] = r * Math.sin(phi) * Math.cos(theta);
      py[idx] = r * Math.cos(phi);
      pz[idx] = r * Math.sin(phi) * Math.sin(theta);
    }
  }

  // Initialize ecliptic belt nodes along the inclined ecliptic ring
  const eclipticGroup = buckets[4];
  eclipticGroup.sort((a, b) => nodes[a].id.localeCompare(nodes[b].id));
  const { uAxis, vAxis, normal: eclipticNormal } = eclipticRingData;
  for (let k = 0; k < eclipticGroup.length; k += 1) {
    const idx = eclipticGroup[k];
    const angle = (k / Math.max(eclipticGroup.length, 1)) * Math.PI * 2 + 0.3;
    const r = targetR[idx];
    const c = Math.cos(angle) * r;
    const s = Math.sin(angle) * r;
    const lift = ((k % 2 === 0 ? 1 : -1) * 14);
    px[idx] = uAxis.x * c + vAxis.x * s + eclipticNormal.x * lift;
    py[idx] = uAxis.y * c + vAxis.y * s + eclipticNormal.y * lift;
    pz[idx] = uAxis.z * c + vAxis.z * s + eclipticNormal.z * lift;
  }

  // Warm start from prevPositions when provided (except pinned focal node)
  if (options.prevPositions) {
    for (let i = 0; i < n; i += 1) {
      if (i === focalIdx) continue;
      const prev = options.prevPositions.get(nodes[i].id);
      if (prev && Number.isFinite(prev.x) && Number.isFinite(prev.y) && Number.isFinite(prev.z)) {
        px[i] = prev.x;
        py[i] = prev.y;
        pz[i] = prev.z;
      }
    }
  }

  if (focalIdx >= 0) {
    px[focalIdx] = 0;
    py[focalIdx] = 0;
    pz[focalIdx] = 0;
  }

  // True 3D force-directed relaxation
  const steps = Math.max(0, Math.floor(options.iterations ?? ORRERY_DEFAULT_ITERATIONS));
  const useExact = n <= EXACT_PAIRWISE_LIMIT;
  const orderX = new Int32Array(n);
  const orderY = new Int32Array(n);
  const orderZ = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    orderX[i] = i;
    orderY[i] = i;
    orderZ[i] = i;
  }

  const repulsionK = n <= 40 ? 18000 : 12000;
  const maxRadiusBound = shellRadii.ecliptic + 42;
  const damping = 0.72;
  const maxStep = 24;
  const localWindow = 6;
  const stridedSamples = 4;
  const strideStep = Math.max(1, Math.floor(n / stridedSamples));

  const applyRepulsion = (i: number, j: number): void => {
    let dx = px[j] - px[i];
    let dy = py[j] - py[i];
    let dz = pz[j] - pz[i];
    if (dx === 0 && dy === 0 && dz === 0) {
      dx = i < j ? 1 : -1;
      dy = ((i + j) % 2 === 0 ? 1 : -1) * 0.5;
      dz = 0.25;
    }
    const distSq = dx * dx + dy * dy + dz * dz + 225;
    const invDist = 1 / Math.sqrt(distSq);
    const f = (repulsionK / distSq) * invDist;
    const fx = dx * f;
    const fy = dy * f;
    const fz = dz * f;
    vx[i] -= fx;
    vy[i] -= fy;
    vz[i] -= fz;
    vx[j] += fx;
    vy[j] += fy;
    vz[j] += fz;
  };

  for (let iter = 0; iter < steps; iter += 1) {
    if (useExact) {
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          applyRepulsion(i, j);
        }
      }
    } else {
      if (iter % 7 === 0) {
        orderX.sort((a, b) => px[a] - px[b] || a - b);
        orderY.sort((a, b) => py[a] - py[b] || a - b);
        orderZ.sort((a, b) => pz[a] - pz[b] || a - b);
      }
      const axes = [orderX, orderY, orderZ];
      for (let aIdx = 0; aIdx < 3; aIdx += 1) {
        const ord = axes[aIdx];
        for (let k = 0; k < n; k += 1) {
          const i = ord[k];
          const end = Math.min(n, k + 1 + localWindow);
          for (let m = k + 1; m < end; m += 1) {
            applyRepulsion(i, ord[m]);
          }
          if (aIdx === 0) {
            for (let s = 1; s <= stridedSamples; s += 1) {
              const m = k + s * strideStep;
              if (m >= n) break;
              if (m >= end) applyRepulsion(i, ord[m]);
            }
          }
        }
      }
    }

    // 3D spring attraction along edges
    for (let l = 0; l < srcArr.length; l += 1) {
      const a = srcArr[l];
      const b = dstArr[l];
      const dx = px[b] - px[a];
      const dy = py[b] - py[a];
      const dz = pz[b] - pz[a];
      const dist = Math.hypot(dx, dy, dz) || 1;
      const pull = ((dist - restArr[l]) / dist) * stiffArr[l];
      vx[a] += dx * pull;
      vy[a] += dy * pull;
      vz[a] += dz * pull;
      vx[b] -= dx * pull;
      vy[b] -= dy * pull;
      vz[b] -= dz * pull;
    }

    // Gentle shell restoring & ecliptic belt pull + damped integration
    for (let i = 0; i < n; i += 1) {
      if (i === focalIdx) {
        px[i] = 0;
        py[i] = 0;
        pz[i] = 0;
        vx[i] = 0;
        vy[i] = 0;
        vz[i] = 0;
        continue;
      }

      const r = Math.hypot(px[i], py[i], pz[i]);
      if (r > 1e-4) {
        const radialErr = (targetR[i] - r) * 0.068;
        const invR = 1 / r;
        vx[i] += px[i] * invR * radialErr;
        vy[i] += py[i] * invR * radialErr;
        vz[i] += pz[i] * invR * radialErr;
      }

      if (shellGroup[i] === 4) {
        const dNorm =
          px[i] * eclipticNormal.x + py[i] * eclipticNormal.y + pz[i] * eclipticNormal.z;
        vx[i] -= eclipticNormal.x * dNorm * 0.14;
        vy[i] -= eclipticNormal.y * dNorm * 0.14;
        vz[i] -= eclipticNormal.z * dNorm * 0.14;
      }

      vx[i] *= damping;
      vy[i] *= damping;
      vz[i] *= damping;
      const speed = Math.hypot(vx[i], vy[i], vz[i]);
      if (speed > maxStep) {
        const ratio = maxStep / speed;
        vx[i] *= ratio;
        vy[i] *= ratio;
        vz[i] *= ratio;
      }

      px[i] += vx[i];
      py[i] += vy[i];
      pz[i] += vz[i];

      const newR = Math.hypot(px[i], py[i], pz[i]);
      if (newR > maxRadiusBound) {
        const ratio = maxRadiusBound / newR;
        px[i] *= ratio;
        py[i] *= ratio;
        pz[i] *= ratio;
      }
    }
  }

  for (let i = 0; i < n; i += 1) {
    positions.set(nodes[i].id, { x: px[i], y: py[i], z: pz[i] });
  }

  return {
    positions,
    shellRadii,
    rings,
    focalNodeId: resolvedFocalId,
    eclipticNodeIds,
  };
}

export function resolveActorEpistemicMap(
  graph: ProjectedGraph | null | undefined,
  maxFloor: number | null,
  actorId: string | null,
  visibleNodes: ReadonlyArray<Node3DInput>,
  visibleLinks: ReadonlyArray<Link3DInput>,
): ActorEpistemicResolution {
  const tierById = new Map<string, EpistemicPrismTier>();
  const statusById = new Map<string, ActorEpistemicStatus>();
  const rifts: EpistemicRift3D[] = [];

  const safeFloor = maxFloor !== null ? Math.max(0, Math.floor(maxFloor)) : null;
  const effectiveGraph: ProjectedGraph | null | undefined =
    graph && safeFloor !== null
      ? sliceProjectedGraphAsOfFloor(
          graph.world && !canReplayWorld(graph.world) ? { ...graph, world: undefined } : graph,
          safeFloor,
          { preserveDeletions: true },
        )
      : graph;

  let effectiveFloor: number | null = safeFloor;
  if (effectiveFloor === null && effectiveGraph) {
    let maxSeen = -Infinity;
    for (let i = 0; i < effectiveGraph.activeFloorSwipes.length; i += 1) {
      const f = effectiveGraph.activeFloorSwipes[i].floorId;
      if (f > maxSeen) maxSeen = f;
    }
    if (maxSeen === -Infinity) {
      for (const ev of effectiveGraph.events.values()) {
        if (ev.floorId > maxSeen) maxSeen = ev.floorId;
      }
    }
    if (maxSeen === -Infinity) {
      for (let i = 0; i < visibleNodes.length; i += 1) {
        const hi = Math.max(visibleNodes[i].floorMin, visibleNodes[i].floorMax);
        if (Number.isFinite(hi) && hi > maxSeen) maxSeen = hi;
      }
    }
    if (Number.isFinite(maxSeen)) effectiveFloor = maxSeen;
  }

  const isGraphEdgeActive = (edge: GraphEdge): boolean => {
    if (effectiveFloor !== null) {
      if (edge.sourceFloor > effectiveFloor || edge.validFromFloor > effectiveFloor) return false;
      if (edge.invalidAtFloor !== undefined && edge.invalidAtFloor <= effectiveFloor) return false;
      return true;
    }
    return edge.invalidAtFloor === undefined;
  };

  // Omniscient director view (no actor selected)
  if (!actorId) {
    const secretTargets = new Set<string>();

    if (effectiveGraph && (safeFloor !== null || effectiveGraph.edges.size > 0)) {
      for (const edge of effectiveGraph.edges.values()) {
        if (!isGraphEdgeActive(edge)) continue;
        if (
          edge.kind === 'CONCEALS' ||
          edge.kind === 'MISBELIEVES' ||
          edge.kind === 'UNAWARE_OF'
        ) {
          secretTargets.add(edge.toId);
        }
      }
    } else {
      for (let i = 0; i < visibleLinks.length; i += 1) {
        const link = visibleLinks[i];
        if (link.isInvalid) continue;
        if (
          link.edgeKind === 'CONCEALS' ||
          link.edgeKind === 'MISBELIEVES' ||
          link.edgeKind === 'UNAWARE_OF'
        ) {
          secretTargets.add(link.targetId);
        }
      }
    }

    for (let i = 0; i < visibleNodes.length; i += 1) {
      const node = visibleNodes[i];
      statusById.set(node.id, 'neutral');
      if (node.nodeType === 'entity') {
        tierById.set(node.id, 'stage');
      } else {
        const isSubtext =
          node.modality === 'CLAIM' ||
          node.modality === 'BELIEF' ||
          node.modality === 'PLAN' ||
          secretTargets.has(node.id);
        tierById.set(node.id, isSubtext ? 'subtext' : 'canon');
      }
    }

    return { actorId: null, tierById, statusById, rifts };
  }

  // Primary single source of truth: sliced WorldSnapshot + projectActorView + compareWorldVsActorBeliefs
  if (effectiveGraph?.world) {
    const world: WorldSnapshot = effectiveGraph.world;
    // Strictly resolve entity merges inside the sliced world; never consult future mergedEntities
    const resolveEnt = (id: string): string => world.mergedEntities.get(id) ?? id;
    const canonicalActor = resolveEnt(actorId);

    const view = projectActorView(world, [canonicalActor]);
    const diffs = compareWorldVsActorBeliefs(world, canonicalActor);

    const cognitiveKindsByEvent = new Map<string, Set<'KNOWS' | 'UNAWARE_OF' | 'MISBELIEVES'>>();
    const recordCognitiveKind = (
      eventId: string,
      kind: 'KNOWS' | 'UNAWARE_OF' | 'MISBELIEVES',
    ): void => {
      let set = cognitiveKindsByEvent.get(eventId);
      if (!set) cognitiveKindsByEvent.set(eventId, (set = new Set()));
      set.add(kind);
    };

    for (const edge of effectiveGraph.edges.values()) {
      if (!isGraphEdgeActive(edge)) continue;
      if (
        edge.kind !== 'KNOWS' &&
        edge.kind !== 'UNAWARE_OF' &&
        edge.kind !== 'MISBELIEVES'
      ) {
        continue;
      }
      if (resolveEnt(edge.fromId) === canonicalActor) {
        recordCognitiveKind(edge.toId, edge.kind);
      }
    }

    const actorBeliefByClaim = new Map<string, Assertion>();
    const rejectedBeliefClaims = new Set<string>();
    const concealedClaims = new Set<string>();
    const acceptedBeliefClaims = new Set<string>();
    const observedClaims = new Set<string>();

    for (let i = 0; i < view.observations.length; i += 1) {
      observedClaims.add(view.observations[i].claim);
    }
    for (let i = 0; i < view.beliefs.length; i += 1) {
      const b = view.beliefs[i];
      if (b.scope.kind !== 'belief') continue;
      if (b.scope.attitude === 'accepts') acceptedBeliefClaims.add(b.claim);
      else if (b.scope.attitude === 'rejects') rejectedBeliefClaims.add(b.claim);
    }

    for (const assertion of world.assertions.values()) {
      if (assertion.scope.kind === 'belief') {
        if (resolveEnt(assertion.scope.holder) === canonicalActor) {
          actorBeliefByClaim.set(assertion.claim, assertion);
          if (assertion.scope.attitude === 'rejects') {
            rejectedBeliefClaims.add(assertion.claim);
          }
        }
        continue;
      }
      if (assertion.scope.kind !== 'world') continue;
      const claim = world.claims.get(assertion.claim);
      if (!claim) continue;
      const qualKind =
        claim.qualifiers?.kind?.kind === 'text' ? claim.qualifiers.kind.value : undefined;
      if (claim.predicate === 'intent_conceal' || qualKind === 'CONCEALS') {
        const concealer = resolveEnt(claim.subject);
        const targetId =
          claim.value.kind === 'entity' ? resolveEnt(claim.value.id) : String(claim.value.value);
        if (concealer !== canonicalActor) {
          const targetedFrom = claim.targetIds;
          if (targetedFrom && targetedFrom.length > 0) {
            if (targetedFrom.some((id) => resolveEnt(id) === canonicalActor)) {
              concealedClaims.add(targetId);
            }
          } else {
            concealedClaims.add(targetId);
          }
        }
      }
    }

    const diffByClaim = new Map<
      string,
      { kind: 'misbelieved' | 'stale'; truthEventId?: string }
    >();
    for (let i = 0; i < diffs.length; i += 1) {
      const d = diffs[i];
      if (d.kind === 'stale') {
        diffByClaim.set(d.worldClaim, { kind: 'stale', truthEventId: d.worldClaim });
        if (d.beliefClaim && d.beliefClaim !== d.worldClaim) {
          diffByClaim.set(d.beliefClaim, { kind: 'stale', truthEventId: d.worldClaim });
        }
      } else if (d.kind === 'false_belief') {
        // Never treat unaccepted suspects / suspends (e.g. sentinel guess) as misbelieved
        const belief =
          (d.beliefClaim ? actorBeliefByClaim.get(d.beliefClaim) : undefined) ??
          actorBeliefByClaim.get(d.worldClaim);
        if (
          belief?.scope.kind === 'belief' &&
          (belief.scope.attitude === 'rejects' ||
            (belief.scope.attitude === 'accepts' &&
              d.beliefClaim !== undefined &&
              d.beliefClaim !== d.worldClaim))
        ) {
          diffByClaim.set(d.worldClaim, { kind: 'misbelieved', truthEventId: d.worldClaim });
          if (d.beliefClaim && d.beliefClaim !== d.worldClaim) {
            diffByClaim.set(d.beliefClaim, { kind: 'misbelieved', truthEventId: d.worldClaim });
          }
        }
      }
    }

    for (let i = 0; i < visibleNodes.length; i += 1) {
      const node = visibleNodes[i];
      if (node.nodeType === 'entity') {
        tierById.set(node.id, 'stage');
        const canonEnt = resolveEnt(node.id);
        if (canonEnt === canonicalActor || node.id === actorId) {
          statusById.set(node.id, 'self');
        } else if (view.entities.has(canonEnt) || view.entities.has(node.id)) {
          statusById.set(node.id, 'known');
        } else {
          statusById.set(node.id, 'unaware');
        }
        continue;
      }

      const kinds = cognitiveKindsByEvent.get(node.id);
      const isConflicted = Boolean(kinds && kinds.size > 1);
      const hasActiveUnaware = Boolean(kinds?.has('UNAWARE_OF'));
      const hasActiveMisbelieves = Boolean(kinds?.has('MISBELIEVES'));
      const hasActiveKnows = Boolean(kinds?.has('KNOWS'));
      const diffEntry = diffByClaim.get(node.id);
      const isKnownClaim =
        hasActiveKnows ||
        view.claims.has(node.id) ||
        observedClaims.has(node.id) ||
        acceptedBeliefClaims.has(node.id);

      // Core epistemic priority aligned with src/core/epistemic.ts:122-140:
      // 1. Conflicted explicit cognitive edges -> misbelieved
      // 2. Explicit UNAWARE_OF overrides implicit participation / view.claims -> unaware
      // 3. Explicit MISBELIEVES / rejects belief / stale diff -> misbelieved
      // 4. Active KNOWS or view/observed/accepted belief -> known
      // 5. Targeted/general concealment -> concealed
      // 6. Otherwise (including ungrounded suspects/suspends) -> unaware
      if (isConflicted) {
        statusById.set(node.id, 'misbelieved');
        tierById.set(node.id, 'subtext');
        rifts.push({
          eventId: node.id,
          actorId: canonicalActor,
          kind: diffEntry?.kind === 'stale' ? 'stale' : 'misbelieved',
          ...(diffEntry?.truthEventId && diffEntry.truthEventId !== node.id
            ? { truthEventId: diffEntry.truthEventId }
            : {}),
        });
      } else if (hasActiveUnaware) {
        statusById.set(node.id, 'unaware');
        tierById.set(node.id, 'subtext');
      } else if (hasActiveMisbelieves || rejectedBeliefClaims.has(node.id) || diffEntry) {
        statusById.set(node.id, 'misbelieved');
        tierById.set(node.id, 'subtext');
        rifts.push({
          eventId: node.id,
          actorId: canonicalActor,
          kind: diffEntry?.kind === 'stale' ? 'stale' : 'misbelieved',
          ...(diffEntry?.truthEventId && diffEntry.truthEventId !== node.id
            ? { truthEventId: diffEntry.truthEventId }
            : {}),
        });
      } else if (isKnownClaim) {
        statusById.set(node.id, 'known');
        tierById.set(node.id, 'canon');
      } else if (concealedClaims.has(node.id)) {
        statusById.set(node.id, 'concealed');
        tierById.set(node.id, 'subtext');
        rifts.push({
          eventId: node.id,
          actorId: canonicalActor,
          kind: 'concealed',
        });
      } else {
        statusById.set(node.id, 'unaware');
        tierById.set(node.id, 'subtext');
      }
    }

    return { actorId: canonicalActor, tierById, statusById, rifts };
  }

  // Fallback path when graph.world is absent (synthetic graphs, non-replayable clones, isolated tests)
  const knowsEvents = new Set<string>();
  const misbelievedEvents = new Set<string>();
  const unawareEvents = new Set<string>();
  const concealedEvents = new Set<string>();
  const knownEntities = new Set<string>([actorId]);
  const eventLinkedEntities = new Map<string, Set<string>>();

  const nodeTypeById = new Map<string, 'entity' | 'event'>();
  for (let i = 0; i < visibleNodes.length; i += 1) {
    nodeTypeById.set(visibleNodes[i].id, visibleNodes[i].nodeType);
  }

  // Preserve directed concealFrom targets when falling back from an unreplayable cloned world
  const clonedConcealTargetsByEdgeId = new Map<string, readonly string[]>();
  if (graph?.world) {
    const rawWorld = graph.world;
    for (const assertion of rawWorld.assertions.values()) {
      if (assertion.scope.kind !== 'world') continue;
      const claim = rawWorld.claims.get(assertion.claim);
      if (!claim) continue;
      const qualKind =
        claim.qualifiers?.kind?.kind === 'text' ? claim.qualifiers.kind.value : undefined;
      if (
        (claim.predicate === 'intent_conceal' || qualKind === 'CONCEALS') &&
        claim.targetIds &&
        claim.targetIds.length > 0
      ) {
        clonedConcealTargetsByEdgeId.set(assertion.id, claim.targetIds);
      }
    }
  }

  const recordFallbackLink = (
    sourceId: string,
    targetId: string,
    edgeKind?: EdgeKind,
    edgeId?: string,
  ): void => {
    const srcType = nodeTypeById.get(sourceId);
    const dstType = nodeTypeById.get(targetId);

    if (edgeKind === 'KNOWS' && sourceId === actorId) {
      knowsEvents.add(targetId);
    } else if (edgeKind === 'MISBELIEVES' && sourceId === actorId) {
      misbelievedEvents.add(targetId);
    } else if (edgeKind === 'UNAWARE_OF' && sourceId === actorId) {
      unawareEvents.add(targetId);
    } else if (edgeKind === 'CONCEALS' && sourceId !== actorId) {
      const targetedFrom = edgeId ? clonedConcealTargetsByEdgeId.get(edgeId) : undefined;
      if (!targetedFrom || targetedFrom.length === 0 || targetedFrom.includes(actorId)) {
        concealedEvents.add(targetId);
      }
    }

    if (srcType === 'entity' && dstType === 'entity') {
      if (sourceId === actorId) knownEntities.add(targetId);
      if (targetId === actorId) knownEntities.add(sourceId);
    } else if (srcType === 'entity' && dstType === 'event') {
      let set = eventLinkedEntities.get(targetId);
      if (!set) eventLinkedEntities.set(targetId, (set = new Set()));
      set.add(sourceId);
    } else if (srcType === 'event' && dstType === 'entity') {
      let set = eventLinkedEntities.get(sourceId);
      if (!set) eventLinkedEntities.set(sourceId, (set = new Set()));
      set.add(targetId);
    }
  };

  if (effectiveGraph && (safeFloor !== null || effectiveGraph.edges.size > 0)) {
    for (const edge of effectiveGraph.edges.values()) {
      if (!isGraphEdgeActive(edge)) continue;
      recordFallbackLink(edge.fromId, edge.toId, edge.kind, edge.id);
    }
  } else {
    for (let i = 0; i < visibleLinks.length; i += 1) {
      const link = visibleLinks[i];
      if (link.isInvalid) continue;
      recordFallbackLink(link.sourceId, link.targetId, link.edgeKind);
    }
  }

  for (let i = 0; i < visibleNodes.length; i += 1) {
    const node = visibleNodes[i];
    if (node.nodeType !== 'event') continue;

    const kindCount =
      (knowsEvents.has(node.id) ? 1 : 0) +
      (unawareEvents.has(node.id) ? 1 : 0) +
      (misbelievedEvents.has(node.id) ? 1 : 0);

    if (kindCount > 1) {
      statusById.set(node.id, 'misbelieved');
      tierById.set(node.id, 'subtext');
      rifts.push({ eventId: node.id, actorId, kind: 'misbelieved' });
    } else if (unawareEvents.has(node.id)) {
      statusById.set(node.id, 'unaware');
      tierById.set(node.id, 'subtext');
    } else if (misbelievedEvents.has(node.id)) {
      statusById.set(node.id, 'misbelieved');
      tierById.set(node.id, 'subtext');
      rifts.push({ eventId: node.id, actorId, kind: 'misbelieved' });
    } else if (knowsEvents.has(node.id) || node.actorIds?.includes(actorId)) {
      statusById.set(node.id, 'known');
      tierById.set(node.id, 'canon');
    } else if (concealedEvents.has(node.id)) {
      statusById.set(node.id, 'concealed');
      tierById.set(node.id, 'subtext');
      rifts.push({ eventId: node.id, actorId, kind: 'concealed' });
    } else {
      statusById.set(node.id, 'unaware');
      tierById.set(node.id, 'subtext');
    }

    if (statusById.get(node.id) === 'known') {
      if (node.actorIds) {
        for (let j = 0; j < node.actorIds.length; j += 1) knownEntities.add(node.actorIds[j]);
      }
      if (node.targetIds) {
        for (let j = 0; j < node.targetIds.length; j += 1) knownEntities.add(node.targetIds[j]);
      }
      const linked = eventLinkedEntities.get(node.id);
      if (linked) {
        for (const entId of linked) knownEntities.add(entId);
      }
    }
  }

  for (let i = 0; i < visibleNodes.length; i += 1) {
    const node = visibleNodes[i];
    if (node.nodeType !== 'entity') continue;
    tierById.set(node.id, 'stage');
    if (node.id === actorId) statusById.set(node.id, 'self');
    else if (knownEntities.has(node.id)) statusById.set(node.id, 'known');
    else statusById.set(node.id, 'unaware');
  }

  return { actorId, tierById, statusById, rifts };
}

export function computePrismLayout(
  nodes: ReadonlyArray<Node3DInput>,
  links: ReadonlyArray<Link3DInput>,
  epistemicMap?: ActorEpistemicResolution | null,
  options: PrismLayoutOptions = {},
): PrismLayoutResult {
  const canonY = options.canonY ?? PRISM_CANON_Y;
  const stageY = options.stageY ?? PRISM_STAGE_Y;
  const subtextY = options.subtextY ?? PRISM_SUBTEXT_Y;

  const resolved =
    epistemicMap ?? resolveActorEpistemicMap(null, null, null, nodes, links);
  const positions = new Map<string, Vec3>();
  const nodeTierById = new Map<string, EpistemicPrismTier>();
  const epistemicById = new Map<string, ActorEpistemicStatus>();
  const rifts = resolved.rifts.map((r) => ({ ...r }));

  const stageNodes: Node3DInput[] = [];
  const canonNodes: Node3DInput[] = [];
  const subtextNodes: Node3DInput[] = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const fallbackTier: EpistemicPrismTier =
      node.nodeType === 'entity'
        ? 'stage'
        : node.modality === 'CLAIM' || node.modality === 'BELIEF' || node.modality === 'PLAN'
          ? 'subtext'
          : 'canon';
    const tier = resolved.tierById.get(node.id) ?? fallbackTier;
    const status = resolved.statusById.get(node.id) ?? 'neutral';
    nodeTierById.set(node.id, tier);
    epistemicById.set(node.id, status);
    if (tier === 'stage') stageNodes.push(node);
    else if (tier === 'canon') canonNodes.push(node);
    else subtextNodes.push(node);
  }

  // Middle stage: independent deterministic 2D-XZ force relaxation
  const stageCount = stageNodes.length;
  const stageIdxById = new Map<string, number>();
  const sx = new Float64Array(stageCount);
  const sz = new Float64Array(stageCount);
  const svx = new Float64Array(stageCount);
  const svz = new Float64Array(stageCount);
  const stageTargetR = new Float64Array(stageCount);
  let selfIdx = -1;

  const sortedStage = stageNodes
    .slice()
    .sort(
      (a, b) =>
        b.degree - a.degree ||
        entityKindOrder(a.entityKind) - entityKindOrder(b.entityKind) ||
        a.id.localeCompare(b.id),
    );
  for (let i = 0; i < stageCount; i += 1) {
    stageIdxById.set(sortedStage[i].id, i);
    if (epistemicById.get(sortedStage[i].id) === 'self') selfIdx = i;
  }

  if (selfIdx >= 0) {
    const knownIndices: number[] = [];
    const unawareIndices: number[] = [];
    for (let i = 0; i < stageCount; i += 1) {
      if (i === selfIdx) continue;
      if (epistemicById.get(sortedStage[i].id) === 'known') knownIndices.push(i);
      else unawareIndices.push(i);
    }
    sx[selfIdx] = 0;
    sz[selfIdx] = 0;
    stageTargetR[selfIdx] = 0;

    const innerBase = Math.max(105, Math.min(185, 85 + knownIndices.length * 10));
    for (let k = 0; k < knownIndices.length; k += 1) {
      const idx = knownIndices[k];
      const angle = (k / Math.max(knownIndices.length, 1)) * Math.PI * 2 - Math.PI * 0.5;
      const r = innerBase + (k % 2 === 0 ? 0 : 24);
      sx[idx] = Math.cos(angle) * r;
      sz[idx] = Math.sin(angle) * r;
      stageTargetR[idx] = r;
    }

    const outerBase = innerBase + 105;
    for (let k = 0; k < unawareIndices.length; k += 1) {
      const idx = unawareIndices[k];
      const angle = (k / Math.max(unawareIndices.length, 1)) * Math.PI * 2 + 0.35;
      const r = outerBase + (k % 2 === 0 ? 0 : 26);
      sx[idx] = Math.cos(angle) * r;
      sz[idx] = Math.sin(angle) * r;
      stageTargetR[idx] = r;
    }
  } else {
    for (let i = 0; i < stageCount; i += 1) {
      const r = i === 0 && stageCount > 1 ? 12 : 52 * Math.sqrt(i + 0.6);
      const angle = i * GOLDEN_ANGLE;
      sx[i] = Math.cos(angle) * r;
      sz[i] = Math.sin(angle) * r;
      stageTargetR[i] = 0;
    }
  }

  // Collect entity-entity springs (direct links + shared events)
  const stageLinkSrc: number[] = [];
  const stageLinkDst: number[] = [];
  const stageLinkStiff: number[] = [];

  const eventEntityIds = new Map<string, Set<string>>();
  const recordEventEntity = (eventId: string, entId: string): void => {
    if (!stageIdxById.has(entId)) return;
    let set = eventEntityIds.get(eventId);
    if (!set) eventEntityIds.set(eventId, (set = new Set()));
    set.add(entId);
  };

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node.nodeType !== 'event') continue;
    if (node.actorIds) {
      for (let j = 0; j < node.actorIds.length; j += 1) recordEventEntity(node.id, node.actorIds[j]);
    }
    if (node.targetIds) {
      for (let j = 0; j < node.targetIds.length; j += 1) recordEventEntity(node.id, node.targetIds[j]);
    }
  }

  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.isInvalid) continue;
    const a = stageIdxById.get(link.sourceId);
    const b = stageIdxById.get(link.targetId);
    if (a !== undefined && b !== undefined && a !== b) {
      stageLinkSrc.push(a);
      stageLinkDst.push(b);
      stageLinkStiff.push(0.065);
    } else if (a !== undefined) {
      recordEventEntity(link.targetId, link.sourceId);
    } else if (b !== undefined) {
      recordEventEntity(link.sourceId, link.targetId);
    }
  }

  const coPairCount = new Map<string, number>();
  for (const ents of eventEntityIds.values()) {
    const arr = [...ents];
    for (let i = 0; i < arr.length; i += 1) {
      for (let j = i + 1; j < arr.length; j += 1) {
        const a = stageIdxById.get(arr[i])!;
        const b = stageIdxById.get(arr[j])!;
        const lo = a < b ? a : b;
        const hi = a < b ? b : a;
        const key = `${lo}:${hi}`;
        coPairCount.set(key, (coPairCount.get(key) ?? 0) + 1);
      }
    }
  }
  for (const [key, count] of coPairCount) {
    const sep = key.indexOf(':');
    stageLinkSrc.push(Number(key.slice(0, sep)));
    stageLinkDst.push(Number(key.slice(sep + 1)));
    stageLinkStiff.push(Math.min(0.05, 0.02 + count * 0.01));
  }

  const stageSteps = Math.max(0, Math.floor(options.iterations ?? PRISM_DEFAULT_ITERATIONS));
  const useExactStage = stageCount <= EXACT_PAIRWISE_LIMIT;
  const stageOrder = new Int32Array(stageCount);
  for (let i = 0; i < stageCount; i += 1) stageOrder[i] = i;

  const applyStageRepulsion = (i: number, j: number): void => {
    let dx = sx[j] - sx[i];
    let dz = sz[j] - sz[i];
    if (dx === 0 && dz === 0) {
      dx = i < j ? 1 : -1;
      dz = 0.5;
    }
    const distSq = dx * dx + dz * dz + 160;
    const dist = Math.sqrt(distSq);
    const invDist = 1 / dist;
    let f = (7200 / distSq) * invDist;
    const minDist = sortedStage[i].radius + sortedStage[j].radius + 30;
    if (dist < minDist) {
      f += ((minDist - dist) * 0.28) * invDist;
    }
    svx[i] -= dx * f;
    svz[i] -= dz * f;
    svx[j] += dx * f;
    svz[j] += dz * f;
  };

  for (let iter = 0; iter < stageSteps; iter += 1) {
    if (useExactStage) {
      for (let i = 0; i < stageCount; i += 1) {
        for (let j = i + 1; j < stageCount; j += 1) applyStageRepulsion(i, j);
      }
    } else {
      if (iter % 6 === 0) stageOrder.sort((a, b) => sx[a] - sx[b] || a - b);
      const win = 10;
      const stride = Math.max(1, Math.floor(stageCount / 5));
      for (let k = 0; k < stageCount; k += 1) {
        const i = stageOrder[k];
        const end = Math.min(stageCount, k + 1 + win);
        for (let m = k + 1; m < end; m += 1) applyStageRepulsion(i, stageOrder[m]);
        for (let s = 1; s <= 5; s += 1) {
          const m = k + s * stride;
          if (m >= stageCount) break;
          if (m >= end) applyStageRepulsion(i, stageOrder[m]);
        }
      }
    }

    for (let l = 0; l < stageLinkSrc.length; l += 1) {
      const a = stageLinkSrc[l];
      const b = stageLinkDst[l];
      const dx = sx[b] - sx[a];
      const dz = sz[b] - sz[a];
      const dist = Math.hypot(dx, dz) || 1;
      const pull = ((dist - 92) / dist) * stageLinkStiff[l];
      svx[a] += dx * pull;
      svz[a] += dz * pull;
      svx[b] -= dx * pull;
      svz[b] -= dz * pull;
    }

    for (let i = 0; i < stageCount; i += 1) {
      if (i === selfIdx) {
        sx[i] = 0;
        sz[i] = 0;
        svx[i] = 0;
        svz[i] = 0;
        continue;
      }
      if (selfIdx >= 0) {
        const r = Math.hypot(sx[i], sz[i]) || 1;
        const radialErr = (stageTargetR[i] - r) * 0.07;
        svx[i] += (sx[i] / r) * radialErr;
        svz[i] += (sz[i] / r) * radialErr;
      } else {
        svx[i] -= sx[i] * 0.02;
        svz[i] -= sz[i] * 0.02;
      }
      svx[i] = clamp(svx[i] * 0.72, -20, 20);
      svz[i] = clamp(svz[i] * 0.72, -20, 20);
      sx[i] += svx[i];
      sz[i] += svz[i];
    }
  }

  for (let i = 0; i < stageCount; i += 1) {
    positions.set(sortedStage[i].id, { x: sx[i], y: stageY, z: sz[i] });
  }

  // Place upper ('canon') and lower ('subtext') event tiers vertically aligned over related entities
  const placeEventTier = (tierNodes: ReadonlyArray<Node3DInput>, y: number): void => {
    const m = tierNodes.length;
    if (m === 0) return;

    const ordered = tierNodes.slice().sort((a, b) => a.id.localeCompare(b.id));
    const ax = new Float64Array(m);
    const az = new Float64Array(m);
    const ex = new Float64Array(m);
    const ez = new Float64Array(m);

    let orphanIdx = 0;
    for (let i = 0; i < m; i += 1) {
      const ev = ordered[i];
      const relEnts = eventEntityIds.get(ev.id);
      if (relEnts && relEnts.size > 0) {
        let sumX = 0;
        let sumZ = 0;
        let count = 0;
        for (const entId of relEnts) {
          const p = positions.get(entId);
          if (!p) continue;
          sumX += p.x;
          sumZ += p.z;
          count += 1;
        }
        ax[i] = count > 0 ? sumX / count : 0;
        az[i] = count > 0 ? sumZ / count : 0;
      } else {
        const angle = orphanIdx * GOLDEN_ANGLE + hashUnit(ev.id, 7) * 0.25;
        const r = 140 + (orphanIdx % 3) * 34;
        ax[i] = Math.cos(angle) * r;
        az[i] = Math.sin(angle) * r;
        orphanIdx += 1;
      }
      const jitterAngle = hashUnit(ev.id, 11) * Math.PI * 2;
      const jitterR = 4 + hashUnit(ev.id, 17) * 6;
      ex[i] = ax[i] + Math.cos(jitterAngle) * jitterR;
      ez[i] = az[i] + Math.sin(jitterAngle) * jitterR;
    }

    // Lightweight same-tier XZ collision separation with anchor spring
    const tierOrder = new Int32Array(m);
    for (let i = 0; i < m; i += 1) tierOrder[i] = i;
    const useExactTier = m <= EXACT_PAIRWISE_LIMIT;

    const separatePair = (i: number, j: number): void => {
      let dx = ex[j] - ex[i];
      let dz = ez[j] - ez[i];
      let dist = Math.hypot(dx, dz);
      const minDist = ordered[i].radius + ordered[j].radius + 20;
      if (dist >= minDist) return;
      if (dist < 1e-4) {
        const a = hashUnit(ordered[i].id, j) * Math.PI * 2;
        dx = Math.cos(a);
        dz = Math.sin(a);
        dist = 1;
      }
      const push = (minDist - dist) * 0.35;
      const nx = dx / dist;
      const nz = dz / dist;
      ex[i] -= nx * push;
      ez[i] -= nz * push;
      ex[j] += nx * push;
      ez[j] += nz * push;
    };

    for (let iter = 0; iter < 14; iter += 1) {
      if (useExactTier) {
        for (let i = 0; i < m; i += 1) {
          for (let j = i + 1; j < m; j += 1) separatePair(i, j);
        }
      } else {
        if (iter % 5 === 0) tierOrder.sort((a, b) => ex[a] - ex[b] || a - b);
        for (let k = 0; k < m; k += 1) {
          const i = tierOrder[k];
          const end = Math.min(m, k + 1 + 10);
          for (let q = k + 1; q < end; q += 1) separatePair(i, tierOrder[q]);
        }
      }

      for (let i = 0; i < m; i += 1) {
        ex[i] += (ax[i] - ex[i]) * 0.14;
        ez[i] += (az[i] - ez[i]) * 0.14;
      }
    }

    for (let i = 0; i < m; i += 1) {
      positions.set(ordered[i].id, { x: ex[i], y, z: ez[i] });
    }
  };

  placeEventTier(canonNodes, canonY);
  placeEventTier(subtextNodes, subtextY);

  // Vertical plumb lines anchoring upper/lower events to middle stage plane
  const plumbLines: PrismPlumbLine3D[] = [];
  for (let i = 0; i < canonNodes.length; i += 1) {
    const pos = positions.get(canonNodes[i].id)!;
    plumbLines.push({
      eventId: canonNodes[i].id,
      tier: 'canon',
      from: { ...pos },
      to: { x: pos.x, y: stageY, z: pos.z },
    });
  }
  for (let i = 0; i < subtextNodes.length; i += 1) {
    const pos = positions.get(subtextNodes[i].id)!;
    plumbLines.push({
      eventId: subtextNodes[i].id,
      tier: 'subtext',
      from: { ...pos },
      to: { x: pos.x, y: stageY, z: pos.z },
    });
  }

  // Three horizontal glass tier planes
  let maxAbsX = 0;
  let maxAbsZ = 0;
  for (const pos of positions.values()) {
    const ax = Math.abs(pos.x);
    const az = Math.abs(pos.z);
    if (ax > maxAbsX) maxAbsX = ax;
    if (az > maxAbsZ) maxAbsZ = az;
  }
  const halfW = Math.max(210, maxAbsX + 56);
  const halfD = Math.max(170, maxAbsZ + 56);
  const tierDefs: Array<{ tier: EpistemicPrismTier; y: number }> = [
    { tier: 'canon', y: canonY },
    { tier: 'stage', y: stageY },
    { tier: 'subtext', y: subtextY },
  ];
  const tiers: PrismTierPlane3D[] = tierDefs.map(({ tier, y }) => ({
    tier,
    y,
    width: halfW * 2,
    depth: halfD * 2,
    corners: [
      { x: -halfW, y, z: -halfD },
      { x: halfW, y, z: -halfD },
      { x: halfW, y, z: halfD },
      { x: -halfW, y, z: halfD },
    ],
  }));

  return {
    positions,
    tiers,
    plumbLines,
    nodeTierById,
    epistemicById,
    rifts,
  };
}

export function buildCurve3D(
  p0: Vec3,
  p1: Vec3,
  mode: Graph3DLayoutMode,
  options: BuildCurve3DOptions = {},
): Vec3[] {
  const segments = Math.max(2, Math.floor(options.segments ?? 12));
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const dz = p1.z - p0.z;
  const len = Math.hypot(dx, dy, dz);
  if (len <= 1e-4) {
    return [{ ...p0 }, { ...p1 }];
  }

  const tangent: Vec3 = { x: dx / len, y: dy / len, z: dz / len };
  const refUp: Vec3 =
    Math.abs(tangent.y) < 0.92 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
  const binormal = normalize3D(cross3D(tangent, refUp), { x: 1, y: 0, z: 0 });
  const normal = normalize3D(cross3D(binormal, tangent), { x: 0, y: 1, z: 0 });

  const mid: Vec3 = {
    x: (p0.x + p1.x) * 0.5,
    y: (p0.y + p1.y) * 0.5,
    z: (p0.z + p1.z) * 0.5,
  };
  const center = options.center ?? { x: 0, y: 0, z: 0 };
  const offsetDist = (options.curveOffset ?? 0) * Math.min(46, Math.max(18, len * 0.16));
  const covenantBoost = options.isCovenant ? 1.35 : 1;

  if (mode === 'prism' && (options.isCrossTier || Math.abs(dy) > 32)) {
    const c1: Vec3 = {
      x: p0.x + dx * 0.28 + binormal.x * offsetDist,
      y: p0.y + dy * 0.08,
      z: p0.z + dz * 0.28 + binormal.z * offsetDist,
    };
    const c2: Vec3 = {
      x: p0.x + dx * 0.72 + binormal.x * offsetDist,
      y: p0.y + dy * 0.92,
      z: p0.z + dz * 0.72 + binormal.z * offsetDist,
    };
    const pts: Vec3[] = [];
    for (let s = 0; s <= segments; s += 1) {
      const t = s / segments;
      const omt = 1 - t;
      const omt2 = omt * omt;
      const t2 = t * t;
      pts.push({
        x: omt2 * omt * p0.x + 3 * omt2 * t * c1.x + 3 * omt * t2 * c2.x + t2 * t * p1.x,
        y: omt2 * omt * p0.y + 3 * omt2 * t * c1.y + 3 * omt * t2 * c2.y + t2 * t * p1.y,
        z: omt2 * omt * p0.z + 3 * omt2 * t * c1.z + 3 * omt * t2 * c2.z + t2 * t * p1.z,
      });
    }
    return pts;
  }

  let archDir: Vec3;
  let archMag: number;
  if (mode === 'orrery') {
    archDir = normalize3D(
      { x: mid.x - center.x, y: mid.y - center.y, z: mid.z - center.z },
      normal,
    );
    archMag = Math.min(54, len * 0.18) * covenantBoost;
  } else if (mode === 'loom') {
    archDir = normalize3D(
      { x: mid.x - center.x, y: 0, z: mid.z - center.z },
      normal,
    );
    archMag = Math.min(48, len * 0.16) * covenantBoost;
  } else {
    archDir = { x: 0, y: mid.y < -10 ? -1 : 1, z: 0 };
    archMag = Math.min(34, len * 0.14) * covenantBoost;
  }

  const ctrl: Vec3 = {
    x: mid.x + archDir.x * archMag + binormal.x * offsetDist,
    y: mid.y + archDir.y * archMag + binormal.y * offsetDist,
    z: mid.z + archDir.z * archMag + binormal.z * offsetDist,
  };

  const pts: Vec3[] = [];
  for (let s = 0; s <= segments; s += 1) {
    const t = s / segments;
    const omt = 1 - t;
    pts.push({
      x: omt * omt * p0.x + 2 * omt * t * ctrl.x + t * t * p1.x,
      y: omt * omt * p0.y + 2 * omt * t * ctrl.y + t * t * p1.y,
      z: omt * omt * p0.z + 2 * omt * t * ctrl.z + t * t * p1.z,
    });
  }
  return pts;
}

export function computeCausalityHighlight(
  focusId: string | null,
  links: ReadonlyArray<Link3DInput>,
  maxHops = 3,
): CausalityHighlight3D | null {
  if (!focusId || maxHops <= 0) return null;

  const outgoing = new Map<string, Array<{ to: string; edgeId: string }>>();
  const incoming = new Map<string, Array<{ from: string; edgeId: string }>>();

  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.isInvalid || link.isParticipation) continue;
    if (!link.edgeKind || !CAUSAL_EDGE_KINDS.has(link.edgeKind)) continue;
    let outList = outgoing.get(link.sourceId);
    if (!outList) outgoing.set(link.sourceId, (outList = []));
    outList.push({ to: link.targetId, edgeId: link.id });

    let inList = incoming.get(link.targetId);
    if (!inList) incoming.set(link.targetId, (inList = []));
    inList.push({ from: link.sourceId, edgeId: link.id });
  }

  const upstreamNodes = new Set<string>();
  const downstreamNodes = new Set<string>();
  const causalEdges = new Set<string>();

  const downVisited = new Map<string, number>([[focusId, 0]]);
  const downQueue: Array<{ id: string; hop: number }> = [{ id: focusId, hop: 0 }];
  for (let q = 0; q < downQueue.length; q += 1) {
    const { id, hop } = downQueue[q];
    if (hop >= maxHops) continue;
    const edges = outgoing.get(id);
    if (!edges) continue;
    for (let i = 0; i < edges.length; i += 1) {
      const { to, edgeId } = edges[i];
      causalEdges.add(edgeId);
      if (to !== focusId) downstreamNodes.add(to);
      const prevHop = downVisited.get(to);
      if (prevHop === undefined || hop + 1 < prevHop) {
        downVisited.set(to, hop + 1);
        downQueue.push({ id: to, hop: hop + 1 });
      }
    }
  }

  const upVisited = new Map<string, number>([[focusId, 0]]);
  const upQueue: Array<{ id: string; hop: number }> = [{ id: focusId, hop: 0 }];
  for (let q = 0; q < upQueue.length; q += 1) {
    const { id, hop } = upQueue[q];
    if (hop >= maxHops) continue;
    const edges = incoming.get(id);
    if (!edges) continue;
    for (let i = 0; i < edges.length; i += 1) {
      const { from, edgeId } = edges[i];
      causalEdges.add(edgeId);
      if (from !== focusId) upstreamNodes.add(from);
      const prevHop = upVisited.get(from);
      if (prevHop === undefined || hop + 1 < prevHop) {
        upVisited.set(from, hop + 1);
        upQueue.push({ id: from, hop: hop + 1 });
      }
    }
  }

  if (causalEdges.size === 0) return null;
  return { upstreamNodes, downstreamNodes, causalEdges };
}

export function sortNodesBackToFront<T extends { depth: number }>(
  items: ReadonlyArray<T>,
): T[] {
  return [...items].sort((a, b) => b.depth - a.depth);
}

export function hitTestNodes3D(
  sx: number,
  sy: number,
  projectedNodes: ReadonlyArray<ProjectedNode3D & { radius: number }>,
  padPx = 4,
): string | null {
  let bestId: string | null = null;
  let bestDepth = Infinity;

  for (let i = projectedNodes.length - 1; i >= 0; i -= 1) {
    const node = projectedNodes[i];
    if (!node.visible) continue;
    const hitRadius = node.radius * node.scale + padPx;
    if (hitRadius <= 0) continue;
    const dx = sx - node.sx;
    const dy = sy - node.sy;
    if (dx * dx + dy * dy <= hitRadius * hitRadius && node.depth < bestDepth) {
      bestDepth = node.depth;
      bestId = node.id;
    }
  }

  return bestId;
}

function projectToSegment2D(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { dist: number; t: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return { dist: Math.hypot(px - x1, py - y1), t: 0 };
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return { dist: Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy)), t };
}

export function hitTestPolylines3D(
  sx: number,
  sy: number,
  polylines: ReadonlyArray<ProjectedPolylineLink3D>,
  thresholdPx = 8,
): string | null {
  let bestId: string | null = null;
  let bestDepth = Infinity;
  let bestDist = Infinity;

  for (let i = 0; i < polylines.length; i += 1) {
    const poly = polylines[i];
    if (poly.isParticipation || poly.points.length < 2) continue;

    let polyDist = Infinity;
    let polyDepth = Infinity;

    for (let k = 0; k < poly.points.length - 1; k += 1) {
      const a = poly.points[k];
      const b = poly.points[k + 1];
      if (a.visible === false || b.visible === false) continue;
      const { dist, t } = projectToSegment2D(sx, sy, a.sx, a.sy, b.sx, b.sy);
      if (dist > thresholdPx) continue;
      const segDepth = a.depth + (b.depth - a.depth) * t;
      if (
        segDepth < polyDepth - 1e-6 ||
        (Math.abs(segDepth - polyDepth) <= 1e-6 && dist < polyDist)
      ) {
        polyDist = dist;
        polyDepth = segDepth;
      }
    }

    if (polyDist > thresholdPx) continue;
    if (
      polyDepth < bestDepth - 1e-6 ||
      (Math.abs(polyDepth - bestDepth) <= 1e-6 && polyDist < bestDist)
    ) {
      bestDepth = polyDepth;
      bestDist = polyDist;
      bestId = poly.id;
    }
  }

  return bestId;
}

interface Box2D {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function boxesOverlap(a: Box2D, b: Box2D): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

function toBox(c: LabelCandidate3D): Box2D {
  const hw = c.width * 0.5;
  const hh = c.height * 0.5;
  return {
    minX: c.sx - hw,
    maxX: c.sx + hw,
    minY: c.sy - hh,
    maxY: c.sy + hh,
  };
}

export function selectVisibleLabels3D(
  candidates: ReadonlyArray<LabelCandidate3D>,
  maxLabels = DEFAULT_MAX_LABELS,
): Set<string> {
  const selected = new Set<string>();
  const placed: Box2D[] = [];
  const regulars: LabelCandidate3D[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    if (c.alwaysShow) {
      selected.add(c.id);
      placed.push(toBox(c));
    } else {
      regulars.push(c);
    }
  }

  regulars.sort(
    (a, b) => b.priority - a.priority || a.depth - b.depth || a.id.localeCompare(b.id),
  );

  for (let i = 0; i < regulars.length && selected.size < maxLabels; i += 1) {
    const c = regulars[i];
    const box = toBox(c);
    let collides = false;
    for (let j = 0; j < placed.length; j += 1) {
      if (boxesOverlap(box, placed[j])) {
        collides = true;
        break;
      }
    }
    if (!collides) {
      selected.add(c.id);
      placed.push(box);
    }
  }

  return selected;
}

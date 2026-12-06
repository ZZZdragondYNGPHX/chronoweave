export type Graph3DLayoutMode = 'strata' | 'cloud';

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
  x: number;
  y: number;
  z?: number;
  radius: number;
  floorMin: number;
  floorMax: number;
  degree: number;
  priority?: number;
}

export interface Link3DInput {
  id: string;
  sourceId: string;
  targetId: string;
  isParticipation?: boolean;
}

export interface ProjectedNode3D {
  id: string;
  sx: number;
  sy: number;
  depth: number;
  scale: number;
  visible: boolean;
  depthAlpha: number;
}

export interface ChapterStratumInput {
  id: string;
  title: string;
  floorStart: number;
  floorEnd: number;
  storyTimeSpan?: string;
}

export interface ChapterStratumPlane {
  id: string;
  title: string;
  floorStart: number;
  floorEnd: number;
  storyTimeSpan?: string;
  z: number;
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

const MAX_PITCH = 1.42;
const ORBIT_SENSITIVITY = 0.0065;
const DEFAULT_MIN_DIST = 160;
const DEFAULT_MAX_DIST = 3200;
const NEAR_CLIP = 40;
const MIN_DEPTH_ALPHA = 0.28;
const DEFAULT_STRATA_MIN_SPAN = 180;
const DEFAULT_STRATA_MAX_SPAN = 480;
const DEFAULT_CLOUD_ITERATIONS = 24;
const CLOUD_EXACT_PAIRWISE_LIMIT = 64;
const CLOUD_LOCAL_WINDOW = 16;
const CLOUD_STRIDED_SAMPLES = 8;
const CLOUD_MAX_Z = 320;
const DEFAULT_MAX_LABELS = 48;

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
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function computeDepthAlpha(depth: number, camDistance: number): number {
  const rel = (depth - camDistance) / Math.max(camDistance, 1);
  const t = clamp((rel + 0.35) / 1.35, 0, 1);
  return 1 - t * (1 - MIN_DEPTH_ALPHA);
}

export function createDefaultCamera3D(mode: Graph3DLayoutMode = 'strata'): Camera3D {
  if (mode === 'cloud') {
    return {
      yaw: 0.45,
      pitch: 0.32,
      distance: 760,
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      fov: 680,
    };
  }
  return {
    yaw: 0.55,
    pitch: 0.42,
    distance: 760,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    fov: 680,
  };
}

export function orbitCamera3D(cam: Camera3D, deltaX: number, deltaY: number): Camera3D {
  return {
    ...cam,
    yaw: cam.yaw + deltaX * ORBIT_SENSITIVITY,
    pitch: clamp(cam.pitch + deltaY * ORBIT_SENSITIVITY, -MAX_PITCH, MAX_PITCH),
  };
}

export function panCamera3D(cam: Camera3D, deltaX: number, deltaY: number): Camera3D {
  const cosY = Math.cos(cam.yaw);
  const sinY = Math.sin(cam.yaw);
  const cosP = Math.cos(cam.pitch);
  const sinP = Math.sin(cam.pitch);
  const worldPerPx = cam.distance / Math.max(cam.fov, 1);

  // Camera right vector (rx, ry, rz) and screen-down vector (dx, dy, dz) in world space
  const rx = cosY;
  const ry = 0;
  const rz = -sinY;

  const dx = -sinP * sinY;
  const dy = cosP;
  const dz = -sinP * cosY;

  return {
    ...cam,
    targetX: cam.targetX - (deltaX * rx + deltaY * dx) * worldPerPx,
    targetY: cam.targetY - (deltaX * ry + deltaY * dy) * worldPerPx,
    targetZ: cam.targetZ - (deltaX * rz + deltaY * dz) * worldPerPx,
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
  points: ReadonlyArray<{ x: number; y: number; z: number }>,
  viewport: Viewport2D,
  cam?: Camera3D,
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

  let radius = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const d = Math.hypot(p.x - targetX, p.y - targetY, p.z - targetZ);
    if (d > radius) radius = d;
  }

  const minSide = Math.max(Math.min(viewport.width, viewport.height), 120);
  const halfView = minSide * 0.39;
  const effectiveRadius = Math.max(radius, 80);
  const requiredDist = effectiveRadius * (1 + base.fov / halfView);
  const distance = Math.max(DEFAULT_MIN_DIST, radius + NEAR_CLIP + 40, requiredDist);

  return {
    ...base,
    targetX,
    targetY,
    targetZ,
    distance,
  };
}

export function projectPoint3D(
  x: number,
  y: number,
  z: number,
  cam: Camera3D,
  viewport: Viewport2D,
): {
  sx: number;
  sy: number;
  depth: number;
  scale: number;
  visible: boolean;
  depthAlpha: number;
} {
  const dx = x - cam.targetX;
  const dy = y - cam.targetY;
  const dz = z - cam.targetZ;

  const cosY = Math.cos(cam.yaw);
  const sinY = Math.sin(cam.yaw);
  const x1 = dx * cosY - dz * sinY;
  const z1 = dx * sinY + dz * cosY;

  const cosP = Math.cos(cam.pitch);
  const sinP = Math.sin(cam.pitch);
  const cx = x1;
  const cy = dy * cosP - z1 * sinP;
  const cz = dy * sinP + z1 * cosP + cam.distance;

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
    sy: viewport.height * 0.5 + cy * scale,
    depth: cz,
    scale,
    visible: true,
    depthAlpha,
  };
}

export function computeStrataZMap(
  nodes: ReadonlyArray<Node3DInput>,
  chapters?: ReadonlyArray<ChapterStratumInput>,
  totalSpan?: number,
): {
  zById: Map<string, number>;
  strataPlanes: ChapterStratumPlane[];
  minFloor: number;
  maxFloor: number;
} {
  const zById = new Map<string, number>();
  const validChapters = (chapters ?? []).filter(
    (ch) =>
      Number.isFinite(ch.floorStart) &&
      Number.isFinite(ch.floorEnd) &&
      ch.floorEnd >= ch.floorStart,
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
  const span =
    totalSpan !== undefined
      ? Math.max(0, totalSpan)
      : clamp(DEFAULT_STRATA_MIN_SPAN + floorRange * 8, DEFAULT_STRATA_MIN_SPAN, DEFAULT_STRATA_MAX_SPAN);

  const floorToZ = (floor: number): number => {
    if (floorRange <= 0 || span === 0) return 0;
    return ((floor - minFloor) / floorRange - 0.5) * span;
  };

  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    const lo = Math.min(n.floorMin, n.floorMax);
    const hi = Math.max(n.floorMin, n.floorMax);
    const activeFloor = n.nodeType === 'event' ? (lo + hi) * 0.5 : lo * 0.35 + hi * 0.65;
    zById.set(n.id, floorToZ(activeFloor));
  }

  const strataPlanes: ChapterStratumPlane[] = validChapters
    .slice()
    .sort((a, b) => a.floorStart - b.floorStart || a.floorEnd - b.floorEnd || a.id.localeCompare(b.id))
    .map((ch) => ({
      id: ch.id,
      title: ch.title,
      floorStart: ch.floorStart,
      floorEnd: ch.floorEnd,
      ...(ch.storyTimeSpan !== undefined ? { storyTimeSpan: ch.storyTimeSpan } : {}),
      z: floorToZ((ch.floorStart + ch.floorEnd) * 0.5),
    }));

  return { zById, strataPlanes, minFloor, maxFloor };
}

export function stepCloudZLayout(
  nodes: ReadonlyArray<Node3DInput>,
  links: ReadonlyArray<Link3DInput>,
  prevZ?: ReadonlyMap<string, number>,
  iterations = DEFAULT_CLOUD_ITERATIONS,
): Map<string, number> {
  const n = nodes.length;
  const result = new Map<string, number>();
  if (n === 0) return result;

  const idToIdx = new Map<string, number>();
  const z = new Float64Array(n);
  const vz = new Float64Array(n);
  const initSpread = Math.min(220, 80 + Math.sqrt(n) * 14);

  for (let i = 0; i < n; i += 1) {
    const node = nodes[i];
    idToIdx.set(node.id, i);
    const cached = prevZ?.get(node.id);
    if (cached !== undefined && Number.isFinite(cached)) {
      z[i] = cached;
    } else if (node.z !== undefined && Number.isFinite(node.z)) {
      z[i] = node.z;
    } else {
      const unit = (hashId(node.id) + 0.5) / 4294967296 - 0.5;
      z[i] = unit * 2 * initSpread;
    }
  }

  const steps = Math.max(0, Math.floor(iterations));
  if (steps === 0) {
    for (let i = 0; i < n; i += 1) {
      result.set(nodes[i].id, z[i]);
    }
    return result;
  }

  const resolvedSrc: number[] = [];
  const resolvedDst: number[] = [];
  const resolvedStrength: number[] = [];
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    const a = idToIdx.get(link.sourceId);
    const b = idToIdx.get(link.targetId);
    if (a === undefined || b === undefined || a === b) continue;
    resolvedSrc.push(a);
    resolvedDst.push(b);
    resolvedStrength.push(link.isParticipation ? 0.06 : 0.14);
  }

  const useExactPairwise = n <= CLOUD_EXACT_PAIRWISE_LIMIT;
  const orderByX = new Int32Array(n);
  if (!useExactPairwise) {
    for (let i = 0; i < n; i += 1) orderByX[i] = i;
    orderByX.sort(
      (a, b) =>
        nodes[a].x - nodes[b].x ||
        nodes[a].y - nodes[b].y ||
        nodes[a].id.localeCompare(nodes[b].id),
    );
  }

  const strideStep = Math.max(1, Math.floor(n / CLOUD_STRIDED_SAMPLES));
  const repulsionK = 16000;
  const centerGravity = 0.025;
  const damping = 0.72;
  const maxStep = 28;

  const applyRepulsion = (i: number, j: number): void => {
    const dx = nodes[j].x - nodes[i].x;
    const dy = nodes[j].y - nodes[i].y;
    let dz = z[j] - z[i];
    if (dz === 0) dz = i < j ? 1 : -1;
    const distSq = dx * dx + dy * dy + dz * dz + 400;
    const force = (repulsionK * dz) / (distSq * Math.sqrt(distSq));
    vz[i] -= force;
    vz[j] += force;
  };

  for (let iter = 0; iter < steps; iter += 1) {
    if (useExactPairwise) {
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          applyRepulsion(i, j);
        }
      }
    } else {
      for (let k = 0; k < n; k += 1) {
        const i = orderByX[k];
        const localEnd = Math.min(n, k + 1 + CLOUD_LOCAL_WINDOW);
        for (let m = k + 1; m < localEnd; m += 1) {
          applyRepulsion(i, orderByX[m]);
        }
        for (let s = 1; s <= CLOUD_STRIDED_SAMPLES; s += 1) {
          const m = k + s * strideStep;
          if (m >= n) break;
          if (m >= localEnd) {
            applyRepulsion(i, orderByX[m]);
          }
        }
      }
    }

    for (let l = 0; l < resolvedSrc.length; l += 1) {
      const a = resolvedSrc[l];
      const b = resolvedDst[l];
      const pull = (z[b] - z[a]) * resolvedStrength[l];
      vz[a] += pull;
      vz[b] -= pull;
    }

    for (let i = 0; i < n; i += 1) {
      vz[i] = clamp((vz[i] - z[i] * centerGravity) * damping, -maxStep, maxStep);
      z[i] = clamp(z[i] + vz[i], -CLOUD_MAX_Z, CLOUD_MAX_Z);
    }
  }

  for (let i = 0; i < n; i += 1) {
    result.set(nodes[i].id, z[i]);
  }
  return result;
}

export function sortNodesBackToFront<T extends { depth: number }>(items: ReadonlyArray<T>): T[] {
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

export function hitTestLinks3D(
  sx: number,
  sy: number,
  links: ReadonlyArray<{
    id: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    depth: number;
    isParticipation?: boolean;
  }>,
  thresholdPx = 8,
): string | null {
  let bestId: string | null = null;
  let bestDepth = Infinity;
  let bestDist = Infinity;

  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.isParticipation) continue;
    const dist = distToSegment(sx, sy, link.x1, link.y1, link.x2, link.y2);
    if (dist > thresholdPx) continue;
    if (
      link.depth < bestDepth - 1e-6 ||
      (Math.abs(link.depth - bestDepth) <= 1e-6 && dist < bestDist)
    ) {
      bestDepth = link.depth;
      bestDist = dist;
      bestId = link.id;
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

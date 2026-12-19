import type {
  CovenantKnowledgeStatus,
  EntityKind,
  ManuscriptTheme,
  ProjectedTimeline,
} from '../../types';
import {
  buildCurve3D,
  computeCausalityHighlight,
  projectPoint3D,
  selectVisibleLabels3D,
  sortNodesBackToFront,
  type ActorEpistemicStatus,
  type Camera3D,
  type CausalityHighlight3D,
  type Graph3DLayoutMode,
  type LabelCandidate3D,
  type Link3DInput,
  type LoomLayoutResult,
  type OrreryLayoutResult,
  type OrreryRing3D,
  type PrismLayoutResult,
  type ProjectedNode3D,
  type ProjectedPoint3D,
  type ProjectedPolylineLink3D,
  type Vec3,
  type Viewport2D,
} from './graph3d';
import type { GraphSelection, VisibleLinkData, VisibleNodeData } from './graphVisibility';
import { COVENANT_KNOWLEDGE_LABELS } from './labels';

export interface CanvasPalette {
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
  covenant: string;
  covenantGlow: string;
  covenantPillBg: string;
  edgeDefault: string;
  selectionRing: string;
}

export interface CovenantCanvasArc3D {
  id: string;
  covenantId: string;
  title: string;
  sourceId: string;
  targetId: string;
  status: Exclude<CovenantKnowledgeStatus, 'revoked'>;
  acquiredAtFloor: number;
  isAwaiting: boolean;
  curveOffset: number;
}

export interface ProjectedNode3DRender<TNode extends VisibleNodeData = VisibleNodeData>
  extends ProjectedNode3D {
  radius: number;
  visualRadius: number;
  simNode: TNode;
}

export interface ProjectedLink3DRender<TLink extends VisibleLinkData = VisibleLinkData>
  extends ProjectedPolylineLink3D {
  simLink: TLink;
}

export interface LayoutSceneData3D {
  mode: Graph3DLayoutMode;
  loom?: LoomLayoutResult;
  orrery?: OrreryLayoutResult;
  prism?: PrismLayoutResult;
}

export interface Render3DCanvasParams<
  TNode extends VisibleNodeData = VisibleNodeData,
  TLink extends VisibleLinkData = VisibleLinkData,
> {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  time: number;
  theme: ManuscriptTheme;
  pal: CanvasPalette;
  cam3d: Camera3D;
  mode: Graph3DLayoutMode;
  archAlpha: number;
  nodes: ReadonlyArray<TNode>;
  links: ReadonlyArray<TLink>;
  positions: ReadonlyMap<string, Vec3>;
  sceneData: LayoutSceneData3D | null;
  maxFloor: number | null;
  timeline?: ProjectedTimeline;
  prismActorId: string | null;
  prismActorLabel: string | null;
  spot: {
    primaryId: string;
    hop1Nodes: Set<string>;
    hop2Nodes: Set<string>;
    hotEdges: Set<string>;
  } | null;
  sel: GraphSelection;
  hov: { id: string | null; kind: 'node' | 'edge' | null };
  xray: {
    enabled: boolean;
    sets: { seeds: Set<string>; activeNodes: Set<string>; activeEdges: Set<string> };
  };
  covenantLayer: {
    enabled: boolean;
    arcs: ReadonlyArray<CovenantCanvasArc3D>;
    nodeIds: ReadonlySet<string>;
  };
  causality?: CausalityHighlight3D | null;
  reducedMotion?: boolean;
}

export interface Render3DCanvasResult<
  TNode extends VisibleNodeData = VisibleNodeData,
  TLink extends VisibleLinkData = VisibleLinkData,
> {
  projectedNodes: ProjectedNode3DRender<TNode>[];
  projectedLinks: ProjectedLink3DRender<TLink>[];
  hasVisibleAnimation: boolean;
}

interface Palette3D {
  brass: string;
  brassBright: string;
  brassDark: string;
  brassGlow: string;
  atmoArc: string;
  worldline: Record<EntityKind, string>;
  worldlineFallback: string;
  tierCanonFill: string;
  tierCanonStroke: string;
  tierCanonGrid: string;
  tierCanonText: string;
  tierStageFill: string;
  tierStageStroke: string;
  tierStageGrid: string;
  tierStageText: string;
  tierSubtextFill: string;
  tierSubtextStroke: string;
  tierSubtextGrid: string;
  tierSubtextText: string;
  riftPrimary: string;
  riftAccent: string;
  riftGlow: string;
  causalUp: string;
  causalDown: string;
  entityLit: string;
  entityMid: string;
  entityShade: string;
  eventLit: string;
  eventShade: string;
  eventBevel: string;
  unawareFill: string;
  unawareStroke: string;
  nodeShadow: string;
  plaqueBg: string;
}

function getPalette3D(theme: ManuscriptTheme): Palette3D {
  if (theme === 'night_study') {
    return {
      brass: '#C9A45C',
      brassBright: '#EAD092',
      brassDark: '#7C612E',
      brassGlow: 'rgba(201, 164, 92, 0.28)',
      atmoArc: 'rgba(201, 164, 92, 0.065)',
      worldline: {
        character: '#6FA3B5',
        faction: '#D4A857',
        location: '#6EA382',
        item: '#D1895E',
        concept: '#B584B8',
      },
      worldlineFallback: '#A89984',
      tierCanonFill: 'rgba(218, 186, 120, 0.095)',
      tierCanonStroke: 'rgba(201, 164, 92, 0.48)',
      tierCanonGrid: 'rgba(201, 164, 92, 0.11)',
      tierCanonText: '#DFC07C',
      tierStageFill: 'rgba(54, 46, 37, 0.42)',
      tierStageStroke: 'rgba(168, 153, 132, 0.36)',
      tierStageGrid: 'rgba(168, 153, 132, 0.09)',
      tierStageText: '#C8B9A2',
      tierSubtextFill: 'rgba(92, 58, 96, 0.18)',
      tierSubtextStroke: 'rgba(181, 132, 184, 0.48)',
      tierSubtextGrid: 'rgba(181, 132, 184, 0.11)',
      tierSubtextText: '#CCA0CF',
      riftPrimary: '#C58EC9',
      riftAccent: '#EBC066',
      riftGlow: 'rgba(181, 132, 184, 0.36)',
      causalUp: '#E5AA4E',
      causalDown: '#E27D5A',
      entityLit: '#97C8D9',
      entityMid: '#283C43',
      entityShade: '#152227',
      eventLit: '#54352B',
      eventShade: '#2C1B15',
      eventBevel: 'rgba(244, 198, 174, 0.26)',
      unawareFill: '#292521',
      unawareStroke: '#6D655B',
      nodeShadow: 'rgba(0, 0, 0, 0.36)',
      plaqueBg: 'rgba(34, 29, 23, 0.88)',
    };
  }
  return {
    brass: '#A67C37',
    brassBright: '#CE9F4E',
    brassDark: '#73531F',
    brassGlow: 'rgba(166, 124, 55, 0.22)',
    atmoArc: 'rgba(148, 114, 62, 0.085)',
    worldline: {
      character: '#2C5266',
      faction: '#9B7028',
      location: '#3B6950',
      item: '#A4603A',
      concept: '#744F78',
    },
    worldlineFallback: '#756452',
    tierCanonFill: 'rgba(255, 250, 237, 0.46)',
    tierCanonStroke: 'rgba(166, 124, 55, 0.5)',
    tierCanonGrid: 'rgba(166, 124, 55, 0.11)',
    tierCanonText: '#785620',
    tierStageFill: 'rgba(238, 229, 211, 0.38)',
    tierStageStroke: 'rgba(117, 100, 82, 0.42)',
    tierStageGrid: 'rgba(117, 100, 82, 0.1)',
    tierStageText: '#4F4033',
    tierSubtextFill: 'rgba(92, 62, 95, 0.1)',
    tierSubtextStroke: 'rgba(122, 75, 123, 0.44)',
    tierSubtextGrid: 'rgba(122, 75, 123, 0.1)',
    tierSubtextText: '#6A3F6D',
    riftPrimary: '#7A4B7B',
    riftAccent: '#C88A2B',
    riftGlow: 'rgba(122, 75, 123, 0.28)',
    causalUp: '#B87424',
    causalDown: '#B64C32',
    entityLit: '#FFFFFF',
    entityMid: '#E8EFF1',
    entityShade: '#C1D1D6',
    eventLit: '#FFF6F0',
    eventShade: '#E3C7BA',
    eventBevel: 'rgba(255, 252, 248, 0.62)',
    unawareFill: '#E3DDD2',
    unawareStroke: '#9A8F82',
    nodeShadow: 'rgba(54, 38, 20, 0.16)',
    plaqueBg: 'rgba(251, 247, 240, 0.9)',
  };
}

export interface SharedAtlasTokens {
  brass: string;
  brassBright: string;
  brassGlow: string;
  worldline: Record<EntityKind, string>;
  worldlineFallback: string;
  riftPrimary: string;
  riftAccent: string;
  riftGlow: string;
  causalUp: string;
  causalDown: string;
  entityLit: string;
  entityMid: string;
  entityShade: string;
  eventLit: string;
  eventShade: string;
  unawareFill: string;
  unawareStroke: string;
}

export function getSharedAtlasTokens(theme: ManuscriptTheme): SharedAtlasTokens {
  const p3 = getPalette3D(theme);
  return {
    brass: p3.brass,
    brassBright: p3.brassBright,
    brassGlow: p3.brassGlow,
    worldline: p3.worldline,
    worldlineFallback: p3.worldlineFallback,
    riftPrimary: p3.riftPrimary,
    riftAccent: p3.riftAccent,
    riftGlow: p3.riftGlow,
    causalUp: p3.causalUp,
    causalDown: p3.causalDown,
    entityLit: p3.entityLit,
    entityMid: p3.entityMid,
    entityShade: p3.entityShade,
    eventLit: p3.eventLit,
    eventShade: p3.eventShade,
    unawareFill: p3.unawareFill,
    unawareStroke: p3.unawareStroke,
  };
}

export interface QuadBezierArrowTip {
  x: number;
  y: number;
  angle: number;
  t: number;
}

/**
 * Find the exact tip position and tangent angle on a quadratic Bézier curve
 * at distance `targetRadius + 3` from the target center (zero-allocation).
 */
export function resolveQuadBezierArrowTip(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  srcRadius: number,
  targetRadius: number,
): QuadBezierArrowTip | null {
  const chord = Math.hypot(x1 - x0, y1 - y0);
  if (chord <= srcRadius + targetRadius + 8) return null;

  const stopDist = targetRadius + 3;
  let lo = 0.1;
  let hi = 1.0;
  let bracketed = false;

  // Coarse step backward from t = 1 to t = 0.1
  for (let i = 1; i <= 6; i += 1) {
    const t = Math.max(0.1, 1 - i * 0.15);
    const mt = 1 - t;
    const px = mt * mt * x0 + 2 * mt * t * cx + t * t * x1;
    const py = mt * mt * y0 + 2 * mt * t * cy + t * t * y1;
    if (Math.hypot(px - x1, py - y1) >= stopDist) {
      lo = t;
      bracketed = true;
      break;
    }
    hi = t;
  }

  if (!bracketed) {
    const mt = 0.9;
    const px = mt * mt * x0 + 2 * mt * 0.1 * cx + 0.01 * x1;
    const py = mt * mt * y0 + 2 * mt * 0.1 * cy + 0.01 * y1;
    if (Math.hypot(px - x1, py - y1) < stopDist) return null;
    lo = 0.1;
  }

  // Local bisection (8 iterations -> ~0.0006 t precision)
  for (let i = 0; i < 8; i += 1) {
    const mid = (lo + hi) * 0.5;
    const mt = 1 - mid;
    const px = mt * mt * x0 + 2 * mt * mid * cx + mid * mid * x1;
    const py = mt * mt * y0 + 2 * mt * mid * cy + mid * mid * y1;
    if (Math.hypot(px - x1, py - y1) >= stopDist) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const t = (lo + hi) * 0.5;
  const mt = 1 - t;
  const x = mt * mt * x0 + 2 * mt * t * cx + t * t * x1;
  const y = mt * mt * y0 + 2 * mt * t * cy + t * t * y1;

  let dx = 2 * mt * (cx - x0) + 2 * t * (x1 - cx);
  let dy = 2 * mt * (cy - y0) + 2 * t * (y1 - cy);
  if (dx * dx + dy * dy < 1e-8) {
    dx = x1 - x0;
    dy = y1 - y0;
  }

  return { x, y, angle: Math.atan2(dy, dx), t };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, x1 - minX) &&
    clip(dx, maxX - x1) &&
    clip(-dy, y1 - minY) &&
    clip(dy, maxY - y1) &&
    t0 <= t1
  );
}

export function isPointInViewport(
  sx: number,
  sy: number,
  w: number,
  h: number,
  pad = 0,
): boolean {
  const r = Math.max(0, pad);
  const cx = clamp(sx, 0, w);
  const cy = clamp(sy, 0, h);
  const dx = sx - cx;
  const dy = sy - cy;
  return dx * dx + dy * dy <= r * r;
}

export function isPolylineInViewport(
  pts: ReadonlyArray<ProjectedPoint3D>,
  w: number,
  h: number,
  pad = 0,
): boolean {
  const minX = -pad;
  const minY = -pad;
  const maxX = w + pad;
  const maxY = h + pad;
  let prevVisible: ProjectedPoint3D | null = null;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (!p.visible) {
      prevVisible = null;
      continue;
    }
    if (p.sx >= minX && p.sx <= maxX && p.sy >= minY && p.sy <= maxY) {
      return true;
    }
    if (
      prevVisible &&
      segmentIntersectsRect(prevVisible.sx, prevVisible.sy, p.sx, p.sy, minX, minY, maxX, maxY)
    ) {
      return true;
    }
    prevVisible = p;
  }
  return false;
}

function computeParallelFanOffset(idx: number, total: number): number {
  if (total <= 1) return 0;
  const maxFan = Math.min(3.2, 1.15 * ((total - 1) * 0.5));
  const step = (2 * maxFan) / (total - 1);
  return -maxFan + idx * step;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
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

function projectPolyline(
  points: ReadonlyArray<Vec3>,
  cam: Camera3D,
  viewport: Viewport2D,
): ProjectedPoint3D[] {
  const out: ProjectedPoint3D[] = new Array(points.length);
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    out[i] = projectPoint3D(p.x, p.y, p.z, cam, viewport);
  }
  return out;
}

function strokeProjectedPolyline(
  ctx: CanvasRenderingContext2D,
  pts: ReadonlyArray<ProjectedPoint3D>,
): boolean {
  let drew = false;
  let drawing = false;
  ctx.beginPath();
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (!p.visible) {
      drawing = false;
      continue;
    }
    if (!drawing) {
      ctx.moveTo(p.sx, p.sy);
      drawing = true;
    } else {
      ctx.lineTo(p.sx, p.sy);
      drew = true;
    }
  }
  if (drew) ctx.stroke();
  return drew;
}

function sampleProjectedPolylineAt(
  pts: ReadonlyArray<ProjectedPoint3D>,
  u: number,
): { sx: number; sy: number; scale: number; depthAlpha: number } | null {
  if (pts.length < 2) return null;
  const clamped = clamp(u, 0, 1);
  const fIdx = clamped * (pts.length - 1);
  const i0 = Math.min(pts.length - 2, Math.floor(fIdx));
  const frac = fIdx - i0;
  const a = pts[i0];
  const b = pts[i0 + 1];
  if (!a.visible || !b.visible) return null;
  return {
    sx: a.sx + (b.sx - a.sx) * frac,
    sy: a.sy + (b.sy - a.sy) * frac,
    scale: a.scale + (b.scale - a.scale) * frac,
    depthAlpha: a.depthAlpha + (b.depthAlpha - a.depthAlpha) * frac,
  };
}

function drawTravelingMotes(
  ctx: CanvasRenderingContext2D,
  pts: ReadonlyArray<ProjectedPoint3D>,
  time: number,
  color: string,
  glowColor: string,
  count: number,
  speed: number,
  baseRadius: number,
  alpha: number,
): void {
  for (let i = 0; i < count; i += 1) {
    const phase = (time * speed + i / count) % 1;
    const sample = sampleProjectedPolylineAt(pts, phase);
    if (!sample) continue;
    const r = clamp(baseRadius * sample.scale, 1.8, 5.2);
    const fade = Math.sin(phase * Math.PI);
    const a = alpha * sample.depthAlpha * (0.35 + 0.65 * fade);
    if (a <= 0.02) continue;

    ctx.save();
    ctx.globalAlpha = a * 0.55;
    ctx.fillStyle = glowColor;
    ctx.beginPath();
    ctx.arc(sample.sx, sample.sy, r * 2.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.globalAlpha = Math.min(1, a * 1.15);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(sample.sx, sample.sy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

function drawNibArrowOnPolyline(
  ctx: CanvasRenderingContext2D,
  pts: ReadonlyArray<ProjectedPoint3D>,
  dstRadiusPx: number,
  arrowLen: number,
  fillStyle: string,
): void {
  if (pts.length < 2) return;
  const last = pts[pts.length - 1];
  if (!last.visible) return;
  const pullBack = dstRadiusPx + 3.2;

  // Walk backwards along polyline to find point at distance pullBack from target center
  let acc = 0;
  let tipX = last.sx;
  let tipY = last.sy;
  let prevX = pts[pts.length - 2].sx;
  let prevY = pts[pts.length - 2].sy;
  let found = false;

  for (let i = pts.length - 1; i >= 1; i -= 1) {
    const cur = pts[i];
    const prv = pts[i - 1];
    if (!cur.visible || !prv.visible) break;
    const segLen = Math.hypot(cur.sx - prv.sx, cur.sy - prv.sy);
    if (acc + segLen >= pullBack && segLen > 1e-3) {
      const need = pullBack - acc;
      const ratio = need / segLen;
      tipX = cur.sx + (prv.sx - cur.sx) * ratio;
      tipY = cur.sy + (prv.sy - cur.sy) * ratio;
      prevX = prv.sx;
      prevY = prv.sy;
      found = true;
      break;
    }
    acc += segLen;
  }

  if (!found) return;
  const dx = tipX - prevX;
  const dy = tipY - prevY;
  if (Math.hypot(dx, dy) < 1) return;

  const angle = Math.atan2(dy, dx);
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(
    tipX - arrowLen * Math.cos(angle - Math.PI / 6.5),
    tipY - arrowLen * Math.sin(angle - Math.PI / 6.5),
  );
  ctx.lineTo(
    tipX - arrowLen * Math.cos(angle + Math.PI / 6.5),
    tipY - arrowLen * Math.sin(angle + Math.PI / 6.5),
  );
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();
}

function drawAtmosphericAstrolabeBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pal: CanvasPalette,
  p3: Palette3D,
  cam: Camera3D,
): void {
  // 1. Manuscript paper base
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  // 2. Soft archival vignette
  const vig = ctx.createRadialGradient(
    w * 0.5,
    h * 0.47,
    Math.min(w, h) * 0.22,
    w * 0.5,
    h * 0.5,
    Math.max(w, h) * 0.74,
  );
  vig.addColorStop(0, 'rgba(0,0,0,0)');
  vig.addColorStop(1, pal.vignette);
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, w, h);

  // 3. Restrained distant celestial latitude arcs (parallax with yaw/pitch)
  const cx = w * 0.5 + Math.sin(cam.yaw * 0.5) * 26;
  const cy = h * 0.5 + Math.sin(cam.pitch * 0.5) * 18;
  const baseR = Math.min(w, h) * 0.44;

  ctx.save();
  ctx.strokeStyle = p3.atmoArc;
  ctx.lineWidth = 0.9;
  for (let i = 0; i < 2; i += 1) {
    const rx = baseR * (0.9 + i * 0.34);
    const ry = rx * (0.42 + 0.14 * Math.abs(Math.sin(cam.pitch)));
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, -0.18 + i * 0.36 + cam.yaw * 0.08, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawHorizontalCircleXZ(
  ctx: CanvasRenderingContext2D,
  y: number,
  radius: number,
  segments: number,
  cam: Camera3D,
  viewport: Viewport2D,
  strokeStyle: string,
  lineWidth: number,
  alpha: number,
  dash: number[] = [],
): void {
  const pts: ProjectedPoint3D[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const theta = (i / segments) * Math.PI * 2;
    pts.push(projectPoint3D(Math.cos(theta) * radius, y, Math.sin(theta) * radius, cam, viewport));
  }
  ctx.save();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.globalAlpha = alpha;
  if (dash.length > 0) ctx.setLineDash(dash);
  strokeProjectedPolyline(ctx, pts);
  ctx.restore();
}

function drawLoomArchitecture(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  time: number,
  pulse: number,
  loom: LoomLayoutResult,
  archAlpha: number,
  pal: CanvasPalette,
  p3: Palette3D,
  cam: Camera3D,
  viewport: Viewport2D,
  maxFloor: number | null,
  timeline: ProjectedTimeline | undefined,
  focusedEntityId: string | null,
  spot: Render3DCanvasParams['spot'],
): { hasVisibleAnimation: boolean } {
  let hasVisibleAnimation = false;
  if (archAlpha <= 0.02) return { hasVisibleAnimation };

  // 1. Horizontal brass astrolabe compass pedestal at y = baseY - 28 (strictly XZ plane)
  const pedY = loom.baseY - 28;
  const pedR = loom.pedestalRadius;
  drawHorizontalCircleXZ(ctx, pedY, pedR, 64, cam, viewport, p3.brass, 1.35, 0.38 * archAlpha);
  drawHorizontalCircleXZ(
    ctx,
    pedY,
    pedR * 0.89,
    56,
    cam,
    viewport,
    p3.brass,
    0.85,
    0.25 * archAlpha,
  );
  drawHorizontalCircleXZ(
    ctx,
    pedY,
    pedR * 0.5,
    40,
    cam,
    viewport,
    p3.brass,
    0.75,
    0.16 * archAlpha,
    [3, 5],
  );

  // 12 zodiac/hour ticks + 4 cardinal compass rose needles on XZ plane
  ctx.save();
  for (let i = 0; i < 12; i += 1) {
    const ang = (i / 12) * Math.PI * 2;
    const isCardinal = i % 3 === 0;
    const innerR = isCardinal ? pedR * 0.24 : pedR * 0.82;
    const outerR = isCardinal ? pedR * 1.05 : pedR * 0.99;
    const pIn = projectPoint3D(Math.cos(ang) * innerR, pedY, Math.sin(ang) * innerR, cam, viewport);
    const pOut = projectPoint3D(
      Math.cos(ang) * outerR,
      pedY,
      Math.sin(ang) * outerR,
      cam,
      viewport,
    );
    if (!pIn.visible || !pOut.visible) continue;
    const a = clamp(((pIn.depthAlpha + pOut.depthAlpha) * 0.5) * (isCardinal ? 0.34 : 0.26), 0.08, 0.42) * archAlpha;
    ctx.strokeStyle = p3.brass;
    ctx.globalAlpha = a;
    ctx.lineWidth = isCardinal ? 1.1 : 0.8;
    ctx.beginPath();
    ctx.moveTo(pIn.sx, pIn.sy);
    ctx.lineTo(pOut.sx, pOut.sy);
    ctx.stroke();

    if (isCardinal) {
      const tip = projectPoint3D(
        Math.cos(ang) * (pedR * 1.07),
        pedY,
        Math.sin(ang) * (pedR * 1.07),
        cam,
        viewport,
      );
      if (tip.visible) {
        ctx.fillStyle = p3.brass;
        ctx.globalAlpha = a * 1.3;
        ctx.beginPath();
        ctx.arc(tip.sx, tip.sy, clamp(2.3 * tip.scale, 1.3, 3.2), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.restore();

  // 2. Central brass spiral time spine
  if (loom.spinePoints.length >= 2) {
    const spineProj = projectPolyline(loom.spinePoints, cam, viewport);
    ctx.save();
    ctx.strokeStyle = p3.brassGlow;
    ctx.lineWidth = 4.4;
    ctx.lineCap = 'round';
    ctx.globalAlpha = 0.55 * archAlpha;
    strokeProjectedPolyline(ctx, spineProj);

    ctx.strokeStyle = p3.brass;
    ctx.lineWidth = 1.35;
    ctx.globalAlpha = 0.56 * archAlpha;
    strokeProjectedPolyline(ctx, spineProj);

    // Engraved chronometer beads along spine
    const beadStep = Math.max(4, Math.floor(spineProj.length / 10));
    for (let i = 0; i < spineProj.length; i += beadStep) {
      const pt = spineProj[i];
      if (!pt.visible) continue;
      ctx.fillStyle = p3.brassBright;
      ctx.globalAlpha = clamp(pt.depthAlpha * 0.72, 0.2, 0.8) * archAlpha;
      ctx.beginPath();
      ctx.arc(pt.sx, pt.sy, clamp(2.4 * pt.scale, 1.4, 3.6), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // 3. Time wavefront golden halo at topY when scrubbing history (maxFloor !== null)
  if (maxFloor !== null) {
    const waveR = loom.pedestalRadius * 0.76;
    const waveSegments = 56;
    const wavePts: ProjectedPoint3D[] = [];
    for (let i = 0; i <= waveSegments; i += 1) {
      const theta = (i / waveSegments) * Math.PI * 2;
      wavePts.push(
        projectPoint3D(
          Math.cos(theta) * waveR,
          loom.topY,
          Math.sin(theta) * waveR,
          cam,
          viewport,
        ),
      );
    }
    if (isPolylineInViewport(wavePts, w, h, 8)) {
      hasVisibleAnimation = true;
      ctx.save();
      ctx.strokeStyle = p3.brassGlow;
      ctx.lineWidth = 4.5 + pulse * 1.8;
      ctx.globalAlpha = (0.45 + pulse * 0.22) * archAlpha;
      strokeProjectedPolyline(ctx, wavePts);

      ctx.strokeStyle = p3.brassBright;
      ctx.lineWidth = 1.35;
      ctx.globalAlpha = (0.68 + pulse * 0.22) * archAlpha;
      ctx.setLineDash([8, 4]);
      strokeProjectedPolyline(ctx, wavePts);
      ctx.restore();
    }
  }

  // 4. Entity woven worldlines
  for (let i = 0; i < loom.worldlines.length; i += 1) {
    const wl = loom.worldlines[i];
    if (wl.points.length < 2) continue;
    const pts = projectPolyline(wl.points, cam, viewport);
    const color = wl.entityKind ? p3.worldline[wl.entityKind] : p3.worldlineFallback;
    const isFocused = focusedEntityId === wl.entityId;
    const inSpot = !spot || spot.hop1Nodes.has(wl.entityId);

    let lineAlpha = 0.42;
    let width = 1.15;
    if (focusedEntityId) {
      if (isFocused) {
        lineAlpha = 0.9;
        width = 2.45;
      } else if (inSpot) {
        lineAlpha = 0.34;
        width = 1.1;
      } else {
        lineAlpha = 0.11;
        width = 0.85;
      }
    } else if (spot) {
      lineAlpha = inSpot ? 0.56 : 0.13;
      width = inSpot ? 1.45 : 0.9;
    }

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (isFocused) {
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.24 * archAlpha;
      ctx.lineWidth = 6.2;
      strokeProjectedPolyline(ctx, pts);
    }
    ctx.strokeStyle = color;
    ctx.globalAlpha = lineAlpha * archAlpha;
    ctx.lineWidth = width;
    strokeProjectedPolyline(ctx, pts);
    ctx.restore();
  }

  // 5. Open-loop amber upward threads
  if (loom.openLoopThreads.length > 0) {
    for (let i = 0; i < loom.openLoopThreads.length; i += 1) {
      const thread = loom.openLoopThreads[i];
      if (thread.points.length < 2) continue;
      const pts = projectPolyline(thread.points, cam, viewport);
      if (!isPolylineInViewport(pts, w, h, 8)) continue;
      hasVisibleAnimation = true;

      const isFocusedLoop = spot ? spot.hop1Nodes.has(thread.eventId) : true;
      const baseA = (isFocusedLoop ? 0.62 + pulse * 0.26 : 0.22) * archAlpha;

      ctx.save();
      ctx.strokeStyle = pal.loop;
      ctx.globalAlpha = baseA;
      ctx.lineWidth = isFocusedLoop ? 1.55 : 1.05;
      ctx.setLineDash([4.5, 4]);
      strokeProjectedPolyline(ctx, pts);
      ctx.setLineDash([]);

      // Breathing ember spark at unresolved top tip
      if (!thread.resolvedByEventId) {
        const tip = pts[pts.length - 1];
        if (tip.visible) {
          const sparkR = clamp((3.2 + pulse * 2.1) * tip.scale, 2.2, 6.2);
          ctx.fillStyle = pal.loop;
          ctx.globalAlpha = baseA * 0.35;
          ctx.beginPath();
          ctx.arc(tip.sx, tip.sy, sparkR * 2.1, 0, Math.PI * 2);
          ctx.fill();

          ctx.globalAlpha = Math.min(1, baseA * 1.15);
          ctx.beginPath();
          ctx.arc(tip.sx, tip.sy, sparkR * 0.85, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }
  }

  // 6. Chapter arcs & manuscript plaques (or fallback timeline milestones)
  const placedPlaqueYs: number[] = [];

  if (loom.chapterArcs.length > 0) {
    for (let i = 0; i < loom.chapterArcs.length; i += 1) {
      const ch = loom.chapterArcs[i];
      const arcProj = projectPolyline(ch.arcPoints, cam, viewport);
      const anchor = projectPoint3D(ch.anchor.x, ch.anchor.y, ch.anchor.z, cam, viewport);

      ctx.save();
      ctx.strokeStyle = p3.brass;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.56, 0.16, 0.62) * archAlpha;
      ctx.lineWidth = 1.65;
      ctx.lineCap = 'round';
      strokeProjectedPolyline(ctx, arcProj);
      ctx.restore();

      if (
        !anchor.visible ||
        anchor.sx < 14 ||
        anchor.sx > w - 14 ||
        anchor.sy < 22 ||
        anchor.sy > h - 22
      ) {
        continue;
      }
      if (placedPlaqueYs.some((py) => Math.abs(py - anchor.sy) < 22)) continue;
      placedPlaqueYs.push(anchor.sy);

      const rangeText =
        ch.floorStart === ch.floorEnd ? `#${ch.floorStart}` : `#${ch.floorStart}-${ch.floorEnd}`;
      const titleText = ch.title ? `${rangeText} ${truncateText(ch.title, 12)}` : rangeText;
      const spanText = ch.storyTimeSpan ? truncateText(ch.storyTimeSpan, 14) : '';

      ctx.save();
      ctx.font = `600 10.5px 'Noto Serif SC', 'PingFang SC', serif`;
      const tw1 = ctx.measureText(titleText).width;
      ctx.font = `500 9.5px 'JetBrains Mono', monospace`;
      const tw2 = spanText ? ctx.measureText(spanText).width : 0;
      const pillW = Math.max(tw1, tw2) + 14;
      const pillH = spanText ? 29 : 19;
      const onRight = anchor.sx >= w * 0.5;
      const px = onRight
        ? Math.min(w - pillW - 12, anchor.sx + 10)
        : Math.max(12, anchor.sx - pillW - 10);
      const py = clamp(anchor.sy, 26, h - 26);

      // Anchor brass pin & leader hairline
      ctx.fillStyle = p3.brass;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.85, 0.28, 0.9) * archAlpha;
      ctx.beginPath();
      ctx.arc(anchor.sx, anchor.sy, 2.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = p3.brass;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.4, 0.14, 0.45) * archAlpha;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(anchor.sx, anchor.sy);
      ctx.lineTo(onRight ? px : px + pillW, py);
      ctx.stroke();

      // Manuscript plaque
      ctx.fillStyle = p3.plaqueBg;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.9, 0.42, 0.94) * archAlpha;
      ctx.beginPath();
      ctx.roundRect(px, py - pillH * 0.5, pillW, pillH, 5);
      ctx.fill();

      ctx.strokeStyle = p3.brass;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.48, 0.18, 0.55) * archAlpha;
      ctx.lineWidth = 0.9;
      ctx.stroke();

      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.95, 0.45, 0.98) * archAlpha;
      ctx.fillStyle = pal.ink;
      ctx.font = `600 10.5px 'Noto Serif SC', 'PingFang SC', serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(titleText, px + 7, spanText ? py - 5.5 : py + 0.5);

      if (spanText) {
        ctx.fillStyle = pal.inkMuted;
        ctx.font = `500 9px 'JetBrains Mono', monospace`;
        ctx.fillText(spanText, px + 7, py + 7);
      }
      ctx.restore();
    }
  } else if (loom.milestones.length > 0) {
    for (let i = 0; i < loom.milestones.length; i += 1) {
      const m = loom.milestones[i];
      const anchor = projectPoint3D(m.anchor.x, m.anchor.y, m.anchor.z, cam, viewport);
      if (
        !anchor.visible ||
        anchor.sx < 14 ||
        anchor.sx > w - 14 ||
        anchor.sy < 22 ||
        anchor.sy > h - 22
      ) {
        continue;
      }
      if (placedPlaqueYs.some((py) => Math.abs(py - anchor.sy) < 20)) continue;
      placedPlaqueYs.push(anchor.sy);

      const clockLabel = timeline?.floorClocks?.get(m.floor)?.label;
      const text = clockLabel ? `#${m.floor} · ${truncateText(clockLabel, 10)}` : `#${m.floor}`;

      ctx.save();
      ctx.font = `500 10px 'JetBrains Mono', 'PingFang SC', monospace`;
      const tw = ctx.measureText(text).width;
      const pillW = tw + 12;
      const pillH = 17;
      const onRight = anchor.sx >= w * 0.5;
      const px = onRight
        ? Math.min(w - pillW - 12, anchor.sx + 9)
        : Math.max(12, anchor.sx - pillW - 9);
      const py = clamp(anchor.sy, 22, h - 22);

      ctx.fillStyle = p3.brass;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.72, 0.25, 0.8) * archAlpha;
      ctx.beginPath();
      ctx.arc(anchor.sx, anchor.sy, 2.2, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = p3.plaqueBg;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.85, 0.38, 0.9) * archAlpha;
      ctx.beginPath();
      ctx.roundRect(px, py - pillH * 0.5, pillW, pillH, 4);
      ctx.fill();
      ctx.strokeStyle = p3.brass;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.36, 0.14, 0.42) * archAlpha;
      ctx.lineWidth = 0.8;
      ctx.stroke();

      ctx.fillStyle = pal.inkMuted;
      ctx.globalAlpha = clamp(anchor.depthAlpha * 0.92, 0.42, 0.96) * archAlpha;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, px + 6, py + 0.5);
      ctx.restore();
    }
  }

  // Subtle slow shimmer on wavefront if active; suppress unused time warning
  void time;
  return { hasVisibleAnimation };
}

function drawArmillaryRingHalf(
  ctx: CanvasRenderingContext2D,
  ring: OrreryRing3D,
  centerDepth: number,
  half: 'back' | 'front',
  archAlpha: number,
  p3: Palette3D,
  cam: Camera3D,
  viewport: Viewport2D,
): void {
  const projPts = projectPolyline(ring.points, cam, viewport);
  const isFront = half === 'front';

  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = isFront ? p3.brass : p3.brassDark;
  ctx.lineWidth = isFront ? 1.55 : 0.95;
  ctx.globalAlpha = (isFront ? 0.54 : 0.19) * archAlpha;

  ctx.beginPath();
  let drawing = false;
  for (let i = 0; i < projPts.length - 1; i += 1) {
    const a = projPts[i];
    const b = projPts[i + 1];
    if (!a.visible || !b.visible) {
      drawing = false;
      continue;
    }
    const segDepth = (a.depth + b.depth) * 0.5;
    const match = isFront ? segDepth <= centerDepth : segDepth > centerDepth;
    if (!match) {
      drawing = false;
      continue;
    }
    if (!drawing) {
      ctx.moveTo(a.sx, a.sy);
      drawing = true;
    }
    ctx.lineTo(b.sx, b.sy);
  }
  ctx.stroke();

  // Graduated ticks & serif cardinal/Roman numerals
  for (let i = 0; i < ring.ticks.length; i += 1) {
    const tk = ring.ticks[i];
    const pIn = projectPoint3D(tk.inner.x, tk.inner.y, tk.inner.z, cam, viewport);
    const pOut = projectPoint3D(tk.outer.x, tk.outer.y, tk.outer.z, cam, viewport);
    if (!pIn.visible || !pOut.visible) continue;
    const avgDepth = (pIn.depth + pOut.depth) * 0.5;
    const match = isFront ? avgDepth <= centerDepth : avgDepth > centerDepth;
    if (!match) continue;

    ctx.strokeStyle = isFront ? p3.brassBright : p3.brassDark;
    ctx.globalAlpha = (isFront ? (tk.major ? 0.68 : 0.42) : tk.major ? 0.22 : 0.13) * archAlpha;
    ctx.lineWidth = tk.major ? 1.35 : 0.8;
    ctx.beginPath();
    ctx.moveTo(pIn.sx, pIn.sy);
    ctx.lineTo(pOut.sx, pOut.sy);
    ctx.stroke();

    if (tk.label) {
      const dx = pOut.sx - pIn.sx;
      const dy = pOut.sy - pIn.sy;
      const len = Math.hypot(dx, dy) || 1;
      const lx = pOut.sx + (dx / len) * 9;
      const ly = pOut.sy + (dy / len) * 9;
      ctx.fillStyle = isFront ? p3.brass : p3.brassDark;
      ctx.globalAlpha = (isFront ? 0.78 : 0.24) * archAlpha;
      ctx.font = `600 9.5px 'Noto Serif SC', Georgia, serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(tk.label, lx, ly);
    }
  }

  ctx.restore();
}

function drawOrreryBackArchitecture(
  ctx: CanvasRenderingContext2D,
  orrery: OrreryLayoutResult,
  archAlpha: number,
  p3: Palette3D,
  cam: Camera3D,
  viewport: Viewport2D,
): void {
  if (archAlpha <= 0.02) return;
  const centerProj = projectPoint3D(0, 0, 0, cam, viewport);

  // Subtle celestial shell equatorial hints
  drawHorizontalCircleXZ(
    ctx,
    0,
    orrery.shellRadii.mid,
    48,
    cam,
    viewport,
    p3.brass,
    0.75,
    0.11 * archAlpha,
    [2, 6],
  );
  drawHorizontalCircleXZ(
    ctx,
    0,
    orrery.shellRadii.outer,
    56,
    cam,
    viewport,
    p3.brass,
    0.8,
    0.1 * archAlpha,
    [3, 7],
  );

  // Back halves of the precision brass armillary rings
  for (let i = 0; i < orrery.rings.length; i += 1) {
    drawArmillaryRingHalf(ctx, orrery.rings[i], centerProj.depth, 'back', archAlpha, p3, cam, viewport);
  }

  // Focal star-core corona & concentric micro-orbit around origin (0,0,0)
  if (orrery.focalNodeId !== null && centerProj.visible) {
    drawHorizontalCircleXZ(
      ctx,
      0,
      orrery.shellRadii.core,
      44,
      cam,
      viewport,
      p3.brassBright,
      1.0,
      0.24 * archAlpha,
      [4, 4],
    );

    const coronaR = clamp(34 * centerProj.scale, 18, 62);
    ctx.save();
    const grad = ctx.createRadialGradient(
      centerProj.sx,
      centerProj.sy,
      coronaR * 0.15,
      centerProj.sx,
      centerProj.sy,
      coronaR,
    );
    grad.addColorStop(0, p3.brassGlow);
    grad.addColorStop(1, 'rgba(201, 164, 92, 0)');
    ctx.fillStyle = grad;
    ctx.globalAlpha = 0.85 * archAlpha;
    ctx.beginPath();
    ctx.arc(centerProj.sx, centerProj.sy, coronaR, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = p3.brass;
    ctx.globalAlpha = 0.36 * archAlpha;
    ctx.lineWidth = 0.9;
    ctx.setLineDash([2.5, 3.5]);
    ctx.beginPath();
    ctx.arc(centerProj.sx, centerProj.sy, coronaR * 0.72, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

function drawOrreryFrontRings(
  ctx: CanvasRenderingContext2D,
  orrery: OrreryLayoutResult,
  archAlpha: number,
  p3: Palette3D,
  cam: Camera3D,
  viewport: Viewport2D,
): void {
  if (archAlpha <= 0.02) return;
  const centerProj = projectPoint3D(0, 0, 0, cam, viewport);
  for (let i = 0; i < orrery.rings.length; i += 1) {
    drawArmillaryRingHalf(ctx, orrery.rings[i], centerProj.depth, 'front', archAlpha, p3, cam, viewport);
  }
}

function drawPrismArchitecture(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  time: number,
  prism: PrismLayoutResult,
  archAlpha: number,
  p3: Palette3D,
  cam: Camera3D,
  viewport: Viewport2D,
  prismActorId: string | null,
  prismActorLabel: string | null,
  positions: ReadonlyMap<string, Vec3>,
  sel: GraphSelection,
  hov: { id: string | null; kind: 'node' | 'edge' | null },
  causality: CausalityHighlight3D | null,
  reducedMotion: boolean,
): { hasVisibleAnimation: boolean } {
  let hasVisibleAnimation = false;
  if (archAlpha <= 0.02) return { hasVisibleAnimation };

  // 1. Sort three horizontal glass/vellum slabs back-to-front by center depth
  const sortedTiers = sortNodesBackToFront(
    prism.tiers.map((tier) => {
      const cp = projectPoint3D(0, tier.y, 0, cam, viewport);
      return { tier, depth: cp.depth, depthAlpha: cp.depthAlpha };
    }),
  );

  const actorTag = prismActorLabel ? truncateText(prismActorLabel, 10) : '角色';

  for (let tIdx = 0; tIdx < sortedTiers.length; tIdx += 1) {
    const { tier } = sortedTiers[tIdx];
    const [c0, c1, c2, c3] = tier.corners;

    // Build beveled chamfered 8-point slab in XZ
    const bevel = Math.min(tier.width, tier.depth) * 0.055;
    const hw = tier.width * 0.5;
    const hd = tier.depth * 0.5;
    const slab3D: Vec3[] = [
      { x: -hw + bevel, y: tier.y, z: -hd },
      { x: hw - bevel, y: tier.y, z: -hd },
      { x: hw, y: tier.y, z: -hd + bevel },
      { x: hw, y: tier.y, z: hd - bevel },
      { x: hw - bevel, y: tier.y, z: hd },
      { x: -hw + bevel, y: tier.y, z: hd },
      { x: -hw, y: tier.y, z: hd - bevel },
      { x: -hw, y: tier.y, z: -hd + bevel },
    ];
    const slabProj = projectPolyline(slab3D, cam, viewport);
    if (slabProj.some((p) => !p.visible)) continue;

    const fill =
      tier.tier === 'canon'
        ? p3.tierCanonFill
        : tier.tier === 'stage'
          ? p3.tierStageFill
          : p3.tierSubtextFill;
    const stroke =
      tier.tier === 'canon'
        ? p3.tierCanonStroke
        : tier.tier === 'stage'
          ? p3.tierStageStroke
          : p3.tierSubtextStroke;
    const gridColor =
      tier.tier === 'canon'
        ? p3.tierCanonGrid
        : tier.tier === 'stage'
          ? p3.tierStageGrid
          : p3.tierSubtextGrid;
    const labelColor =
      tier.tier === 'canon'
        ? p3.tierCanonText
        : tier.tier === 'stage'
          ? p3.tierStageText
          : p3.tierSubtextText;

    ctx.save();
    ctx.globalAlpha = archAlpha;

    // Translucent parchment-glass fill
    ctx.beginPath();
    ctx.moveTo(slabProj[0].sx, slabProj[0].sy);
    for (let i = 1; i < slabProj.length; i += 1) {
      ctx.lineTo(slabProj[i].sx, slabProj[i].sy);
    }
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();

    // Faint engraved architectural perspective grid (4x4)
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 0.75;
    const divisions = 4;
    for (let d = 1; d < divisions; d += 1) {
      const f = d / divisions;
      const gx = -hw + tier.width * f;
      const gz = -hd + tier.depth * f;

      const a1 = projectPoint3D(gx, tier.y, -hd, cam, viewport);
      const a2 = projectPoint3D(gx, tier.y, hd, cam, viewport);
      if (a1.visible && a2.visible) {
        ctx.beginPath();
        ctx.moveTo(a1.sx, a1.sy);
        ctx.lineTo(a2.sx, a2.sy);
        ctx.stroke();
      }
      const b1 = projectPoint3D(-hw, tier.y, gz, cam, viewport);
      const b2 = projectPoint3D(hw, tier.y, gz, cam, viewport);
      if (b1.visible && b2.visible) {
        ctx.beginPath();
        ctx.moveTo(b1.sx, b1.sy);
        ctx.lineTo(b2.sx, b2.sy);
        ctx.stroke();
      }
    }

    // Crisp outer beveled frame
    ctx.beginPath();
    ctx.moveTo(slabProj[0].sx, slabProj[0].sy);
    for (let i = 1; i < slabProj.length; i += 1) {
      ctx.lineTo(slabProj[i].sx, slabProj[i].sy);
    }
    ctx.closePath();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Four brass corner rivets
    const rawCorners = [c0, c1, c2, c3];
    let badgeCorner: ProjectedPoint3D | null = null;
    for (let i = 0; i < rawCorners.length; i += 1) {
      const insetX = rawCorners[i].x * 0.95;
      const insetZ = rawCorners[i].z * 0.95;
      const cp = projectPoint3D(insetX, tier.y, insetZ, cam, viewport);
      if (!cp.visible) continue;
      ctx.fillStyle = p3.brass;
      ctx.globalAlpha = clamp(cp.depthAlpha * 0.72, 0.22, 0.78) * archAlpha;
      ctx.beginPath();
      ctx.arc(cp.sx, cp.sy, clamp(2.4 * cp.scale, 1.4, 3.3), 0, Math.PI * 2);
      ctx.fill();

      if (
        cp.sx >= 18 &&
        cp.sx <= w - 18 &&
        cp.sy >= 22 &&
        cp.sy <= h - 22 &&
        (!badgeCorner || cp.sx > badgeCorner.sx)
      ) {
        badgeCorner = cp;
      }
    }

    // Corner archival tier badge (exact approved Chinese copy)
    if (badgeCorner) {
      const badgeText = prismActorId
        ? tier.tier === 'canon'
          ? `已知明面 · ${actorTag}`
          : tier.tier === 'stage'
            ? '实体舞台'
            : '盲区与认知差'
        : tier.tier === 'canon'
          ? '上层 · 既定真相'
          : tier.tier === 'stage'
            ? '中层 · 实体舞台'
            : '下层 · 暗流心智';

      ctx.font = `600 10.5px 'Noto Serif SC', 'PingFang SC', serif`;
      const tw = ctx.measureText(badgeText).width;
      const pillW = tw + 14;
      const pillH = 19;
      const bx = clamp(badgeCorner.sx - pillW + 8, 14, w - pillW - 14);
      const by = clamp(badgeCorner.sy, 24, h - 24);

      ctx.fillStyle = p3.plaqueBg;
      ctx.globalAlpha = clamp(badgeCorner.depthAlpha * 0.88, 0.45, 0.94) * archAlpha;
      ctx.beginPath();
      ctx.roundRect(bx, by - pillH * 0.5, pillW, pillH, 5);
      ctx.fill();

      ctx.strokeStyle = stroke;
      ctx.lineWidth = 0.9;
      ctx.stroke();

      ctx.fillStyle = labelColor;
      ctx.globalAlpha = clamp(badgeCorner.depthAlpha * 0.96, 0.5, 1) * archAlpha;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, bx + 7, by + 0.5);
    }

    ctx.restore();
  }

  // 2. Vertical depth plumb lines anchoring upper/lower events to middle stage plane
  const stageY = prism.tiers.find((t) => t.tier === 'stage')?.y ?? 0;
  for (let i = 0; i < prism.plumbLines.length; i += 1) {
    const pl = prism.plumbLines[i];
    const evPos = positions.get(pl.eventId) ?? pl.from;
    const fromP = projectPoint3D(evPos.x, evPos.y, evPos.z, cam, viewport);
    const toP = projectPoint3D(evPos.x, stageY, evPos.z, cam, viewport);
    if (!fromP.visible || !toP.visible) continue;

    const isFocused =
      (sel !== null && sel.kind !== 'edge' && sel.id === pl.eventId) ||
      (hov.kind === 'node' && hov.id === pl.eventId) ||
      Boolean(
        causality &&
          (causality.upstreamNodes.has(pl.eventId) || causality.downstreamNodes.has(pl.eventId)),
      );

    ctx.save();
    ctx.strokeStyle = isFocused
      ? pl.tier === 'canon'
        ? p3.brassBright
        : p3.riftPrimary
      : pl.tier === 'canon'
        ? p3.brass
        : p3.riftPrimary;
    ctx.globalAlpha =
      clamp(fromP.depthAlpha * (isFocused ? 0.72 : 0.16), 0.05, 0.78) * archAlpha;
    ctx.lineWidth = isFocused ? 1.35 : 0.8;
    ctx.setLineDash(isFocused ? [3, 2.5] : [2, 4]);
    ctx.beginPath();
    ctx.moveTo(fromP.sx, fromP.sy);
    ctx.lineTo(toP.sx, toP.sy);
    ctx.stroke();
    ctx.setLineDash([]);

    // Stage landing micro-ring
    const ringR = clamp((isFocused ? 5.2 : 3.2) * toP.scale, 1.8, 7.5);
    ctx.globalAlpha =
      clamp(toP.depthAlpha * (isFocused ? 0.76 : 0.22), 0.06, 0.82) * archAlpha;
    ctx.lineWidth = isFocused ? 1.15 : 0.75;
    ctx.beginPath();
    ctx.ellipse(toP.sx, toP.sy, ringR, ringR * 0.52, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // 3. Cognitive rift pillars / luminous purple-gold arcs in actor lens mode
  if (prismActorId && prism.rifts.length > 0) {
    for (let i = 0; i < prism.rifts.length; i += 1) {
      const rift = prism.rifts[i];
      const evPos = positions.get(rift.eventId);
      const anchorPos =
        (rift.truthEventId ? positions.get(rift.truthEventId) : undefined) ??
        positions.get(rift.actorId) ??
        positions.get(prismActorId);
      if (!evPos || !anchorPos) continue;

      const curve3D = buildCurve3D(evPos, anchorPos, 'prism', {
        isCrossTier: true,
        curveOffset: (i % 2 === 0 ? 1 : -1) * 0.35,
        segments: 14,
      });
      const proj = projectPolyline(curve3D, cam, viewport);
      if (!isPolylineInViewport(proj, w, h, 8)) continue;
      hasVisibleAnimation = true;

      const riftColor = rift.kind === 'concealed' ? p3.riftAccent : p3.riftPrimary;
      ctx.save();
      ctx.strokeStyle = p3.riftGlow;
      ctx.lineWidth = 4.6;
      ctx.lineCap = 'round';
      ctx.globalAlpha = 0.55 * archAlpha;
      strokeProjectedPolyline(ctx, proj);

      ctx.strokeStyle = riftColor;
      ctx.lineWidth = 1.45;
      ctx.setLineDash(rift.kind === 'concealed' ? [4, 3.5] : [6, 3]);
      ctx.globalAlpha = 0.78 * archAlpha;
      strokeProjectedPolyline(ctx, proj);
      ctx.setLineDash([]);
      ctx.restore();

      if (!reducedMotion) {
        drawTravelingMotes(
          ctx,
          proj,
          time,
          p3.riftAccent,
          p3.riftGlow,
          2,
          0.00042,
          2.7,
          0.88 * archAlpha,
        );
      }
    }
  }

  return { hasVisibleAnimation };
}

export function render3DCanvas<
  TNode extends VisibleNodeData,
  TLink extends VisibleLinkData,
>(params: Render3DCanvasParams<TNode, TLink>): Render3DCanvasResult<TNode, TLink> {
  const {
    ctx,
    width: w,
    height: h,
    time,
    theme,
    pal,
    cam3d,
    mode,
    archAlpha,
    nodes,
    links,
    positions,
    sceneData,
    maxFloor,
    timeline,
    prismActorId,
    prismActorLabel,
    spot,
    sel,
    hov,
    xray,
    covenantLayer,
  } = params;

  const reducedMotion = Boolean(params.reducedMotion);
  const viewport: Viewport2D = { width: w, height: h };
  const p3 = getPalette3D(theme);
  const pulse = reducedMotion ? 0.65 : 0.5 + 0.5 * Math.sin(time * 0.0024);
  let hasVisibleAnimation = false;

  // 1. Atmospheric parchment + faint astrolabe latitude arcs
  drawAtmosphericAstrolabeBackdrop(ctx, w, h, pal, p3, cam3d);

  // Build quick node lookup & causality highlight for focused node
  const nodeById = new Map<string, TNode>();
  for (let i = 0; i < nodes.length; i += 1) {
    nodeById.set(nodes[i].id, nodes[i]);
  }

  const focusNodeId =
    hov.kind === 'node' && hov.id
      ? hov.id
      : sel !== null && sel.kind !== 'edge'
        ? sel.id
        : null;
  const focusedNode = focusNodeId ? nodeById.get(focusNodeId) : undefined;
  const focusedEntityId =
    focusedNode?.nodeType === 'entity' ? focusedNode.id : null;

  const causality: CausalityHighlight3D | null =
    params.causality !== undefined
      ? params.causality
      : focusNodeId
        ? computeCausalityHighlight(
            focusNodeId,
            links.map((l): Link3DInput => ({
              id: l.id,
              sourceId: l.sourceId,
              targetId: l.targetId,
              edgeKind: l.edge?.kind,
              isParticipation: l.isParticipation,
              isInvalid: l.isInvalid,
              isTomGap: l.isTomGap,
            })),
            3,
          )
        : null;

  // 2. Mode-specific 3D scene architecture (drawn before edges & nodes)
  const loomData = mode === 'loom' && sceneData?.mode === 'loom' ? sceneData.loom : undefined;
  const orreryData =
    mode === 'orrery' && sceneData?.mode === 'orrery' ? sceneData.orrery : undefined;
  const prismData = mode === 'prism' && sceneData?.mode === 'prism' ? sceneData.prism : undefined;

  if (nodes.length > 0) {
    if (loomData) {
      const archRes = drawLoomArchitecture(
        ctx,
        w,
        h,
        time,
        pulse,
        loomData,
        archAlpha,
        pal,
        p3,
        cam3d,
        viewport,
        maxFloor,
        timeline,
        focusedEntityId,
        spot,
      );
      if (archRes.hasVisibleAnimation) hasVisibleAnimation = true;
    } else if (orreryData) {
      drawOrreryBackArchitecture(ctx, orreryData, archAlpha, p3, cam3d, viewport);
    } else if (prismData) {
      const archRes = drawPrismArchitecture(
        ctx,
        w,
        h,
        time,
        prismData,
        archAlpha,
        p3,
        cam3d,
        viewport,
        prismActorId,
        prismActorLabel,
        positions,
        sel,
        hov,
        causality,
        reducedMotion,
      );
      if (archRes.hasVisibleAnimation) hasVisibleAnimation = true;
    }
  }

  // 3. Project all visible nodes
  const projectedNodes: ProjectedNode3DRender<TNode>[] = [];
  const projById = new Map<string, ProjectedNode3DRender<TNode>>();

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const pos = positions.get(node.id);
    if (!pos) continue;
    const proj = projectPoint3D(pos.x, pos.y, pos.z, cam3d, viewport);
    const visualRadius = proj.visible ? clamp(node.radius * proj.scale, 3.6, 40) : 0;
    const hitRadiusInput =
      proj.visible && proj.scale > 0 ? visualRadius / proj.scale : node.radius;
    const item: ProjectedNode3DRender<TNode> = {
      id: node.id,
      sx: proj.sx,
      sy: proj.sy,
      depth: proj.depth,
      scale: proj.scale,
      visible: proj.visible,
      depthAlpha: proj.depthAlpha,
      radius: hitRadiusInput,
      visualRadius,
      simNode: node,
    };
    projectedNodes.push(item);
    projById.set(node.id, item);
  }

  // 4. Normalize parallel curveOffset (NEVER pass raw 2D pixel offsets 18/34 into buildCurve3D!)
  const pairTotals = new Map<string, number>();
  for (let i = 0; i < links.length; i += 1) {
    const l = links[i];
    if (l.isParticipation) continue;
    const key = l.sourceId < l.targetId ? `${l.sourceId}::${l.targetId}` : `${l.targetId}::${l.sourceId}`;
    pairTotals.set(key, (pairTotals.get(key) ?? 0) + 1);
  }
  const pairSeen = new Map<string, number>();

  interface RenderableLink {
    id: string;
    points: ProjectedPoint3D[];
    depth: number;
    scale: number;
    depthAlpha: number;
    isParticipation?: boolean;
    simLink: TLink;
  }

  const renderableLinks: RenderableLink[] = [];
  const projectedLinks: ProjectedLink3DRender<TLink>[] = [];

  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    const p0 = positions.get(link.sourceId);
    const p1 = positions.get(link.targetId);
    const ps = projById.get(link.sourceId);
    const pt = projById.get(link.targetId);
    if (!p0 || !p1 || !ps || !pt) continue;

    // In loom mode, entity worldlines already thread participated events; keep participation links only for focused/xray
    if (link.isParticipation && mode === 'loom') {
      const inSpot = Boolean(spot && spot.hotEdges.has(link.id));
      const bothXray =
        xray.enabled &&
        xray.sets.activeNodes.has(link.sourceId) &&
        xray.sets.activeNodes.has(link.targetId);
      if (!inSpot && !bothXray) continue;
    }

    let normOffset = 0;
    if (!link.isParticipation) {
      const key =
        link.sourceId < link.targetId
          ? `${link.sourceId}::${link.targetId}`
          : `${link.targetId}::${link.sourceId}`;
      const total = pairTotals.get(key) ?? 1;
      const idx = pairSeen.get(key) ?? 0;
      pairSeen.set(key, idx + 1);
      if (total > 1) {
        const canonOffset = computeParallelFanOffset(idx, total);
        normOffset = link.sourceId > link.targetId ? -canonOffset : canonOffset;
      } else {
        normOffset = 0;
      }
    }

    const isCrossTier =
      mode === 'prism' &&
      prismData !== undefined &&
      prismData.nodeTierById.get(link.sourceId) !== prismData.nodeTierById.get(link.targetId);

    const curvePts3D = buildCurve3D(p0, p1, mode, {
      curveOffset: normOffset,
      isCrossTier,
      segments: link.isParticipation ? 6 : 12,
    });
    const projPts = projectPolyline(curvePts3D, cam3d, viewport);

    let visibleCount = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let depthSum = 0;
    let scaleSum = 0;
    let depthAlphaSum = 0;

    for (let k = 0; k < projPts.length; k += 1) {
      const pt2 = projPts[k];
      if (!pt2.visible) continue;
      visibleCount += 1;
      if (pt2.sx < minX) minX = pt2.sx;
      if (pt2.sx > maxX) maxX = pt2.sx;
      if (pt2.sy < minY) minY = pt2.sy;
      if (pt2.sy > maxY) maxY = pt2.sy;
      depthSum += pt2.depth;
      scaleSum += pt2.scale;
      depthAlphaSum += pt2.depthAlpha;
    }
    if (visibleCount < 2) continue;
    if (maxX < -60 || minX > w + 60 || maxY < -60 || minY > h + 60) continue;

    const avgDepth = depthSum / visibleCount;
    const avgScale = scaleSum / visibleCount;
    const avgDepthAlpha = depthAlphaSum / visibleCount;

    const rLink: RenderableLink = {
      id: link.id,
      points: projPts,
      depth: avgDepth,
      scale: avgScale,
      depthAlpha: avgDepthAlpha,
      isParticipation: link.isParticipation,
      simLink: link,
    };
    renderableLinks.push(rLink);
    if (!link.isParticipation) {
      projectedLinks.push({
        id: link.id,
        points: projPts,
        depth: avgDepth,
        isParticipation: link.isParticipation,
        simLink: link,
      });
    }
  }

  // 5. Draw Links Back-to-Front
  const sortedLinks = sortNodesBackToFront(renderableLinks);
  for (let i = 0; i < sortedLinks.length; i += 1) {
    const pl = sortedLinks[i];
    const link = pl.simLink;
    const depthScale = clamp(pl.scale, 0.38, 1.75);

    if (link.isParticipation) {
      const inSpot = !spot || spot.hotEdges.has(link.id);
      const bothXrayActive =
        xray.enabled &&
        xray.sets.activeNodes.has(link.sourceId) &&
        xray.sets.activeNodes.has(link.targetId);

      if (pl.scale < 0.42 && !(spot && inSpot) && !bothXrayActive) continue;

      let alpha = spot ? (inSpot ? 0.56 : 0.04) : mode === 'loom' ? 0.28 : 0.22;
      if (xray.enabled) {
        alpha = bothXrayActive ? Math.max(alpha, 0.38) : Math.min(alpha, 0.06);
      }
      alpha *= pl.depthAlpha;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = pal.inkMuted;
      ctx.setLineDash([2.2, 4.2]);
      ctx.lineWidth = (spot && inSpot ? 1.1 : 0.85) * depthScale;
      strokeProjectedPolyline(ctx, pl.points);
      ctx.restore();
      continue;
    }

    const isSelected = sel?.kind === 'edge' && sel.id === link.id;
    const isHovered = hov.kind === 'edge' && hov.id === link.id;
    const isXrayEdge = xray.enabled && xray.sets.activeEdges.has(link.id);
    const isCausalEdge = Boolean(causality?.causalEdges.has(link.id));
    const inSpot = !spot || spot.hotEdges.has(link.id) || isCausalEdge;

    if ((isXrayEdge || isCausalEdge) && isPolylineInViewport(pl.points, w, h, 8)) {
      hasVisibleAnimation = true;
    }

    // Dim edges touching unaware nodes in prism actor lens mode
    let prismDim = 1;
    if (prismData && prismActorId) {
      const sStatus = prismData.epistemicById.get(link.sourceId);
      const tStatus = prismData.epistemicById.get(link.targetId);
      if (sStatus === 'unaware' || tStatus === 'unaware') {
        prismDim = isSelected || isHovered || isCausalEdge ? 0.75 : 0.35;
      }
    }

    let alpha = inSpot ? 0.88 : 0.12;
    if (xray.enabled && !isXrayEdge && !isSelected && !isHovered) {
      alpha = Math.min(alpha, 0.14);
    }
    if (link.isInvalid && !isSelected && !isHovered) {
      alpha *= 0.6;
    }
    alpha *=
      (isSelected || isHovered || isXrayEdge || isCausalEdge
        ? Math.max(pl.depthAlpha, 0.74)
        : pl.depthAlpha) * prismDim;

    const isUpstreamCausal =
      isCausalEdge &&
      Boolean(
        causality &&
          (causality.upstreamNodes.has(link.sourceId) || link.targetId === focusNodeId),
      );
    const causalColor = isUpstreamCausal ? p3.causalUp : p3.causalDown;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (isXrayEdge) {
      ctx.strokeStyle = pal.xrayGlow;
      ctx.lineWidth = (6.2 + pulse * 2.2) * depthScale;
      strokeProjectedPolyline(ctx, pl.points);
    } else if (isCausalEdge) {
      ctx.strokeStyle = causalColor;
      ctx.globalAlpha = alpha * 0.28;
      ctx.lineWidth = (5.4 + pulse * 1.4) * depthScale;
      strokeProjectedPolyline(ctx, pl.points);
      ctx.globalAlpha = alpha;
    }

    let strokeColor = pal.edgeDefault;
    if (isXrayEdge) {
      strokeColor = pal.xray;
      ctx.lineWidth = 2.2 * depthScale;
    } else if (isCausalEdge) {
      strokeColor = causalColor;
      ctx.lineWidth = (isSelected || isHovered ? 2.4 : 1.95) * depthScale;
      if (link.edge?.kind === 'CONTRADICTS') ctx.setLineDash([3.5, 3]);
    } else if (link.isInvalid) {
      strokeColor = pal.invalid;
      ctx.setLineDash([4, 5]);
      ctx.lineWidth = 1.15 * depthScale;
    } else if (link.isTomGap) {
      strokeColor = pal.tom;
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = (isSelected || isHovered ? 2.3 : 1.65) * depthScale;
    } else if (link.edge?.kind === 'CONTRADICTS') {
      strokeColor = pal.event;
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = (isSelected || isHovered ? 2.3 : 1.55) * depthScale;
    } else {
      strokeColor = isSelected || isHovered ? pal.ink : pal.edgeDefault;
      ctx.lineWidth = (isSelected || isHovered ? 2.2 : 1.35) * depthScale;
    }

    ctx.strokeStyle = strokeColor;
    strokeProjectedPolyline(ctx, pl.points);
    ctx.setLineDash([]);

    // Precision nib-pen arrowhead tangent to projected curve end
    const ptNode = projById.get(link.targetId);
    const dstR = ptNode?.visualRadius ?? 0;
    const arrowLen = clamp(
      (isSelected || isXrayEdge || isCausalEdge ? 8.2 : 6.6) * depthScale,
      4,
      11,
    );
    drawNibArrowOnPolyline(ctx, pl.points, dstR, arrowLen, strokeColor);

    // Edge semantic label for focused / xray edges
    if ((isSelected || isHovered || isXrayEdge) && link.edge?.label) {
      const mid = sampleProjectedPolylineAt(pl.points, 0.5);
      if (mid) {
        const labelText = truncateText(link.edge.label, 18);
        ctx.font = `500 10.5px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`;
        const tw = ctx.measureText(labelText).width;
        const px = 5.5;
        const ph = 16;
        ctx.fillStyle = pal.surface;
        ctx.globalAlpha = Math.min(0.96, alpha + 0.14);
        ctx.beginPath();
        ctx.roundRect(mid.sx - tw * 0.5 - px, mid.sy - ph * 0.5, tw + px * 2, ph, 4);
        ctx.fill();
        ctx.strokeStyle = isXrayEdge
          ? pal.xray
          : isCausalEdge
            ? causalColor
            : link.isTomGap
              ? pal.tom
              : pal.invalid;
        ctx.lineWidth = 0.85;
        ctx.stroke();

        ctx.fillStyle = isXrayEdge ? pal.ink : link.isTomGap ? pal.tom : pal.inkMuted;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(labelText, mid.sx, mid.sy + 0.5);
      }
    }

    ctx.restore();

    // Dynamic traveling pulse dots on X-Ray or active Causality beams
    if (!reducedMotion) {
      if (isXrayEdge) {
        drawTravelingMotes(ctx, pl.points, time, pal.xray, pal.xrayGlow, 2, 0.00055, 2.9, 0.96);
      } else if (isCausalEdge) {
        drawTravelingMotes(
          ctx,
          pl.points,
          time,
          causalColor,
          p3.brassGlow,
          1,
          0.00046,
          2.5,
          0.86,
        );
      }
    }
  }

  // 5b. Draw 3D Covenant Golden Arcs when toggled
  if (covenantLayer.enabled && covenantLayer.arcs.length > 0) {
    const covPairTotals = new Map<string, number>();
    for (let i = 0; i < covenantLayer.arcs.length; i += 1) {
      const a = covenantLayer.arcs[i];
      if (a.sourceId === a.targetId) continue;
      const key =
        a.sourceId < a.targetId ? `${a.sourceId}::${a.targetId}` : `${a.targetId}::${a.sourceId}`;
      covPairTotals.set(key, (covPairTotals.get(key) ?? 0) + 1);
    }
    const covPairSeen = new Map<string, number>();

    for (let i = 0; i < covenantLayer.arcs.length; i += 1) {
      const arc = covenantLayer.arcs[i];
      if (arc.sourceId === arc.targetId) continue;
      const p0 = positions.get(arc.sourceId);
      const p1 = positions.get(arc.targetId);
      const ps = projById.get(arc.sourceId);
      const pt = projById.get(arc.targetId);
      if (!p0 || !p1 || !ps || !pt || !ps.visible || !pt.visible) continue;

      const pairKey =
        arc.sourceId < arc.targetId
          ? `${arc.sourceId}::${arc.targetId}`
          : `${arc.targetId}::${arc.sourceId}`;
      const total = covPairTotals.get(pairKey) ?? 1;
      const idx = covPairSeen.get(pairKey) ?? 0;
      covPairSeen.set(pairKey, idx + 1);
      let normCovOffset: number;
      if (total > 1) {
        const canonOffset = computeParallelFanOffset(idx, total);
        normCovOffset = arc.sourceId > arc.targetId ? -canonOffset : canonOffset;
      } else {
        normCovOffset = clamp(arc.curveOffset / 32, -2.2, 2.2);
      }

      const covCurve3D = buildCurve3D(p0, p1, mode, {
        curveOffset: normCovOffset,
        isCovenant: true,
        segments: 14,
      });
      const projPts = projectPolyline(covCurve3D, cam3d, viewport);
      if (!isPolylineInViewport(projPts, w, h, 10)) continue;

      if (arc.isAwaiting) hasVisibleAnimation = true;
      const depthScale = clamp((ps.scale + pt.scale) * 0.5, 0.42, 1.7);

      const isEndpointFocused =
        (sel !== null &&
          sel.kind !== 'edge' &&
          (sel.id === arc.sourceId || sel.id === arc.targetId)) ||
        (hov.kind === 'node' && (hov.id === arc.sourceId || hov.id === arc.targetId));

      ctx.save();
      ctx.lineCap = 'round';
      ctx.globalAlpha = clamp(
        Math.max(ps.depthAlpha, pt.depthAlpha) * (isEndpointFocused ? 1 : 0.9),
        0.55,
        0.98,
      );

      // Warm golden wash halo
      ctx.strokeStyle = pal.covenantGlow;
      ctx.lineWidth =
        (isEndpointFocused ? 6.8 : 5.2) * depthScale +
        (arc.isAwaiting ? pulse * 2.2 * depthScale : 0);
      strokeProjectedPolyline(ctx, projPts);

      // Semantic dashed/solid golden arc
      ctx.strokeStyle = pal.covenant;
      if (arc.status === 'learned') {
        ctx.setLineDash([10, 5]);
        ctx.lineWidth = (isEndpointFocused ? 2.4 : 2.0) * depthScale;
      } else if (arc.status === 'suspected' || arc.status === 'misunderstood') {
        ctx.setLineDash([2.5, 4.5]);
        ctx.lineWidth = (isEndpointFocused ? 2.2 : 1.85) * depthScale;
      } else {
        ctx.lineWidth = (isEndpointFocused ? 2.65 : 2.3) * depthScale;
      }
      strokeProjectedPolyline(ctx, projPts);
      ctx.setLineDash([]);

      // Golden nib arrowhead
      drawNibArrowOnPolyline(
        ctx,
        projPts,
        pt.visualRadius,
        clamp((isEndpointFocused ? 8.5 : 7.0) * depthScale, 4.5, 11),
        pal.covenant,
      );

      // Midpoint cognitive status pill when endpoint focused
      if (isEndpointFocused) {
        const mid = sampleProjectedPolylineAt(projPts, 0.5);
        if (mid) {
          const pillText = `${truncateText(arc.title, 9)} · ${COVENANT_KNOWLEDGE_LABELS[arc.status]} @f${arc.acquiredAtFloor}`;
          ctx.font = `600 10px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`;
          const tw = ctx.measureText(pillText).width;
          const px = 6;
          const ph = 16;
          ctx.fillStyle = pal.covenantPillBg;
          ctx.globalAlpha = 0.95;
          ctx.beginPath();
          ctx.roundRect(mid.sx - tw * 0.5 - px, mid.sy - ph * 0.5, tw + px * 2, ph, 5);
          ctx.fill();
          ctx.strokeStyle = pal.covenant;
          ctx.lineWidth = 0.9;
          ctx.stroke();

          ctx.fillStyle = pal.covenant;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(pillText, mid.sx, mid.sy + 0.5);
        }
      }

      ctx.restore();
    }
  }

  // 6. Draw Volumetric 3D Nodes Back-to-Front
  const sortedNodes = sortNodesBackToFront(projectedNodes);
  const labelCandidates: LabelCandidate3D[] = [];
  const labelMetaById = new Map<
    string,
    { caption: string; font: string; alpha: number; sx: number; sy: number; tw: number; accent: boolean }
  >();

  for (let i = 0; i < sortedNodes.length; i += 1) {
    const pn = sortedNodes[i];
    if (!pn.visible) continue;
    const r = pn.visualRadius;
    if (!isPointInViewport(pn.sx, pn.sy, w, h, r + 36)) {
      continue;
    }

    const node = pn.simNode;
    const isSelected = sel !== null && sel.kind !== 'edge' && sel.id === node.id;
    const isHovered = hov.kind === 'node' && hov.id === node.id;
    const isXraySeed = xray.enabled && xray.sets.seeds.has(node.id);
    const isXrayActive = xray.enabled && xray.sets.activeNodes.has(node.id);
    const isFocalStar = Boolean(orreryData && orreryData.focalNodeId === node.id);
    const isEclipticNode = Boolean(orreryData && orreryData.eclipticNodeIds.has(node.id));
    const epistemicStatus: ActorEpistemicStatus | undefined =
      prismData && prismActorId ? prismData.epistemicById.get(node.id) : undefined;
    const isSelfActor = epistemicStatus === 'self';
    const isUnaware = epistemicStatus === 'unaware';
    const isMisbelieved = epistemicStatus === 'misbelieved';
    const isConcealed = epistemicStatus === 'concealed';
    const isCausalUp = Boolean(causality?.upstreamNodes.has(node.id));
    const isCausalDown = Boolean(causality?.downstreamNodes.has(node.id));

    const strokeScale = clamp(pn.scale, 0.5, 1.5);

    if (node.hasOpenLoop || isXraySeed || isXrayActive) {
      const animPad =
        r + (isXraySeed ? 15 : isXrayActive ? 9.5 : 8.5) * strokeScale + 2;
      if (isPointInViewport(pn.sx, pn.sy, w, h, animPad)) {
        hasVisibleAnimation = true;
      }
    }

    let alpha = 1;
    if (spot) {
      if (spot.hop1Nodes.has(node.id) || isCausalUp || isCausalDown) {
        alpha = 1;
      } else if (spot.hop2Nodes.has(node.id)) {
        alpha = 0.56;
      } else {
        alpha = 0.16;
      }
    }
    if (xray.enabled && !isXrayActive && !isXraySeed && !isSelected && !isHovered) {
      alpha = Math.min(alpha, 0.2);
    }
    if (isUnaware && !isSelected && !isHovered && !isXrayActive) {
      alpha = Math.min(alpha, 0.44);
    }
    const depthFade =
      isSelected || isHovered || isXraySeed || isFocalStar || isSelfActor
        ? Math.max(pn.depthAlpha, 0.82)
        : pn.depthAlpha;
    alpha *= depthFade;

    ctx.save();
    ctx.globalAlpha = alpha;

    // X-Ray warm gold halo
    if (isXraySeed || isXrayActive) {
      const glowR = r + (isXraySeed ? 10.5 + pulse * 4 : 6.5 + pulse * 2.5) * strokeScale;
      const grad = ctx.createRadialGradient(pn.sx, pn.sy, r * 0.4, pn.sx, pn.sy, glowR);
      grad.addColorStop(0, pal.xrayGlow);
      grad.addColorStop(1, 'rgba(212, 148, 36, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, glowR, 0, Math.PI * 2);
      ctx.fill();
    }

    // Misbelieved soft violet epistemic aura (prism actor lens)
    if (isMisbelieved) {
      const riftR = r + 8.5 * strokeScale;
      const grad = ctx.createRadialGradient(pn.sx, pn.sy, r * 0.35, pn.sx, pn.sy, riftR);
      grad.addColorStop(0, p3.riftGlow);
      grad.addColorStop(1, 'rgba(122, 75, 123, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, riftR, 0, Math.PI * 2);
      ctx.fill();
    }

    // Causality upstream / downstream halo ring
    if (isCausalUp || isCausalDown) {
      ctx.save();
      ctx.strokeStyle = isCausalUp ? p3.causalUp : p3.causalDown;
      ctx.globalAlpha = Math.min(1, alpha * 0.92);
      ctx.lineWidth = clamp(1.7 * strokeScale, 1.1, 2.4);
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, r + clamp(4.2 * strokeScale, 2.4, 6.2), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Open-loop breathing amber halo + ecliptic miniature orbital ring in Orrery
    if (node.hasOpenLoop) {
      ctx.save();
      ctx.strokeStyle = pal.loop;
      ctx.globalAlpha = alpha * (0.45 + pulse * 0.45);
      ctx.lineWidth = clamp(1.65 * strokeScale, 1, 2.3);
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, r + (5.2 + pulse * 2.6) * strokeScale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    if (isEclipticNode) {
      ctx.save();
      ctx.strokeStyle = pal.loop;
      ctx.globalAlpha = alpha * 0.72;
      ctx.lineWidth = clamp(1.25 * strokeScale, 0.9, 1.9);
      ctx.beginPath();
      ctx.ellipse(pn.sx, pn.sy, r * 1.62, r * 0.62, -0.34, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Covenant participant golden highlight ring
    if (covenantLayer.enabled && covenantLayer.nodeIds.has(node.id)) {
      ctx.save();
      ctx.strokeStyle = pal.covenant;
      ctx.globalAlpha = Math.max(alpha, 0.82);
      ctx.lineWidth = clamp(1.8 * strokeScale, 1.1, 2.5);
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, r + clamp(3.8 * strokeScale, 2.2, 5.5), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Prism self actor or Orrery focal star warm golden double corona
    if (isSelfActor || isFocalStar) {
      ctx.save();
      ctx.strokeStyle = p3.brassBright;
      ctx.globalAlpha = Math.min(1, alpha * 0.92);
      ctx.lineWidth = clamp(1.9 * strokeScale, 1.2, 2.8);
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, r + clamp(4.2 * strokeScale, 2.5, 6.2), 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = p3.brass;
      ctx.globalAlpha = alpha * 0.56;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, r + clamp(8.2 * strokeScale, 5, 11), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    if (node.nodeType === 'entity') {
      // Soft directional grounding shadow
      if (r >= 6) {
        ctx.save();
        ctx.fillStyle = p3.nodeShadow;
        ctx.beginPath();
        ctx.arc(pn.sx + r * 0.14, pn.sy + r * 0.18, r * 0.98, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Micro-volumetric manuscript wax/porcelain seal sphere
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, r, 0, Math.PI * 2);
      if (isUnaware) {
        ctx.fillStyle = p3.unawareFill;
      } else {
        const sphereGrad = ctx.createRadialGradient(
          pn.sx - r * 0.34,
          pn.sy - r * 0.34,
          r * 0.08,
          pn.sx,
          pn.sy,
          r * 1.08,
        );
        sphereGrad.addColorStop(0, p3.entityLit);
        sphereGrad.addColorStop(0.46, p3.entityMid);
        sphereGrad.addColorStop(1, p3.entityShade);
        ctx.fillStyle = sphereGrad;
      }
      ctx.fill();

      const entityKindColor = node.entity?.kind ? p3.worldline[node.entity.kind] : pal.entity;
      const entityRimColor = isXraySeed
        ? pal.xray
        : isSelfActor || isFocalStar
          ? p3.brassBright
          : isUnaware
            ? p3.unawareStroke
            : entityKindColor;

      ctx.lineWidth = clamp((isSelected || isHovered ? 2.5 : 1.8) * strokeScale, 1, 3.2);
      ctx.strokeStyle = entityRimColor;
      ctx.stroke();

      // Inner engraved archival ring
      if (r >= 8) {
        ctx.beginPath();
        ctx.arc(pn.sx, pn.sy, Math.max(3, r - clamp(3.3 * strokeScale, 2, 4.4)), 0, Math.PI * 2);
        ctx.lineWidth = 0.8;
        ctx.strokeStyle = entityRimColor;
        ctx.globalAlpha = alpha * 0.45;
        ctx.stroke();
        ctx.globalAlpha = alpha;
      }

      // Serif monogram emblem
      if (r >= 9.5) {
        const glyph = node.label.slice(0, 1).toUpperCase();
        ctx.font = `700 ${Math.round(r * 0.65)}px 'Noto Serif SC', Georgia, serif`;
        ctx.fillStyle = isUnaware ? p3.unawareStroke : entityKindColor;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(glyph, pn.sx, pn.sy + 0.5);
      }
    } else {
      // Event node: micro-volumetric two-facet rounded diamond crystal
      if (r >= 6) {
        ctx.save();
        drawRoundedDiamond(ctx, pn.sx + r * 0.12, pn.sy + r * 0.16, r * 0.96);
        ctx.fillStyle = p3.nodeShadow;
        ctx.fill();
        ctx.restore();
      }

      drawRoundedDiamond(ctx, pn.sx, pn.sy, r);
      if (isUnaware) {
        ctx.fillStyle = p3.unawareFill;
      } else {
        const diamGrad = ctx.createLinearGradient(pn.sx - r, pn.sy - r, pn.sx + r, pn.sy + r);
        diamGrad.addColorStop(0, p3.eventLit);
        diamGrad.addColorStop(0.52, pal.eventFill);
        diamGrad.addColorStop(1, p3.eventShade);
        ctx.fillStyle = diamGrad;
      }
      ctx.fill();

      // Upper-left illuminated crystal facet bevel
      if (r >= 7.5 && !isUnaware) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(pn.sx, pn.sy - r * 0.84);
        ctx.lineTo(pn.sx + r * 0.36, pn.sy - r * 0.36);
        ctx.lineTo(pn.sx - r * 0.36, pn.sy + r * 0.36);
        ctx.lineTo(pn.sx - r * 0.84, pn.sy);
        ctx.closePath();
        ctx.fillStyle = p3.eventBevel;
        ctx.fill();
        ctx.restore();
      }

      const mod = node.event?.modality ?? 'FACT';
      drawRoundedDiamond(ctx, pn.sx, pn.sy, r);
      if (mod === 'BELIEF') {
        ctx.setLineDash([2.5, 2.5]);
      } else if (mod === 'PLAN') {
        ctx.setLineDash([5, 3]);
      }
      const eventRimColor = isXraySeed
        ? pal.xray
        : isMisbelieved
          ? p3.riftPrimary
          : isUnaware
            ? p3.unawareStroke
            : pal.event;
      ctx.lineWidth = clamp(
        (isSelected || isHovered ? 2.4 : mod === 'FACT' ? 1.85 : 1.45) * strokeScale,
        1,
        3,
      );
      ctx.strokeStyle = eventRimColor;
      ctx.stroke();
      ctx.setLineDash([]);

      // FACT inner archival frame
      if (mod === 'FACT' && r >= 9) {
        drawRoundedDiamond(ctx, pn.sx, pn.sy, Math.max(3.5, r - clamp(3.1 * strokeScale, 2, 4.2)));
        ctx.lineWidth = 0.75;
        ctx.globalAlpha = alpha * 0.42;
        ctx.strokeStyle = eventRimColor;
        ctx.stroke();
        ctx.globalAlpha = alpha;
      }

      // Concealed dark-gold dashed outer diamond frame (prism actor lens)
      if (isConcealed) {
        ctx.save();
        drawRoundedDiamond(ctx, pn.sx, pn.sy, r + clamp(4.2 * strokeScale, 2.4, 6));
        ctx.strokeStyle = p3.riftAccent;
        ctx.setLineDash([3.5, 3]);
        ctx.lineWidth = 1.25;
        ctx.globalAlpha = Math.min(1, alpha * 0.92);
        ctx.stroke();
        ctx.restore();
      }

      // Centered floor mark
      if (r >= 10.5) {
        const fontPx = Math.round(clamp(r * 0.52, 7.5, 11));
        ctx.font = `600 ${fontPx}px 'JetBrains Mono', monospace`;
        ctx.fillStyle = isUnaware ? p3.unawareStroke : eventRimColor;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(node.sublabel ?? '', pn.sx, pn.sy + 0.5);
      }
    }

    // Selection ring
    if (isSelected) {
      ctx.beginPath();
      ctx.arc(pn.sx, pn.sy, r + clamp(4.8 * strokeScale, 2.8, 7.2), 0, Math.PI * 2);
      ctx.strokeStyle = pal.selectionRing;
      ctx.lineWidth = 1.65;
      ctx.stroke();
    }

    // Locked gold wax-seal pin
    if (node.locked && r >= 6) {
      const lx = pn.sx + r * 0.72;
      const ly = pn.sy - r * 0.72;
      ctx.beginPath();
      ctx.arc(lx, ly, clamp(4.5 * strokeScale, 2.2, 5.8), 0, Math.PI * 2);
      ctx.fillStyle = pal.loop;
      ctx.fill();
      ctx.strokeStyle = pal.surface;
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }

    ctx.restore();

    // Collect 3D label candidates for screen-space AABB avoidance
    const alwaysShow = isSelected || isHovered || isXraySeed || isFocalStar || isSelfActor;
    if (alwaysShow || (alpha >= 0.24 && r >= 5.2)) {
      const caption = truncateText(node.label, node.nodeType === 'entity' ? 14 : 16);
      const font =
        node.nodeType === 'entity'
          ? `600 11.5px 'Noto Serif SC', 'Songti SC', serif`
          : `500 10.5px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`;
      ctx.font = font;
      const tw = ctx.measureText(caption).width;
      const ly = pn.sy + r + 10.5;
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

      labelCandidates.push({
        id: node.id,
        sx: pn.sx,
        sy: ly,
        width: tw + 10,
        height: 17,
        depth: pn.depth,
        priority,
        alwaysShow,
      });
      labelMetaById.set(node.id, {
        caption,
        font,
        alpha: Math.max(alpha, alwaysShow ? 0.92 : 0),
        sx: pn.sx,
        sy: ly,
        tw,
        accent: alwaysShow,
      });
    }
  }

  // 7. Front halves of Orrery brass armillary rings (drawn OVER back-to-front nodes for true 3D wrap!)
  if (orreryData && nodes.length > 0) {
    drawOrreryFrontRings(ctx, orreryData, archAlpha, p3, cam3d, viewport);
  }

  // 8. Draw AABB-culled Chinese node labels back-to-front
  const visibleLabelIds = selectVisibleLabels3D(labelCandidates, 44);
  for (let i = 0; i < sortedNodes.length; i += 1) {
    const pn = sortedNodes[i];
    if (!visibleLabelIds.has(pn.id)) continue;
    const meta = labelMetaById.get(pn.id);
    if (!meta) continue;

    ctx.save();
    ctx.font = meta.font;
    ctx.fillStyle = pal.bg;
    ctx.globalAlpha = clamp(meta.alpha * 0.88, 0.36, 0.93);
    ctx.beginPath();
    ctx.roundRect(meta.sx - meta.tw * 0.5 - 4.5, meta.sy - 7.5, meta.tw + 9, 15, 4);
    ctx.fill();

    if (meta.accent) {
      ctx.strokeStyle = p3.brass;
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

  return {
    projectedNodes: sortedNodes,
    projectedLinks: sortNodesBackToFront(projectedLinks),
    hasVisibleAnimation: reducedMotion ? false : hasVisibleAnimation,
  };
}

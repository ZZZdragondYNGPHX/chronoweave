import { describe, expect, it } from 'vitest';
import {
  computeStrataZMap,
  createDefaultCamera3D,
  fitCamera3D,
  hitTestLinks3D,
  hitTestNodes3D,
  orbitCamera3D,
  panCamera3D,
  projectPoint3D,
  selectVisibleLabels3D,
  sortNodesBackToFront,
  stepCloudZLayout,
  zoomCamera3D,
  type Camera3D,
  type ChapterStratumInput,
  type LabelCandidate3D,
  type Link3DInput,
  type Node3DInput,
  type ProjectedNode3D,
  type Viewport2D,
} from '../src/ui/components/graph3d';

const VIEWPORT: Viewport2D = { width: 1000, height: 700 };

function makeNode(overrides: Partial<Node3DInput> & { id: string }): Node3DInput {
  return {
    nodeType: 'entity',
    x: 0,
    y: 0,
    radius: 12,
    floorMin: 1,
    floorMax: 1,
    degree: 1,
    ...overrides,
  };
}

describe('graph3d camera controls', () => {
  it('creates readable default 3/4 cameras for strata and cloud modes', () => {
    const strataCam = createDefaultCamera3D('strata');
    const cloudCam = createDefaultCamera3D('cloud');

    expect(strataCam.yaw).toBeGreaterThan(0);
    expect(strataCam.pitch).toBeGreaterThan(0);
    expect(strataCam.pitch).toBeLessThanOrEqual(1.42);
    expect(strataCam.distance).toBeGreaterThan(160);
    expect(strataCam.fov).toBeGreaterThan(0);

    expect(cloudCam.yaw).toBeGreaterThan(0);
    expect(cloudCam.pitch).toBeGreaterThan(0);
    expect(cloudCam.distance).toBeGreaterThan(160);
  });

  it('orbits yaw and pitch in expected directions and strictly clamps pitch to [-1.42, 1.42]', () => {
    const base = createDefaultCamera3D();
    const rightDown = orbitCamera3D(base, 100, 50);
    expect(rightDown.yaw).toBeGreaterThan(base.yaw);
    expect(rightDown.pitch).toBeGreaterThan(base.pitch);
    // Input camera is not mutated
    expect(base.yaw).toBe(0.55);

    const leftUp = orbitCamera3D(base, -100, -50);
    expect(leftUp.yaw).toBeLessThan(base.yaw);
    expect(leftUp.pitch).toBeLessThan(base.pitch);

    const extremeUp = orbitCamera3D(base, 0, 100000);
    const extremeDown = orbitCamera3D(base, 0, -100000);
    expect(extremeUp.pitch).toBe(1.42);
    expect(extremeDown.pitch).toBe(-1.42);
  });

  it('pans camera along screen basis with step proportional to distance / fov', () => {
    const cam = createDefaultCamera3D('strata');
    const panned = panCamera3D(cam, 60, -40);

    // Projecting the original target after panning should shift by (+60, -40) screen px
    const proj = projectPoint3D(cam.targetX, cam.targetY, cam.targetZ, panned, VIEWPORT);
    expect(proj.visible).toBe(true);
    expect(proj.sx).toBeCloseTo(VIEWPORT.width / 2 + 60, 6);
    expect(proj.sy).toBeCloseTo(VIEWPORT.height / 2 - 40, 6);
    expect(proj.depth).toBeCloseTo(cam.distance, 6);

    // Doubling distance should double world-space pan displacement
    const farCam: Camera3D = { ...cam, distance: cam.distance * 2 };
    const nearPan = panCamera3D(cam, 40, 20);
    const farPan = panCamera3D(farCam, 40, 20);
    const nearMove = Math.hypot(
      nearPan.targetX - cam.targetX,
      nearPan.targetY - cam.targetY,
      nearPan.targetZ - cam.targetZ,
    );
    const farMove = Math.hypot(
      farPan.targetX - farCam.targetX,
      farPan.targetY - farCam.targetY,
      farPan.targetZ - farCam.targetZ,
    );
    expect(farMove).toBeCloseTo(nearMove * 2, 6);
  });

  it('zooms camera smoothly and clamps to default and custom distance bounds', () => {
    const cam = createDefaultCamera3D();
    expect(zoomCamera3D(cam, 0.5).distance).toBeCloseTo(cam.distance * 0.5, 6);
    expect(zoomCamera3D(cam, 0.001).distance).toBe(160);
    expect(zoomCamera3D(cam, 100).distance).toBe(3200);

    expect(zoomCamera3D(cam, 0.01, 200, 1500).distance).toBe(200);
    expect(zoomCamera3D(cam, 100, 200, 1500).distance).toBe(1500);
  });

  it('fits empty, single-point, and multi-point clouds inside the viewport', () => {
    const base = createDefaultCamera3D();

    const emptyFit = fitCamera3D([], VIEWPORT, base);
    expect(emptyFit).toEqual(base);
    expect(emptyFit).not.toBe(base);

    const singleFit = fitCamera3D([{ x: 120, y: -45, z: 30 }], VIEWPORT, base);
    expect(singleFit.targetX).toBe(120);
    expect(singleFit.targetY).toBe(-45);
    expect(singleFit.targetZ).toBe(30);
    const singleProj = projectPoint3D(120, -45, 30, singleFit, VIEWPORT);
    expect(singleProj.visible).toBe(true);
    expect(singleProj.sx).toBeCloseTo(VIEWPORT.width / 2, 6);
    expect(singleProj.sy).toBeCloseTo(VIEWPORT.height / 2, 6);

    const cloud = [
      { x: -240, y: -120, z: -180 },
      { x: 360, y: 180, z: 220 },
      { x: 100, y: -200, z: 60 },
      { x: -180, y: 240, z: -90 },
    ];
    const multiFit = fitCamera3D(cloud, VIEWPORT, base);
    expect(multiFit.targetX).toBeCloseTo((-240 + 360) / 2, 6);
    expect(multiFit.targetY).toBeCloseTo((-200 + 240) / 2, 6);
    expect(multiFit.targetZ).toBeCloseTo((-180 + 220) / 2, 6);

    for (const pt of cloud) {
      const p = projectPoint3D(pt.x, pt.y, pt.z, multiFit, VIEWPORT);
      expect(p.visible).toBe(true);
      expect(p.sx).toBeGreaterThan(0);
      expect(p.sx).toBeLessThan(VIEWPORT.width);
      expect(p.sy).toBeGreaterThan(0);
      expect(p.sy).toBeLessThan(VIEWPORT.height);
    }
  });
});

describe('projectPoint3D', () => {
  it('projects target to viewport center, enforces near clipping, and scales closer points larger', () => {
    const cam: Camera3D = {
      yaw: 0,
      pitch: 0,
      distance: 600,
      targetX: 10,
      targetY: -20,
      targetZ: 30,
      fov: 600,
    };

    const center = projectPoint3D(10, -20, 30, cam, VIEWPORT);
    expect(center.visible).toBe(true);
    expect(center.sx).toBeCloseTo(VIEWPORT.width / 2, 6);
    expect(center.sy).toBeCloseTo(VIEWPORT.height / 2, 6);
    expect(center.depth).toBeCloseTo(600, 6);
    expect(center.scale).toBeCloseTo(1, 6);
    expect(center.depthAlpha).toBeGreaterThanOrEqual(0.28);
    expect(center.depthAlpha).toBeLessThanOrEqual(1);

    const near = projectPoint3D(110, -20, -170, cam, VIEWPORT); // dz = -200 -> cz = 400
    const far = projectPoint3D(110, -20, 430, cam, VIEWPORT); // dz = +400 -> cz = 1000
    expect(near.visible).toBe(true);
    expect(far.visible).toBe(true);
    expect(near.scale).toBeGreaterThan(far.scale);
    expect(near.depth).toBeLessThan(far.depth);
    expect(near.depthAlpha).toBeGreaterThan(far.depthAlpha);
    expect(far.depthAlpha).toBeGreaterThanOrEqual(0.28);
    expect(near.depthAlpha).toBeLessThanOrEqual(1);

    // Near plane clip: cz = -565 + 600 = 35 <= 40
    const clipped = projectPoint3D(10, -20, -535, cam, VIEWPORT);
    expect(clipped.visible).toBe(false);
    expect(clipped.depth).toBeLessThanOrEqual(40);
  });
});

describe('computeStrataZMap', () => {
  it('maps multi-floor nodes monotonically and orders chapter strata planes by floor', () => {
    const nodes: Node3DInput[] = [
      makeNode({ id: 'ev1', nodeType: 'event', floorMin: 1, floorMax: 1 }),
      makeNode({ id: 'ev5', nodeType: 'event', floorMin: 5, floorMax: 5 }),
      makeNode({ id: 'ev10', nodeType: 'event', floorMin: 10, floorMax: 10 }),
      makeNode({ id: 'entA', nodeType: 'entity', floorMin: 1, floorMax: 10 }),
    ];
    const chapters: ChapterStratumInput[] = [
      { id: 'ch2', title: '第二章', floorStart: 6, floorEnd: 10, storyTimeSpan: '夜' },
      { id: 'ch1', title: '第一章', floorStart: 1, floorEnd: 5, storyTimeSpan: '晨' },
      { id: 'bad', title: '无效章', floorStart: 8, floorEnd: 3 },
    ];

    const res = computeStrataZMap(nodes, chapters, 300);
    expect(res.minFloor).toBe(1);
    expect(res.maxFloor).toBe(10);

    const z1 = res.zById.get('ev1')!;
    const z5 = res.zById.get('ev5')!;
    const z10 = res.zById.get('ev10')!;
    const zEnt = res.zById.get('entA')!;

    expect(z1).toBeCloseTo(-150, 6);
    expect(z10).toBeCloseTo(150, 6);
    expect(z1).toBeLessThan(z5);
    expect(z5).toBeLessThan(z10);
    // Entity weighted floor: 1*0.35 + 10*0.65 = 6.85 -> higher than ev5 (floor 5)
    expect(zEnt).toBeGreaterThan(z5);
    expect(zEnt).toBeLessThan(z10);

    expect(res.strataPlanes.map((p) => p.id)).toEqual(['ch1', 'ch2']);
    expect(res.strataPlanes[0].z).toBeLessThan(res.strataPlanes[1].z);
    expect(res.strataPlanes[0].storyTimeSpan).toBe('晨');
  });

  it('safely returns 0 for single-floor degeneration and handles empty input', () => {
    const nodes: Node3DInput[] = [
      makeNode({ id: 'e1', nodeType: 'event', floorMin: 7, floorMax: 7 }),
      makeNode({ id: 'ent1', nodeType: 'entity', floorMin: 7, floorMax: 7 }),
    ];
    const chapters: ChapterStratumInput[] = [
      { id: 'ch1', title: '序章', floorStart: 7, floorEnd: 7 },
    ];

    const single = computeStrataZMap(nodes, chapters);
    expect(single.minFloor).toBe(7);
    expect(single.maxFloor).toBe(7);
    expect(single.zById.get('e1')).toBe(0);
    expect(single.zById.get('ent1')).toBe(0);
    expect(single.strataPlanes[0].z).toBe(0);

    const empty = computeStrataZMap([]);
    expect(empty.zById.size).toBe(0);
    expect(empty.strataPlanes).toEqual([]);
    expect(empty.minFloor).toBe(0);
    expect(empty.maxFloor).toBe(0);
  });
});

describe('stepCloudZLayout', () => {
  it('is strictly deterministic for identical inputs', () => {
    const nodes: Node3DInput[] = Array.from({ length: 24 }, (_, i) =>
      makeNode({
        id: `n_${i}`,
        x: Math.cos(i) * 120,
        y: Math.sin(i) * 120,
        floorMin: i,
        floorMax: i,
      }),
    );
    const links: Link3DInput[] = Array.from({ length: 20 }, (_, i) => ({
      id: `l_${i}`,
      sourceId: `n_${i}`,
      targetId: `n_${(i + 3) % 24}`,
    }));

    const first = stepCloudZLayout(nodes, links);
    const second = stepCloudZLayout(nodes, links);

    expect(first.size).toBe(nodes.length);
    for (const node of nodes) {
      expect(first.get(node.id)).toBe(second.get(node.id));
      expect(Number.isFinite(first.get(node.id)!)).toBe(true);
    }
  });

  it('pulls connected nodes closer along Z than unconnected pairs', () => {
    const nodes: Node3DInput[] = [
      makeNode({ id: 'a', x: 0, y: 0 }),
      makeNode({ id: 'b', x: 180, y: 0 }),
      makeNode({ id: 'c', x: 0, y: 400 }),
      makeNode({ id: 'd', x: 180, y: 400 }),
    ];
    const links: Link3DInput[] = [{ id: 'ab', sourceId: 'a', targetId: 'b' }];
    const prevZ = new Map<string, number>([
      ['a', -160],
      ['b', 160],
      ['c', -160],
      ['d', 160],
    ]);

    const next = stepCloudZLayout(nodes, links, prevZ, 24);
    const connectedGap = Math.abs(next.get('a')! - next.get('b')!);
    const unconnectedGap = Math.abs(next.get('c')! - next.get('d')!);

    expect(connectedGap).toBeLessThan(unconnectedGap * 0.4);
  });

  it('computes 400-node cloud Z layout quickly with finite bounded coordinates', () => {
    const count = 400;
    const nodes: Node3DInput[] = Array.from({ length: count }, (_, i) =>
      makeNode({
        id: `node_${i}`,
        nodeType: i % 3 === 0 ? 'entity' : 'event',
        x: ((i * 73) % 800) - 400,
        y: ((i * 137) % 600) - 300,
        floorMin: i % 50,
        floorMax: (i % 50) + 5,
      }),
    );
    const links: Link3DInput[] = Array.from({ length: 700 }, (_, i) => ({
      id: `link_${i}`,
      sourceId: `node_${i % count}`,
      targetId: `node_${(i * 17 + 11) % count}`,
      isParticipation: i % 4 === 0,
    }));

    const start = performance.now();
    const zMap = stepCloudZLayout(nodes, links);
    const elapsedMs = performance.now() - start;

    expect(zMap.size).toBe(count);
    for (const v of zMap.values()) {
      expect(Number.isFinite(v)).toBe(true);
      expect(Math.abs(v)).toBeLessThanOrEqual(320);
    }
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe('sorting and 3D hit testing', () => {
  it('sorts items back-to-front without mutating input', () => {
    const items = [
      { id: 'near', depth: 200 },
      { id: 'far', depth: 900 },
      { id: 'mid', depth: 500 },
    ];
    const sorted = sortNodesBackToFront(items);
    expect(sorted.map((x) => x.id)).toEqual(['far', 'mid', 'near']);
    expect(items.map((x) => x.id)).toEqual(['near', 'far', 'mid']);
  });

  it('hits the closest foreground node when projected nodes overlap', () => {
    const nodes: Array<ProjectedNode3D & { radius: number }> = [
      { id: 'far', sx: 200, sy: 200, depth: 900, scale: 0.8, visible: true, depthAlpha: 0.4, radius: 18 },
      { id: 'near', sx: 204, sy: 200, depth: 420, scale: 1.2, visible: true, depthAlpha: 0.95, radius: 14 },
      { id: 'hidden', sx: 200, sy: 200, depth: 100, scale: 2.0, visible: false, depthAlpha: 1, radius: 20 },
    ];

    const backToFront = sortNodesBackToFront(nodes);
    expect(hitTestNodes3D(202, 200, backToFront, 4)).toBe('near');
    // Also works when passed unsorted
    expect(hitTestNodes3D(202, 200, nodes, 4)).toBe('near');
    // Misses far away
    expect(hitTestNodes3D(500, 500, backToFront, 4)).toBeNull();
  });

  it('ignores participation links and hits foreground link within threshold', () => {
    const links = [
      { id: 'part', x1: 100, y1: 100, x2: 300, y2: 100, depth: 200, isParticipation: true },
      { id: 'bg', x1: 100, y1: 100, x2: 300, y2: 100, depth: 800, isParticipation: false },
      { id: 'fg', x1: 200, y1: 50, x2: 200, y2: 150, depth: 450 },
    ];

    // At crossing point (200, 100), 'part' is ignored and foreground 'fg' wins over 'bg'
    expect(hitTestLinks3D(200, 100, links, 8)).toBe('fg');
    // Along 'bg' away from 'fg'
    expect(hitTestLinks3D(130, 104, links, 8)).toBe('bg');
    // Outside threshold
    expect(hitTestLinks3D(130, 120, links, 8)).toBeNull();
  });
});

describe('selectVisibleLabels3D', () => {
  it('culls colliding labels by priority then depth while forcibly keeping alwaysShow labels', () => {
    const candidates: LabelCandidate3D[] = [
      { id: 'pinned', sx: 200, sy: 200, width: 80, height: 22, depth: 950, priority: 1, alwaysShow: true },
      { id: 'blockedByPinned', sx: 210, sy: 200, width: 80, height: 22, depth: 200, priority: 100 },
      { id: 'highPrio', sx: 400, sy: 200, width: 80, height: 22, depth: 700, priority: 50 },
      { id: 'lowPrioOverlap', sx: 420, sy: 205, width: 80, height: 22, depth: 300, priority: 20 },
      { id: 'nearTie', sx: 600, sy: 200, width: 80, height: 22, depth: 300, priority: 10 },
      { id: 'farTieOverlap', sx: 615, sy: 200, width: 80, height: 22, depth: 600, priority: 10 },
    ];

    const visible = selectVisibleLabels3D(candidates, 10);
    expect(visible.has('pinned')).toBe(true);
    expect(visible.has('blockedByPinned')).toBe(false);
    expect(visible.has('highPrio')).toBe(true);
    expect(visible.has('lowPrioOverlap')).toBe(false);
    expect(visible.has('nearTie')).toBe(true);
    expect(visible.has('farTieOverlap')).toBe(false);

    // Even when maxLabels is smaller than the number of alwaysShow labels, alwaysShow labels are kept
    const forced = selectVisibleLabels3D(
      [
        { id: 'a1', sx: 100, sy: 100, width: 60, height: 20, depth: 500, priority: 1, alwaysShow: true },
        { id: 'a2', sx: 105, sy: 100, width: 60, height: 20, depth: 600, priority: 1, alwaysShow: true },
        { id: 'r1', sx: 300, sy: 300, width: 60, height: 20, depth: 200, priority: 99 },
      ],
      1,
    );
    expect(forced.has('a1')).toBe(true);
    expect(forced.has('a2')).toBe(true);
    expect(forced.has('r1')).toBe(false);
  });
});

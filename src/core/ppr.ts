import type { EdgeKind } from '../types/graph';
import type { DirectedTransitionGraph } from './relationGraph';
export const EDGE_WEIGHTS: Record<EdgeKind, number> = { CAUSES: 1.8, ENABLES: 1.5, FULFILLS: 1.5, CONTRADICTS: 1.3, STATE: 1.4, KNOWS: 1, UNAWARE_OF: 1.8, MISBELIEVES: 1.8, CONCEALS: 1.8, SYNONYM: 0.9 };

export const DEFAULT_PPR_DAMPING = 0.7;

/** Directed retrieval diffusion; does not infer truth or character access permissions. */
export function directedPersonalizedPageRank(
  graph: DirectedTransitionGraph,
  seeds: ReadonlyMap<string, number>,
  options: { damping?: number; maxIterations?: number; tolerance?: number } = {},
): Map<string, number> {
  const damping = options.damping ?? DEFAULT_PPR_DAMPING;
  const maxIterations = options.maxIterations ?? 100;
  const tolerance = options.tolerance ?? 1e-5;
  if (!Number.isFinite(damping) || damping < 0 || damping > 1) throw new RangeError('damping must be in [0, 1]');
  if (!Number.isInteger(maxIterations) || maxIterations < 1) throw new RangeError('maxIterations must be a positive integer');
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new RangeError('tolerance must be non-negative');

  const ids = graph.nodeIds;
  const index = new Map(ids.map((id, i) => [id, i]));
  const restart = new Float64Array(ids.length);
  let total = 0;
  for (let i = 0; i < ids.length; i++) {
    const seed = seeds.get(ids[i]) ?? 0;
    if (Number.isFinite(seed) && seed > 0) { restart[i] = seed; total += seed; }
  }
  if (total === 0) return new Map();
  for (let i = 0; i < ids.length; i++) restart[i] /= total;

  // Compile node IDs once, using the projection's precomputed outWeight.
  const links = ids.map(id => {
    const node = graph.nodes.get(id)!;
    return node.outWeight > 0
      ? node.outgoing.map(edge => ({ to: index.get(edge.toId)!, probability: edge.weight / node.outWeight }))
      : [];
  });
  let scores = new Float64Array(restart);
  let next = new Float64Array(ids.length);
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    for (let i = 0; i < ids.length; i++) next[i] = (1 - damping) * restart[i];
    let dangling = 0;
    for (let from = 0; from < ids.length; from++) {
      const outgoing = links[from];
      if (outgoing.length === 0) { dangling += scores[from]; continue; }
      const mass = damping * scores[from];
      for (let j = 0; j < outgoing.length; j++) next[outgoing[j].to] += mass * outgoing[j].probability;
    }
    let residual = 0;
    for (let i = 0; i < ids.length; i++) {
      next[i] += damping * dangling * restart[i];
      residual += Math.abs(next[i] - scores[i]);
    }
    const previous = scores;
    scores = next;
    next = previous;
    if (residual <= tolerance) break;
  }
  return new Map(ids.map((id, i) => [id, scores[i]]));
}

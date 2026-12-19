import type { ChapterSummaryNode, ProjectedGraph } from '../types/graph';
import type { RecallIntent } from '../types/recall';
import { EDGE_WEIGHTS } from './ppr';

export interface DirectedTransition {
  toId: string;
  weight: number;
  /** Retrieval metadata only; never resolves which endpoint is true. */
  conflict: boolean;
}

export interface DirectedTransitionNode {
  outgoing: readonly DirectedTransition[];
  outWeight: number;
}

export interface DirectedTransitionGraph {
  /** Sorted once so input Map insertion order cannot change diffusion. */
  nodeIds: readonly string[];
  nodes: ReadonlyMap<string, DirectedTransitionNode>;
  entityDegrees: ReadonlyMap<string, number>;
}

export interface RelationGraphOptions {
  queryText?: string;
  hubDegreeThreshold?: number;
  includeSpans?: boolean | ReadonlySet<string>;
}

/** Build a disposable retrieval projection without changing authoritative GraphEdges. */
export function buildRelationGraph(
  graph: ProjectedGraph,
  intent: RecallIntent,
  chapters: readonly ChapterSummaryNode[] = [],
  options: RelationGraphOptions = {},
): DirectedTransitionGraph {
  const validChapters = chapters.filter(c => c.chatId === graph.chatId && c.status === 'ok');
  const include = options.includeSpans ?? true;
  const spanIds = include === true ? [...graph.spans.keys()]
    : include === false ? [] : [...include].filter(id => graph.spans.has(id));
  const nodeIds = [...new Set([
    ...graph.entities.keys(), ...graph.events.keys(), ...spanIds,
    ...validChapters.map(c => c.id),
  ])].sort();
  const adjacency = new Map(nodeIds.map(id => [id, new Map<string, DirectedTransition>()]));
  const neighbors = new Map([...graph.entities.keys()].map(id => [id, new Set<string>()]));
  const historical = intent.kinds.includes('history') || intent.timeConstraint?.historical === true;
  const causal = intent.kinds.includes('causal');
  const epistemic = intent.kinds.includes('epistemic');
  const query = options.queryText ?? '';
  const asksReason = /为什么|为何|缘由|原因|怎么会|何以|\bwhy\b|\breason\b/iu.test(query);
  const asksConsequence = !asksReason && /(?:造成|引发|引起|导致|带来).{0,6}(?:什么|哪些|怎样|如何|后果|结果|影响|变化|后续)|后果|结果|影响|会怎样|接下来|\bconsequence|\boutcome|\bresult|\beffect|\bimpact/iu.test(query);

  const arc = (from: string, to: string, weight: number, conflict: boolean) => {
    if (!adjacency.has(from) || !adjacency.has(to) || !Number.isFinite(weight) || weight <= 0) return;
    if (from !== to) {
      neighbors.get(from)?.add(to);
      neighbors.get(to)?.add(from);
    }
    const links = adjacency.get(from)!;
    const previous = links.get(to);
    links.set(to, { toId: to, weight: (previous?.weight ?? 0) + weight, conflict: conflict || (previous?.conflict ?? false) });
  };
  const link = (from: string, to: string, forward: number, reverse = forward, conflict = false) => {
    arc(from, to, forward, conflict);
    // A self-loop is a single transition, not two copies of the same relation.
    if (from !== to) arc(to, from, reverse, conflict);
  };

  for (const edge of [...graph.edges.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    let weight = edge.weight * EDGE_WEIGHTS[edge.kind];
    if (edge.invalidAtFloor !== undefined) weight *= edge.kind === 'STATE' ? (historical ? 1 : 0.08) : 0.7;
    if (edge.kind === 'CAUSES' || edge.kind === 'ENABLES' || edge.kind === 'FULFILLS') {
      const forwardScale = asksConsequence ? 2.4 : asksReason ? 0.45 : causal ? 1.6 : 1.3;
      const reverseScale = asksReason ? 2.4 : asksConsequence ? 0.55 : causal ? 1.6 : 0.55;
      link(edge.fromId, edge.toId, weight * forwardScale, weight * reverseScale);
    } else if (edge.kind === 'KNOWS' || edge.kind === 'UNAWARE_OF' || edge.kind === 'MISBELIEVES' || edge.kind === 'CONCEALS') {
      link(edge.fromId, edge.toId, weight * (epistemic ? 1.6 : 1), weight * (epistemic ? 1.1 : 0.65));
    } else {
      link(edge.fromId, edge.toId, weight, weight, edge.kind === 'CONTRADICTS');
    }
  }
  for (const event of [...graph.events.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    for (const id of [...new Set([...event.actorIds, ...event.targetIds])].sort()) link(event.id, id, 1);
  }
  for (const spanId of spanIds.sort((a, b) => a.localeCompare(b))) {
    const span = graph.spans.get(spanId)!;
    for (const id of [...new Set([...span.entityIds, ...span.eventIds])].sort()) link(span.id, id, 0.6);
  }
  for (const chapter of validChapters.sort((a, b) => a.id.localeCompare(b.id))) {
    for (const id of [...new Set(chapter.keyEntityIds)].sort()) if (graph.entities.has(id)) link(chapter.id, id, 1);
    for (const id of [...new Set(chapter.milestoneEventIds)].sort()) if (graph.events.has(id)) link(chapter.id, id, 1.4);
  }

  const threshold = options.hubDegreeThreshold ?? 16;
  if (!Number.isFinite(threshold) || threshold <= 0) throw new RangeError('hubDegreeThreshold must be positive');
  const entityDegrees = new Map([...neighbors].map(([id, ids]) => [id, ids.size]));
  const hubFactor = (id: string) => {
    const degree = entityDegrees.get(id) ?? 0;
    return degree > threshold ? Math.sqrt(threshold / degree) : 1;
  };
  const nodes = new Map<string, DirectedTransitionNode>();
  for (const id of nodeIds) {
    const outgoing = [...adjacency.get(id)!.values()].sort((a, b) => a.toId.localeCompare(b.toId));
    let outWeight = 0;
    for (const transition of outgoing) {
      transition.weight *= hubFactor(id) * hubFactor(transition.toId);
      outWeight += transition.weight;
    }
    nodes.set(id, { outgoing, outWeight });
  }
  return { nodeIds, nodes, entityDegrees };
}

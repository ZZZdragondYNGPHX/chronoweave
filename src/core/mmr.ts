import type { EventNode, GraphEdge, ProjectedGraph } from '../types/graph';
import { cosineSimilarity } from './bm25';
import { normalizeForIndex, tokenizeText } from './tokenizer';

export const DEFAULT_MMR_LAMBDA = 0.75;

export interface MmrEventCandidate {
  event: EventNode;
  score: number;
}

export interface MmrOptions {
  graph: ProjectedGraph;
  lambda?: number;
  maxEvents?: number;
  protectedEvents?: ReadonlySet<string>;
  embeddings?: ReadonlyMap<string, ArrayLike<number>>;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const value of a) if (b.has(value)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

function eventTerms(event: EventNode): Set<string> {
  const cues = event.retrievalCues;
  return new Set(tokenizeText([
    event.atom, event.sceneTag ?? '', ...(cues?.concepts ?? []),
    ...(cues?.searchAliases ?? []), ...(cues?.implicitCues ?? []), cues?.contextHint ?? '',
  ].join(' ')).tokens);
}

/**
 * Deterministic event-level MMR. Complementary evidence is retained even when it
 * exceeds maxEvents; the Wire encoder remains the authority for the token limit.
 */
export function selectDiverseEventsMMR(
  candidates: readonly MmrEventCandidate[],
  options: MmrOptions,
): EventNode[] {
  const lambda = options.lambda ?? DEFAULT_MMR_LAMBDA;
  const maxEvents = options.maxEvents ?? 32;
  if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) throw new RangeError('lambda must be in [0, 1]');
  if (!Number.isInteger(maxEvents) || maxEvents < 0) throw new RangeError('maxEvents must be a non-negative integer');
  const items = [...new Map(candidates.map(candidate => [candidate.event.id, {
    ...candidate, score: Number.isFinite(candidate.score) ? candidate.score : 0,
  }])).values()]
    .sort((a, b) => b.score - a.score || a.event.id.localeCompare(b.event.id));
  const n = items.length;
  if (n === 0) return [];
  const { graph } = options;
  const index = new Map(items.map(({ event }, i) => [event.id, i]));
  const terms = items.map(({ event }) => eventTerms(event));
  const participants = items.map(({ event }) => new Set([...event.actorIds, ...event.targetIds]));
  const sources = items.map(({ event }) => new Set([`floor:${event.floorId}`]));
  for (const span of graph.spans.values()) {
    for (const id of span.eventIds) {
      const i = index.get(id);
      if (i !== undefined) sources[i].add(`span:${span.id}`);
    }
  }
  const vectors = items.map(({ event }) => event.embedding
    ?? (graph.invalidatedEmbeddingIds?.has(event.id) ? undefined : options.embeddings?.get(event.id)));
  const complementary = new Uint8Array(n * n);
  const guaranteed = items.map(({ event }) => options.protectedEvents?.has(event.id) ?? false);
  const protectPair = (a: number, b: number) => {
    if (a === b) return;
    complementary[a * n + b] = complementary[b * n + a] = 1;
    guaranteed[a] = guaranteed[b] = true;
  };
  const states = new Map<string, Array<{ edge: GraphEdge; events: number[] }>>();
  // targetId -> actorId -> Set<epistemic EdgeKind> so only differing views on the same target are complementary.
  const cognition = items.map(() => new Map<string, Map<string, Set<string>>>());
  const epistemicKinds = new Set(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);

  for (const edge of graph.edges.values()) {
    const from = index.get(edge.fromId), to = index.get(edge.toId);
    if (from !== undefined && to !== undefined
      && (edge.kind === 'CONTRADICTS' || edge.kind === 'CAUSES' || edge.kind === 'ENABLES' || edge.kind === 'FULFILLS')) {
      protectPair(from, to);
    }
    const subject = graph.entities.has(edge.fromId) ? edge.fromId
      : graph.entities.has(edge.toId) ? edge.toId : undefined;
    const evidenceEvents = subject && (edge.kind === 'STATE' || epistemicKinds.has(edge.kind))
      ? from !== undefined ? [from] : to !== undefined ? [to]
        : items.flatMap(({ event }, i) => event.floorId === edge.sourceFloor && participants[i].has(subject) ? [i] : [])
      : [];
    if (edge.kind === 'STATE' && subject) {
      const subjectStates = states.get(subject) ?? [];
      subjectStates.push({ edge, events: evidenceEvents });
      states.set(subject, subjectStates);
    }
    if (epistemicKinds.has(edge.kind) && subject) {
      const otherId = edge.fromId === subject ? edge.toId : edge.fromId;
      const otherIsEvent = graph.events.has(otherId);
      const targetKeys = otherIsEvent
        ? [
          `event:${otherId}`,
          ...graph.events.get(otherId)!.targetIds.map(tid => `topic:${tid}`),
        ]
        : [`entity:${otherId}`];
      for (const i of evidenceEvents) {
        for (const targetKey of targetKeys) {
          let byActor = cognition[i].get(targetKey);
          if (!byActor) { byActor = new Map(); cognition[i].set(targetKey, byActor); }
          const kinds = byActor.get(subject) ?? new Set<string>();
          kinds.add(edge.kind);
          byActor.set(subject, kinds);
        }
      }
    }
  }
  for (const subjectStates of states.values()) {
    for (let a = 0; a < subjectStates.length; a++) {
      for (let b = a + 1; b < subjectStates.length; b++) {
        const left = subjectStates[a], right = subjectStates[b];
        if (left.edge.validFromFloor === right.edge.validFromFloor && left.edge.invalidAtFloor === right.edge.invalidAtFloor) continue;
        for (const i of left.events) for (const j of right.events) protectPair(i, j);
      }
    }
  }

  const redundancy = new Float64Array(n * n);
  for (let a = 0; a < n; a++) {
    for (let b = a + 1; b < n; b++) {
      const lexical = jaccard(terms[a], terms[b]);
      const entities = jaccard(participants[a], participants[b]);
      const evidence = jaccard(sources[a], sources[b]);
      const left = items[a].event, right = items[b].event;
      for (const [targetKey, actorsA] of cognition[a]) {
        const actorsB = cognition[b].get(targetKey);
        if (!actorsB) continue;
        for (const [actorA, kindsA] of actorsA) {
          for (const [actorB, kindsB] of actorsB) {
            if (actorA !== actorB && [...kindsA].some(ka => [...kindsB].some(kb => ka !== kb))) protectPair(a, b);
          }
        }
      }
      const loopA = left.openLoop, loopB = right.openLoop;
      const matchesResolution = (promise: EventNode, fulfillment: EventNode) =>
        promise.openLoop?.resolvedAtFloor === fulfillment.floorId && entities > 0;
      if ((loopA && loopB && loopA.id === loopB.id && loopA.status !== loopB.status)
        || matchesResolution(left, right) || matchesResolution(right, left)
        || (loopA?.status === 'open' && loopB?.status === 'resolved' && entities > 0
          && normalizeForIndex(loopA.description) === normalizeForIndex(loopB.description))) protectPair(a, b);

      let similarity = 0.7 * lexical + 0.15 * entities + 0.15 * evidence;
      const va = vectors[a], vb = vectors[b];
      if (va?.length && vb?.length === va.length) {
        similarity = 0.75 * similarity + 0.25 * Math.max(0, Math.min(1, cosineSimilarity(va, vb)));
      }
      redundancy[a * n + b] = redundancy[b * n + a] = Math.max(0, Math.min(1, similarity));
    }
  }

  const peak = Math.max(0, ...items.map(item => Number.isFinite(item.score) ? item.score : 0));
  const relevance = items.map(item => peak > 0 && Number.isFinite(item.score) ? Math.max(0, item.score) / peak : 0);
  const maxSimilarity = new Float64Array(n);
  const remaining = new Set(items.map((_, i) => i));
  const selected: number[] = [];
  const limit = Math.max(maxEvents, guaranteed.filter(Boolean).length);
  let remainingGuaranteed = guaranteed.filter(Boolean).length;
  const select = (i: number) => {
    remaining.delete(i);
    selected.push(i);
    if (guaranteed[i]) remainingGuaranteed--;
    for (const j of remaining) {
      if (!complementary[j * n + i]) maxSimilarity[j] = Math.max(maxSimilarity[j], redundancy[j * n + i]);
    }
  };
  for (let i = 0; i < n; i++) if (options.protectedEvents?.has(items[i].event.id)) select(i);
  while (remaining.size > 0 && selected.length < limit) {
    let best = -1, bestScore = -Infinity;
    for (const i of remaining) {
      if (!guaranteed[i] && limit - selected.length <= remainingGuaranteed) continue;
      // Near-identical evidence may be omitted; complementary/protected items never are.
      if (!guaranteed[i] && maxSimilarity[i] >= 0.82) continue;
      const score = lambda * relevance[i] - (1 - lambda) * maxSimilarity[i];
      if (score > bestScore) { best = i; bestScore = score; }
    }
    if (best < 0) break;
    select(best);
  }
  return selected.map(i => items[i].event);
}

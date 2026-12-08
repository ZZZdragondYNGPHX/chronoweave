/**
 * Independent statistical PPMI co-occurrence index for MemoGraph Next (WP5 experimental).
 *
 * Iron laws:
 * - Strictly read-only statistical derivation over effective events.
 * - NEVER writes to or mutates `GraphEdge` / `ProjectedGraph`.
 * - NEVER participates in fact truth/falsity or character epistemic authority.
 * - NEVER overrides manual entity merges or splits.
 * - Zero LLM / network calls.
 */

import type { EntityNode, EventNode, ProjectedGraph } from '../types/graph';
import type { RetrievalCueMode } from '../types/recall';
import { buildFallbackRetrievalCues } from './retrievalIndex';
import { normalizeForIndex } from './tokenizer';

export const ASSOCIATIVE_INDEX_VERSION = 1;
export const DEFAULT_PMI_MIN_SUPPORT = 2;
export const DEFAULT_PMI_MAX_DF_RATIO = 0.45;
export const DEFAULT_PMI_MAX_NEIGHBORS = 8;

const MAX_CACHE_ENTRIES_PER_GRAPH = 8;
const ENTITY_KEY_PREFIX = 'ent::';
const CONCEPT_KEY_PREFIX = 'concept::';

export type AssociativeTermKind = 'entity' | 'concept';

export interface AssociativeNeighbor {
  readonly key: string;
  readonly kind: AssociativeTermKind;
  readonly id: string;
  readonly ppmi: number;
  readonly coCount: number;
  readonly df: number;
}

export interface AssociativeIndexOptions {
  /** Exact set of allowed floor IDs (e.g. recall truncated floors). */
  allowedFloors?: Iterable<number>;
  /** Optional pre-filtered entities in scope. */
  entities?: ReadonlyMap<string, EntityNode>;
  /** Optional pre-filtered events in scope. */
  events?: ReadonlyMap<string, EventNode>;
  /** Cue resolution mode aligned with RetrievalIndex (default 'all'). */
  cueMode?: RetrievalCueMode;
  /** Minimum co-occurrence support c(x, y) required to retain an association (default 3). */
  minSupport?: number;
  /** Maximum document-frequency ratio DF(x)/N allowed before filtering hub/protagonist terms (default 0.45). */
  maxDfRatio?: number;
  /** Maximum PPMI neighbors retained per term (default 8). */
  maxNeighbors?: number;
}

export interface ExpandEventsByPmiOptions {
  /** Max events scored per associated neighbor term to prevent flooding (default 10). */
  perTargetEventLimit?: number;
  /** Minimum PPMI value required for a neighbor to contribute (default 0). */
  minPpmi?: number;
}

export interface AssociativeIndex {
  readonly version: number;
  readonly fingerprint: string;
  readonly totalEvents: number;
  readonly minSupport: number;
  readonly maxDfRatio: number;
  readonly maxNeighbors: number;
  readonly termDf: ReadonlyMap<string, number>;
  readonly filteredHighDfKeys: ReadonlySet<string>;
  readonly conceptKeys: ReadonlySet<string>;
  /** Get bounded PPMI neighbors for an entity ID (empty if filtered or absent). */
  getEntityNeighbors(entityId: string): readonly AssociativeNeighbor[];
  /** Get bounded PPMI neighbors for a concept phrase (empty if filtered or absent). */
  getConceptNeighbors(concept: string): readonly AssociativeNeighbor[];
  /** Get bounded PPMI neighbors for a raw internal term key (`ent::...` or `concept::...`). */
  getNeighborsByKey(key: string): readonly AssociativeNeighbor[];
  /** Find indexed concept strings explicitly appearing in a query string. */
  matchQueryConcepts(query: string): string[];
  /**
   * Expand seed entities & concepts to derived associative event scores.
   * Strictly returns low-weight derived scores; never mutates `GraphEdge`.
   */
  expandEventsByPmi(
    seedEntityIds: Iterable<string>,
    seedConcepts: Iterable<string>,
    events: ReadonlyMap<string, EventNode>,
    options?: ExpandEventsByPmiOptions,
  ): Map<string, number>;
}

/**
 * Exact Positive Pointwise Mutual Information:
 *   PPMI(x, y) = max(0, ln(N * c(x, y) / (c(x) * c(y))))
 */
export function computePpmi(
  totalEvents: number,
  countX: number,
  countY: number,
  coCount: number,
): number {
  if (
    !Number.isFinite(totalEvents) || !Number.isFinite(countX)
    || !Number.isFinite(countY) || !Number.isFinite(coCount)
  ) {
    return 0;
  }
  if (totalEvents <= 0 || countX <= 0 || countY <= 0 || coCount <= 0) return 0;
  const ratio = (totalEvents * coCount) / (countX * countY);
  if (!Number.isFinite(ratio) || ratio <= 1) return 0;
  return Math.log(ratio);
}

export function toEntityTermKey(entityId: string): string {
  return `${ENTITY_KEY_PREFIX}${entityId}`;
}

export function toConceptTermKey(concept: string): string | null {
  const norm = normalizeForIndex(concept).trim().replace(/\s+/g, ' ');
  if (!norm || Array.from(norm).length < 2) return null;
  return `${CONCEPT_KEY_PREFIX}${norm}`;
}

function parseTermKey(key: string): { kind: AssociativeTermKind; id: string } {
  if (key.startsWith(ENTITY_KEY_PREFIX)) {
    return { kind: 'entity', id: key.slice(ENTITY_KEY_PREFIX.length) };
  }
  return { kind: 'concept', id: key.slice(CONCEPT_KEY_PREFIX.length) };
}

class StreamHasher {
  private h1 = 0x811c9dc5;
  private h2 = 0x9e3779b9;

  sep(code = 0x1f): void {
    this.h1 = Math.imul(this.h1 ^ code, 0x01000193);
    this.h2 = Math.imul(this.h2 ^ (code + 0x51), 0x85ebca6b);
  }

  num(value: number | undefined): void {
    if (value === undefined) {
      this.sep(0x02);
      return;
    }
    const v = Number.isFinite(value) ? Math.round(value * 1e4) : 0;
    this.h1 = Math.imul(this.h1 ^ (v & 0xffff), 0x01000193);
    this.h1 = Math.imul(this.h1 ^ ((v >>> 16) & 0xffff), 0x01000193);
    this.h2 = Math.imul(this.h2 ^ v, 0x85ebca6b);
    this.sep(0x1d);
  }

  str(value: string | undefined): void {
    if (!value) {
      this.sep(0x01);
      return;
    }
    let a = this.h1;
    let b = this.h2;
    const len = value.length;
    for (let i = 0; i < len; i++) {
      const ch = value.charCodeAt(i);
      a = Math.imul(a ^ ch, 0x01000193);
      b = Math.imul(b ^ ((ch << 5) ^ i), 0x85ebca6b);
    }
    this.h1 = Math.imul(a ^ len, 0x01000193);
    this.h2 = Math.imul(b ^ (len + 0x7f), 0x85ebca6b);
    this.sep(0x1f);
  }

  strList(list: readonly string[] | undefined): void {
    if (!list || list.length === 0) {
      this.sep(0x03);
      return;
    }
    this.num(list.length);
    for (let i = 0; i < list.length; i++) this.str(list[i]);
    this.sep(0x1e);
  }

  digest(): string {
    let a = this.h1 >>> 0;
    let b = this.h2 >>> 0;
    a ^= a >>> 16;
    a = Math.imul(a, 0x85ebca6b) >>> 0;
    a ^= a >>> 13;
    b ^= b >>> 16;
    b = Math.imul(b, 0xc2b2ae35) >>> 0;
    b ^= b >>> 13;
    return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`;
  }
}

interface ResolvedAssociativeScope {
  entities: ReadonlyMap<string, EntityNode>;
  events: ReadonlyMap<string, EventNode>;
  sortedAllowedFloors?: number[];
  cueMode: RetrievalCueMode;
  minSupport: number;
  maxDfRatio: number;
  maxNeighbors: number;
}

function resolveAssociativeScope(
  graph: ProjectedGraph,
  options: AssociativeIndexOptions = {},
): ResolvedAssociativeScope {
  const minSupport = options.minSupport ?? DEFAULT_PMI_MIN_SUPPORT;
  const maxDfRatio = options.maxDfRatio ?? DEFAULT_PMI_MAX_DF_RATIO;
  const maxNeighbors = options.maxNeighbors ?? DEFAULT_PMI_MAX_NEIGHBORS;
  const cueMode: RetrievalCueMode = options.cueMode ?? 'all';

  if (!Number.isInteger(minSupport) || minSupport < 1) {
    throw new RangeError('pmiMinSupport must be a positive integer');
  }
  if (!Number.isFinite(maxDfRatio) || maxDfRatio <= 0 || maxDfRatio > 1) {
    throw new RangeError('maxDfRatio must be in (0, 1]');
  }
  if (!Number.isInteger(maxNeighbors) || maxNeighbors < 0) {
    throw new RangeError('pmiMaxNeighbors must be a non-negative integer');
  }

  let sortedAllowedFloors: number[] | undefined;
  let allowedSet: Set<number> | undefined;
  if (options.allowedFloors !== undefined) {
    sortedAllowedFloors = [...new Set(options.allowedFloors)].sort((a, b) => a - b);
    allowedSet = new Set(sortedAllowedFloors);
  }

  let events: ReadonlyMap<string, EventNode>;
  if (options.events) {
    events = options.events;
  } else if (allowedSet) {
    const filtered = new Map<string, EventNode>();
    for (const [id, ev] of graph.events) {
      if (allowedSet.has(ev.floorId)) filtered.set(id, ev);
    }
    events = filtered;
  } else {
    events = graph.events;
  }

  let entities: ReadonlyMap<string, EntityNode>;
  if (options.entities) {
    entities = options.entities;
  } else if (sortedAllowedFloors) {
    const maxAllowed = sortedAllowedFloors.length > 0
      ? sortedAllowedFloors[sortedAllowedFloors.length - 1]
      : -1;
    const filtered = new Map<string, EntityNode>();
    for (const [id, entity] of graph.entities) {
      if (entity.firstFloor <= maxAllowed) filtered.set(id, entity);
    }
    entities = filtered;
  } else {
    entities = graph.entities;
  }

  return {
    entities,
    events,
    sortedAllowedFloors,
    cueMode,
    minSupport,
    maxDfRatio,
    maxNeighbors,
  };
}

function hashAssociativeScope(graph: ProjectedGraph, scope: ResolvedAssociativeScope): string {
  const h = new StreamHasher();
  h.num(ASSOCIATIVE_INDEX_VERSION);
  h.str(graph.chatId);

  h.num(graph.activeFloorSwipes.length);
  for (let i = 0; i < graph.activeFloorSwipes.length; i++) {
    h.num(graph.activeFloorSwipes[i].floorId);
    h.num(graph.activeFloorSwipes[i].swipeId);
  }
  h.sep(0x10);

  h.str(scope.cueMode);
  h.num(scope.minSupport);
  h.num(scope.maxDfRatio);
  h.num(scope.maxNeighbors);
  if (scope.sortedAllowedFloors) {
    h.num(scope.sortedAllowedFloors.length);
    for (let i = 0; i < scope.sortedAllowedFloors.length; i++) {
      h.num(scope.sortedAllowedFloors[i]);
    }
  } else {
    h.sep(0x04);
  }
  h.sep(0x11);

  h.num(scope.entities.size);
  for (const entity of scope.entities.values()) {
    h.str(entity.id);
    h.str(entity.name);
    h.str(entity.kind);
    h.strList(entity.aliases);
  }
  h.sep(0x12);

  h.num(scope.events.size);
  for (const event of scope.events.values()) {
    h.str(event.id);
    h.num(event.floorId);
    h.num(event.swipeId);
    h.str(event.atom);
    h.str(event.causalNotes);
    h.str(event.sceneTag);
    h.strList(event.actorIds);
    h.strList(event.targetIds);
    h.num(event.salience >= 0.4 ? 1 : 0);
    if (event.openLoop) {
      h.str(event.openLoop.status);
      h.str(event.openLoop.description);
      h.str(event.openLoop.triggerCondition);
    } else {
      h.sep(0x05);
    }
    if (event.retrievalCues) {
      h.num(event.retrievalCues.version);
      h.strList(event.retrievalCues.concepts);
    } else {
      h.sep(0x06);
    }
  }
  h.sep(0x13);

  const ov = graph.manualOverrides;
  if (ov) {
    h.strList(ov.deletedEntityIds);
    h.strList(ov.deletedEventIds);
    for (const [src, dst] of Object.entries(ov.mergedEntities)) {
      h.str(src);
      h.str(dst);
    }
    for (const key of Object.keys(ov.entityPatches)) h.str(key);
    for (const key of Object.keys(ov.eventPatches)) h.str(key);
  }

  return h.digest();
}

export function computeAssociativeIndexFingerprint(
  graph: ProjectedGraph,
  options: AssociativeIndexOptions = {},
): string {
  const scope = resolveAssociativeScope(graph, options);
  return hashAssociativeScope(graph, scope);
}

function extractEventConceptKeys(
  event: EventNode,
  entities: ReadonlyMap<string, EntityNode>,
  cueMode: RetrievalCueMode,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | undefined) => {
    if (!raw) return;
    const key = toConceptTermKey(raw);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(key);
  };

  push(event.sceneTag);
  if (cueMode !== 'none') {
    const cues = cueMode === 'fallback'
      ? buildFallbackRetrievalCues(event, entities)
      : (event.retrievalCues ?? buildFallbackRetrievalCues(event, entities));
    if (cues?.concepts) {
      for (const c of cues.concepts) push(c);
    }
  }
  return out;
}

function buildAssociativeIndexFromScope(
  fingerprint: string,
  scope: ResolvedAssociativeScope,
): AssociativeIndex {
  const totalEvents = scope.events.size;
  const termDf = new Map<string, number>();
  const termToEventIds = new Map<string, string[]>();
  const eventTermLists: Array<{ eventId: string; keys: string[] }> = [];
  const conceptKeys = new Set<string>();

  // Pass 1: collect distinct entity & concept keys per event and compute DF
  for (const event of scope.events.values()) {
    const seen = new Set<string>();
    const keys: string[] = [];

    for (const id of event.actorIds) {
      if (!scope.entities.has(id)) continue;
      const k = toEntityTermKey(id);
      if (seen.has(k)) continue;
      seen.add(k);
      keys.push(k);
    }
    for (const id of event.targetIds) {
      if (!scope.entities.has(id)) continue;
      const k = toEntityTermKey(id);
      if (seen.has(k)) continue;
      seen.add(k);
      keys.push(k);
    }
    const concepts = extractEventConceptKeys(event, scope.entities, scope.cueMode);
    for (let i = 0; i < concepts.length; i++) {
      const k = concepts[i];
      if (seen.has(k)) continue;
      seen.add(k);
      keys.push(k);
      conceptKeys.add(k);
    }

    if (keys.length === 0) continue;
    keys.sort();
    eventTermLists.push({ eventId: event.id, keys });

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      termDf.set(k, (termDf.get(k) ?? 0) + 1);
      let posting = termToEventIds.get(k);
      if (!posting) {
        posting = [];
        termToEventIds.set(k, posting);
      }
      posting.push(event.id);
    }
  }

  // Anti-drift filter: identify high-DF generalized/protagonist terms (DF / N > maxDfRatio)
  const filteredHighDfKeys = new Set<string>();
  const eligibleKeys = new Set<string>();
  if (totalEvents > 0) {
    for (const [key, df] of termDf) {
      if (df / totalEvents > scope.maxDfRatio) {
        filteredHighDfKeys.add(key);
        continue;
      }
      // If df < minSupport, no pair containing `key` can ever reach `minSupport`.
      if (df >= scope.minSupport) {
        eligibleKeys.add(key);
      }
    }
  }

  // Pass 2: count co-occurrences only among eligible terms
  const pairCounts = new Map<string, number>();
  const PAIR_SEP = '\u0000';
  if (scope.maxNeighbors > 0 && eligibleKeys.size >= 2) {
    for (let e = 0; e < eventTermLists.length; e++) {
      const keys = eventTermLists[e].keys;
      const active: string[] = [];
      for (let i = 0; i < keys.length; i++) {
        if (eligibleKeys.has(keys[i])) active.push(keys[i]);
      }
      if (active.length < 2) continue;
      for (let i = 0; i < active.length; i++) {
        const a = active[i];
        for (let j = i + 1; j < active.length; j++) {
          const pairKey = `${a}${PAIR_SEP}${active[j]}`;
          pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
        }
      }
    }
  }

  // Build bounded PPMI neighbor lists
  const neighborMap = new Map<string, AssociativeNeighbor[]>();
  const pushNeighbor = (from: string, to: string, ppmi: number, coCount: number, dfTo: number) => {
    let list = neighborMap.get(from);
    if (!list) {
      list = [];
      neighborMap.set(from, list);
    }
    const parsed = parseTermKey(to);
    list.push({ key: to, kind: parsed.kind, id: parsed.id, ppmi, coCount, df: dfTo });
  };

  for (const [pairKey, coCount] of pairCounts) {
    if (coCount < scope.minSupport) continue;
    const sepIdx = pairKey.indexOf(PAIR_SEP);
    const a = pairKey.slice(0, sepIdx);
    const b = pairKey.slice(sepIdx + 1);
    const dfA = termDf.get(a) ?? 0;
    const dfB = termDf.get(b) ?? 0;
    const ppmi = computePpmi(totalEvents, dfA, dfB, coCount);
    if (ppmi <= 0) continue;
    pushNeighbor(a, b, ppmi, coCount, dfB);
    pushNeighbor(b, a, ppmi, coCount, dfA);
  }

  for (const [key, list] of neighborMap) {
    list.sort((a, b) =>
      (Math.abs(b.ppmi - a.ppmi) > 1e-12 ? b.ppmi - a.ppmi : 0)
      || b.coCount - a.coCount
      || a.key.localeCompare(b.key),
    );
    if (list.length > scope.maxNeighbors) {
      neighborMap.set(key, list.slice(0, scope.maxNeighbors));
    }
  }

  // Precompute normalized eligible concept surfaces for fast query concept lookup
  const searchableConcepts: Array<{ surface: string; key: string }> = [];
  for (const key of conceptKeys) {
    if (filteredHighDfKeys.has(key)) continue;
    const surface = key.slice(CONCEPT_KEY_PREFIX.length);
    if (surface.length >= 2) searchableConcepts.push({ surface, key });
  }
  searchableConcepts.sort((a, b) => b.surface.length - a.surface.length || a.surface.localeCompare(b.surface));

  const EMPTY_NEIGHBORS: readonly AssociativeNeighbor[] = [];

  const getNeighborsByKey = (key: string): readonly AssociativeNeighbor[] => {
    if (filteredHighDfKeys.has(key)) return EMPTY_NEIGHBORS;
    return neighborMap.get(key) ?? EMPTY_NEIGHBORS;
  };

  const getEntityNeighbors = (entityId: string): readonly AssociativeNeighbor[] =>
    getNeighborsByKey(toEntityTermKey(entityId));

  const getConceptNeighbors = (concept: string): readonly AssociativeNeighbor[] => {
    const key = toConceptTermKey(concept);
    return key ? getNeighborsByKey(key) : EMPTY_NEIGHBORS;
  };

  const matchQueryConcepts = (query: string): string[] => {
    if (!query || searchableConcepts.length === 0) return [];
    const normQuery = normalizeForIndex(query);
    if (!normQuery) return [];
    const matched: string[] = [];
    for (let i = 0; i < searchableConcepts.length; i++) {
      const { surface } = searchableConcepts[i];
      if (normQuery.includes(surface)) {
        matched.push(surface);
        if (matched.length >= 8) break;
      }
    }
    return matched;
  };

  const expandEventsByPmi = (
    seedEntityIds: Iterable<string>,
    seedConcepts: Iterable<string>,
    events: ReadonlyMap<string, EventNode>,
    options: ExpandEventsByPmiOptions = {},
  ): Map<string, number> => {
    const scores = new Map<string, number>();
    if (totalEvents === 0 || events.size === 0 || scope.maxNeighbors === 0) return scores;

    const perTargetEventLimit = Math.max(1, options.perTargetEventLimit ?? 10);
    const minPpmi = Math.max(0, options.minPpmi ?? 0);

    const seedKeys = new Set<string>();
    const seedKinds = new Map<string, AssociativeTermKind>();
    for (const id of seedEntityIds) {
      if (!id) continue;
      const k = toEntityTermKey(id);
      if (filteredHighDfKeys.has(k)) continue;
      seedKeys.add(k);
      seedKinds.set(k, 'entity');
    }
    for (const c of seedConcepts) {
      if (!c) continue;
      const k = toConceptTermKey(c);
      if (!k || filteredHighDfKeys.has(k)) continue;
      seedKeys.add(k);
      seedKinds.set(k, 'concept');
    }
    if (seedKeys.size === 0) return scores;

    // Aggregate derived neighbor weights from seeds (never duplicating seed terms directly)
    const targetWeights = new Map<string, { weight: number; kind: AssociativeTermKind }>();
    for (const seedKey of seedKeys) {
      const seedKind = seedKinds.get(seedKey)!;
      const neighbors = getNeighborsByKey(seedKey);
      for (let i = 0; i < neighbors.length; i++) {
        const nb = neighbors[i];
        if (nb.ppmi <= minPpmi || seedKeys.has(nb.key) || filteredHighDfKeys.has(nb.key)) continue;
        // Slightly discount pure concept-to-concept hops to guard against cross-theme drift
        const kindFactor = seedKind === 'concept' && nb.kind === 'concept' ? 0.7 : 1.0;
        const rankDecay = 1 / (1 + 0.12 * i);
        const contrib = nb.ppmi * kindFactor * rankDecay;
        const prev = targetWeights.get(nb.key);
        if (!prev) {
          targetWeights.set(nb.key, { weight: contrib, kind: nb.kind });
        } else {
          const combined = Math.max(prev.weight, contrib) + 0.2 * Math.min(prev.weight, contrib);
          targetWeights.set(nb.key, { weight: combined, kind: nb.kind });
        }
      }
    }
    if (targetWeights.size === 0) return scores;

    const denom = Math.log(1 + totalEvents) || 1;
    for (const [targetKey, { weight }] of targetWeights) {
      const posting = termToEventIds.get(targetKey);
      if (!posting || posting.length === 0) continue;

      const df = termDf.get(targetKey) ?? 1;
      const specificity = Math.log(1 + totalEvents / df) / denom;

      const candidateEvents: EventNode[] = [];
      for (let i = 0; i < posting.length; i++) {
        const ev = events.get(posting[i]);
        if (ev) candidateEvents.push(ev);
      }
      if (candidateEvents.length === 0) continue;

      candidateEvents.sort((a, b) =>
        (Math.abs(b.salience - a.salience) > 1e-6 ? b.salience - a.salience : 0)
        || b.floorId - a.floorId
        || a.id.localeCompare(b.id),
      );
      const bounded = candidateEvents.slice(0, perTargetEventLimit);

      for (let i = 0; i < bounded.length; i++) {
        const ev = bounded[i];
        const eventContrib = weight * specificity * (0.7 + 0.3 * ev.salience) / (1 + 0.08 * i);
        const prev = scores.get(ev.id) ?? 0;
        const next = prev > 0
          ? Math.max(prev, eventContrib) + 0.15 * Math.min(prev, eventContrib)
          : eventContrib;
        scores.set(ev.id, next);
      }
    }

    return scores;
  };

  return {
    version: ASSOCIATIVE_INDEX_VERSION,
    fingerprint,
    totalEvents,
    minSupport: scope.minSupport,
    maxDfRatio: scope.maxDfRatio,
    maxNeighbors: scope.maxNeighbors,
    termDf,
    filteredHighDfKeys,
    conceptKeys,
    getEntityNeighbors,
    getConceptNeighbors,
    getNeighborsByKey,
    matchQueryConcepts,
    expandEventsByPmi,
  };
}

let associativeCache = new WeakMap<ProjectedGraph, Map<string, AssociativeIndex>>();

/**
 * Retrieve a cached AssociativeIndex for `(graph, scope)` or build and cache a fresh one.
 * Automatically invalidates whenever events, entities, cues, swipe paths, overrides, or options change.
 */
export function getOrBuildAssociativeIndex(
  graph: ProjectedGraph,
  options: AssociativeIndexOptions = {},
): AssociativeIndex {
  const scope = resolveAssociativeScope(graph, options);
  const fingerprint = hashAssociativeScope(graph, scope);

  let byFingerprint = associativeCache.get(graph);
  const hit = byFingerprint?.get(fingerprint);
  if (hit) return hit;

  const built = buildAssociativeIndexFromScope(fingerprint, scope);
  if (!byFingerprint) {
    byFingerprint = new Map();
    associativeCache.set(graph, byFingerprint);
  }
  byFingerprint.set(fingerprint, built);

  if (byFingerprint.size > MAX_CACHE_ENTRIES_PER_GRAPH) {
    const oldestKey = byFingerprint.keys().next().value;
    if (oldestKey !== undefined) byFingerprint.delete(oldestKey);
  }

  return built;
}

/**
 * Convenience top-level wrapper for expanding seed entities/concepts via a built AssociativeIndex.
 * Strictly returns derived low-weight scores and never modifies `GraphEdge`.
 */
export function expandEventsByPmi(
  index: AssociativeIndex,
  seedEntityIds: Iterable<string>,
  seedConcepts: Iterable<string>,
  events: ReadonlyMap<string, EventNode>,
  options?: ExpandEventsByPmiOptions,
): Map<string, number> {
  return index.expandEventsByPmi(seedEntityIds, seedConcepts, events, options);
}

/** Reset the in-memory WeakMap cache (intended for tests and cold-start benchmarks). */
export function clearAssociativeIndexCache(): void {
  associativeCache = new WeakMap();
}

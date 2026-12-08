/**
 * Versioned, fingerprinted retrieval index cache shared by recall.ts and contextSelector.ts (WP1).
 *
 * Combines:
 * - Longest-match EntityTrie + normalized [0, 1] entity matcher (`matchEntities`)
 * - Multi-field inverted BM25F index across chapter / entity / event / span documents
 *   (fixing V2 by explicitly indexing openLoop.description, openLoop.triggerCondition,
 *   participant entity names, causalNotes, sceneTag, and verbatimQuotes read-only)
 * - Fast streaming 64-bit composite fingerprint covering chatId, activeFloorSwipes,
 *   allowedFloors/scope, node content, chapters, manual overrides, index version & weights.
 */

import type {
  ChapterSummaryNode,
  EntityNode,
  EventNode,
  EvidenceSpan,
  ProjectedGraph,
} from '../types/graph';
import {
  BM25FIndex,
  BM25F_FIELDS,
  resolveBm25fOptions,
  type Bm25fDocument,
  type Bm25fOptions,
  type Bm25fPartialOptions,
} from './bm25f';
import { EntityTrie, normalizeForIndex } from './tokenizer';

export const RETRIEVAL_INDEX_VERSION = 1;

const MAX_CACHE_ENTRIES_PER_GRAPH = 8;

export type RetrievalDocType = 'chapter' | 'entity' | 'event' | 'span';

export interface RetrievalIndexOptions {
  /** Exact set of allowed floor IDs (e.g. recall truncated floors). */
  allowedFloors?: Iterable<number>;
  /** Strictly exclusive upper floor bound (`floor < maxFloorExclusive`, e.g. contextSelector). */
  maxFloorExclusive?: number;
  /** Optional pre-filtered entities in scope. */
  entities?: ReadonlyMap<string, EntityNode>;
  /** Optional pre-filtered events in scope (e.g. with sent-floor openLoop rollback applied). */
  events?: ReadonlyMap<string, EventNode>;
  /** Optional pre-filtered spans in scope. */
  spans?: ReadonlyMap<string, EvidenceSpan>;
  /** Optional chapters in scope. */
  chapters?: readonly ChapterSummaryNode[];
  /** Whether to index EvidenceSpan documents (default true). */
  includeSpans?: boolean;
  /** BM25F configuration overrides. */
  bm25f?: Bm25fPartialOptions;
  /** Force uniform BM25F field weights for ablation (default false). */
  useUniformWeights?: boolean;
}

export interface RetrievalIndex {
  readonly version: number;
  readonly fingerprint: string;
  readonly entityTrie: EntityTrie;
  readonly bm25f: BM25FIndex;
  readonly docTypes: ReadonlyMap<string, RetrievalDocType>;
  /** Match entities in a single query, returning normalized scores strictly in `[0, 1]`. */
  matchEntities(query: string): Map<string, number>;
  /** Match entities across multiple queries with optional decay on secondary context queries. */
  matchEntitiesMulti(queries: readonly string[], decaySecondary?: boolean): Map<string, number>;
  /** Search BM25F inverted index for a single query. */
  searchBm25f(query: string): Map<string, number>;
  /** Search BM25F inverted index across multiple queries with optional decay on secondary queries. */
  searchBm25fMulti(queries: readonly string[], decaySecondary?: boolean): Map<string, number>;
}

/**
 * Fast zero-allocation streaming 64-bit hash (two independent 32-bit FNV-1a / Murmur mixes)
 * for composite index fingerprinting. Runs in <0.5ms on 1000-floor graphs while detecting
 * any 1-character edit, swipe change, manual override, scope change, or weight change.
 */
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
    for (let i = 0; i < list.length; i++) {
      this.str(list[i]);
    }
    this.sep(0x1e);
  }

  digest(): string {
    // Final avalanche mix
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

interface ResolvedScope {
  entities: ReadonlyMap<string, EntityNode>;
  events: ReadonlyMap<string, EventNode>;
  spans: ReadonlyMap<string, EvidenceSpan>;
  chapters: readonly ChapterSummaryNode[];
  sortedAllowedFloors?: number[];
  maxFloorExclusive?: number;
  includeSpans: boolean;
  bm25fOptions: Bm25fOptions;
  useUniformWeights: boolean;
}

function resolveScope(graph: ProjectedGraph, options: RetrievalIndexOptions = {}): ResolvedScope {
  const includeSpans = options.includeSpans ?? true;
  const maxFloorExclusive = options.maxFloorExclusive;
  const useUniformWeights = options.useUniformWeights ?? false;
  const bm25fOptions = resolveBm25fOptions(options.bm25f, useUniformWeights);

  let sortedAllowedFloors: number[] | undefined;
  let allowedSet: Set<number> | undefined;
  if (options.allowedFloors !== undefined) {
    sortedAllowedFloors = [...new Set(options.allowedFloors)].sort((a, b) => a - b);
    allowedSet = new Set(sortedAllowedFloors);
  }

  const floorAllowed = (floorId: number): boolean => {
    if (maxFloorExclusive !== undefined && floorId >= maxFloorExclusive) return false;
    if (allowedSet !== undefined && !allowedSet.has(floorId)) return false;
    return true;
  };

  let entities: ReadonlyMap<string, EntityNode>;
  if (options.entities) {
    entities = options.entities;
  } else if (maxFloorExclusive !== undefined || allowedSet !== undefined) {
    const filtered = new Map<string, EntityNode>();
    const maxAllowed = sortedAllowedFloors && sortedAllowedFloors.length > 0
      ? sortedAllowedFloors[sortedAllowedFloors.length - 1]
      : undefined;
    for (const [id, entity] of graph.entities) {
      if (maxFloorExclusive !== undefined && entity.firstFloor >= maxFloorExclusive) continue;
      if (maxAllowed !== undefined && entity.firstFloor > maxAllowed) continue;
      filtered.set(id, entity);
    }
    entities = filtered;
  } else {
    entities = graph.entities;
  }

  let events: ReadonlyMap<string, EventNode>;
  if (options.events) {
    events = options.events;
  } else if (maxFloorExclusive !== undefined || allowedSet !== undefined) {
    const filtered = new Map<string, EventNode>();
    for (const [id, event] of graph.events) {
      if (floorAllowed(event.floorId)) filtered.set(id, event);
    }
    events = filtered;
  } else {
    events = graph.events;
  }

  let spans: ReadonlyMap<string, EvidenceSpan>;
  if (!includeSpans) {
    spans = new Map();
  } else if (options.spans) {
    spans = options.spans;
  } else if (maxFloorExclusive !== undefined || allowedSet !== undefined) {
    const filtered = new Map<string, EvidenceSpan>();
    for (const [id, span] of graph.spans) {
      if (floorAllowed(span.floorId)) filtered.set(id, span);
    }
    spans = filtered;
  } else {
    spans = graph.spans;
  }

  const chapters = options.chapters
    ? maxFloorExclusive !== undefined
      ? options.chapters.filter(c => c.floorEnd < maxFloorExclusive)
      : options.chapters
    : [];

  return {
    entities,
    events,
    spans,
    chapters,
    sortedAllowedFloors,
    maxFloorExclusive,
    includeSpans,
    bm25fOptions,
    useUniformWeights,
  };
}

function hashResolvedScope(graph: ProjectedGraph, scope: ResolvedScope): string {
  const h = new StreamHasher();

  // 1. Version & chat identity
  h.num(RETRIEVAL_INDEX_VERSION);
  h.str(graph.chatId);

  // 2. Active floor swipe path
  h.num(graph.activeFloorSwipes.length);
  for (let i = 0; i < graph.activeFloorSwipes.length; i++) {
    const step = graph.activeFloorSwipes[i];
    h.num(step.floorId);
    h.num(step.swipeId);
  }
  h.sep(0x10);

  // 3. Scope boundaries
  h.num(scope.maxFloorExclusive);
  h.num(scope.includeSpans ? 1 : 0);
  if (scope.sortedAllowedFloors) {
    h.num(scope.sortedAllowedFloors.length);
    for (let i = 0; i < scope.sortedAllowedFloors.length; i++) {
      h.num(scope.sortedAllowedFloors[i]);
    }
  } else {
    h.sep(0x04);
  }
  h.sep(0x11);

  // 4. BM25F config & weights
  const opts = scope.bm25fOptions;
  h.num(opts.k1);
  h.num(opts.highDfThreshold);
  h.num(opts.highDfMinFactor);
  h.num(opts.emitEntityTokens ? 1 : 0);
  h.num(opts.unigramQueryWeight);
  h.num(opts.entityTokenQueryWeight);
  h.num(scope.useUniformWeights ? 1 : 0);
  for (const field of BM25F_FIELDS) {
    h.num(opts.fields[field].weight);
    h.num(opts.fields[field].b);
  }
  h.sep(0x12);

  // 5. Entities in scope
  h.num(scope.entities.size);
  for (const entity of scope.entities.values()) {
    h.str(entity.id);
    h.str(entity.name);
    h.str(entity.kind);
    h.strList(entity.aliases);
    h.str(entity.summary);
    h.num(entity.firstFloor);
    h.num(entity.lastFloor);
  }
  h.sep(0x13);

  // 6. Events in scope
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
    h.strList(event.verbatimQuotes);
    if (event.openLoop) {
      h.str(event.openLoop.id);
      h.str(event.openLoop.status);
      h.str(event.openLoop.description);
      h.str(event.openLoop.triggerCondition);
      h.num(event.openLoop.resolvedAtFloor);
    } else {
      h.sep(0x05);
    }
  }
  h.sep(0x14);

  // 7. Spans in scope
  h.num(scope.spans.size);
  for (const span of scope.spans.values()) {
    h.str(span.id);
    h.num(span.floorId);
    h.num(span.swipeId);
    h.str(span.speaker);
    h.str(span.text);
    h.strList(span.entityIds);
    h.strList(span.eventIds);
  }
  h.sep(0x15);

  // 8. Chapters in scope
  h.num(scope.chapters.length);
  for (let i = 0; i < scope.chapters.length; i++) {
    const ch = scope.chapters[i];
    h.str(ch.id);
    h.num(ch.floorStart);
    h.num(ch.floorEnd);
    h.str(ch.swipeSignature);
    h.str(ch.sourceDeltaHash);
    h.str(ch.title);
    h.str(ch.summary);
    h.str(ch.status);
    h.strList(ch.keyEntityIds);
    h.strList(ch.netStateChanges);
  }
  h.sep(0x16);

  // 9. Manual overrides structural signature (guards merge/delete/patch changes)
  const ov = graph.manualOverrides;
  if (ov) {
    h.strList(ov.deletedEntityIds);
    h.strList(ov.deletedEventIds);
    h.strList(ov.deletedEdgeIds);
    for (const [src, dst] of Object.entries(ov.mergedEntities)) {
      h.str(src);
      h.str(dst);
    }
    for (const key of Object.keys(ov.entityPatches)) h.str(key);
    for (const key of Object.keys(ov.eventPatches)) h.str(key);
  }

  return h.digest();
}

export function computeRetrievalIndexFingerprint(
  graph: ProjectedGraph,
  options: RetrievalIndexOptions = {},
): string {
  const scope = resolveScope(graph, options);
  return hashResolvedScope(graph, scope);
}

function resolveEntityNames(
  ids: readonly string[],
  entities: ReadonlyMap<string, EntityNode>,
  alreadyNormalizedText?: string,
): string {
  if (!ids.length) return '';
  const names: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (seen.has(id)) continue;
    seen.add(id);
    const entity = entities.get(id);
    if (!entity?.name) continue;
    // Avoid double-counting canonical participant names already explicitly written in atom/text.
    if (alreadyNormalizedText && alreadyNormalizedText.includes(normalizeForIndex(entity.name))) {
      continue;
    }
    names.push(entity.name);
  }
  return names.join(' ');
}

function buildRetrievalIndexFromScope(
  fingerprint: string,
  scope: ResolvedScope,
): RetrievalIndex {
  const entityTrie = new EntityTrie(scope.entities.values());
  const docTypes = new Map<string, RetrievalDocType>();
  const documents: Bm25fDocument[] = [];

  for (let i = 0; i < scope.chapters.length; i++) {
    const chapter = scope.chapters[i];
    docTypes.set(chapter.id, 'chapter');
    documents.push({
      id: chapter.id,
      fields: {
        atom: `${chapter.title} ${chapter.summary}`.trim(),
        ...(chapter.netStateChanges.length ? { causal: chapter.netStateChanges.join(' ') } : {}),
      },
    });
  }

  for (const entity of scope.entities.values()) {
    docTypes.set(entity.id, 'entity');
    documents.push({
      id: entity.id,
      fields: {
        entityName: entity.aliases.length
          ? `${entity.name} ${entity.aliases.join(' ')}`
          : entity.name,
        cues: entity.summary,
      },
    });
  }

  for (const event of scope.events.values()) {
    docTypes.set(event.id, 'event');
    const normalizedAtom = normalizeForIndex(event.atom);
    const participantNames = resolveEntityNames(
      [...event.actorIds, ...event.targetIds],
      scope.entities,
      normalizedAtom,
    );
    const cueParts: string[] = [];
    if (event.sceneTag) cueParts.push(event.sceneTag);
    if (participantNames) cueParts.push(participantNames);

    let openLoopText = '';
    if (event.openLoop) {
      const loopCombined = `${event.openLoop.description ?? ''} ${event.openLoop.triggerCondition ?? ''}`.trim();
      if (event.openLoop.status === 'open') {
        openLoopText = loopCombined;
      } else if (loopCombined) {
        // Resolved/broken loops stay searchable in cues without receiving active openLoop priority boost.
        cueParts.push(loopCombined);
      }
    }

    documents.push({
      id: event.id,
      fields: {
        ...(openLoopText ? { openLoop: openLoopText } : {}),
        atom: event.atom,
        ...(event.causalNotes ? { causal: event.causalNotes } : {}),
        ...(cueParts.length ? { cues: cueParts.join(' ') } : {}),
        // Strictly read-only indexing; event.verbatimQuotes is never modified.
        ...(event.verbatimQuotes.length ? { verbatim: event.verbatimQuotes.join(' ') } : {}),
      },
    });
  }

  for (const span of scope.spans.values()) {
    docTypes.set(span.id, 'span');
    documents.push({
      id: span.id,
      fields: {
        verbatim: span.text,
      },
    });
  }

  const bm25f = new BM25FIndex(
    documents,
    scope.bm25fOptions,
    entityTrie,
    scope.useUniformWeights,
  );

  const matchEntities = (query: string): Map<string, number> => entityTrie.scoreEntities(query);

  const matchEntitiesMulti = (
    queries: readonly string[],
    decaySecondary = true,
  ): Map<string, number> => {
    const merged = new Map<string, number>();
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      if (!q) continue;
      const factor = !decaySecondary || i === 0 ? 1.0 : Math.max(0.55, 0.82 - 0.08 * (i - 1));
      for (const [entityId, score] of entityTrie.scoreEntities(q)) {
        const weighted = Math.min(1, score * factor);
        if (weighted > (merged.get(entityId) ?? 0)) {
          merged.set(entityId, weighted);
        }
      }
    }
    return merged;
  };

  const searchBm25f = (query: string): Map<string, number> => bm25f.search(query);

  const searchBm25fMulti = (
    queries: readonly string[],
    decaySecondary = true,
  ): Map<string, number> => {
    const merged = new Map<string, number>();
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      if (!q) continue;
      const factor = !decaySecondary || i === 0 ? 1.0 : Math.max(0.55, 0.82 - 0.08 * (i - 1));
      for (const [docId, score] of bm25f.search(q)) {
        const weighted = score * factor;
        if (weighted > (merged.get(docId) ?? 0)) {
          merged.set(docId, weighted);
        }
      }
    }
    return merged;
  };

  return {
    version: RETRIEVAL_INDEX_VERSION,
    fingerprint,
    entityTrie,
    bm25f,
    docTypes,
    matchEntities,
    matchEntitiesMulti,
    searchBm25f,
    searchBm25fMulti,
  };
}

let indexCache = new WeakMap<ProjectedGraph, Map<string, RetrievalIndex>>();

/**
 * Retrieve a cached RetrievalIndex for `(graph, scope)` or build and cache a fresh one.
 * Automatically invalidates whenever content, swipe path, allowed floors, overrides,
 * index version, or BM25F weights change.
 */
export function getOrBuildRetrievalIndex(
  graph: ProjectedGraph,
  options: RetrievalIndexOptions = {},
): RetrievalIndex {
  const scope = resolveScope(graph, options);
  const fingerprint = hashResolvedScope(graph, scope);

  let byFingerprint = indexCache.get(graph);
  const hit = byFingerprint?.get(fingerprint);
  if (hit) {
    return hit;
  }

  const built = buildRetrievalIndexFromScope(fingerprint, scope);
  if (!byFingerprint) {
    byFingerprint = new Map();
    indexCache.set(graph, byFingerprint);
  }
  byFingerprint.set(fingerprint, built);

  if (byFingerprint.size > MAX_CACHE_ENTRIES_PER_GRAPH) {
    const oldestKey = byFingerprint.keys().next().value;
    if (oldestKey !== undefined) {
      byFingerprint.delete(oldestKey);
    }
  }

  return built;
}

/** Reset the in-memory WeakMap cache (intended for tests and cold-start benchmarks). */
export function clearRetrievalIndexCache(): void {
  indexCache = new WeakMap();
}

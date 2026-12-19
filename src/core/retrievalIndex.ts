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

import { isPendingLoop } from '../types/graph';
import type {
  ChapterSummaryNode,
  EntityNode,
  EventNode,
  EvidenceSpan,
  ProjectedGraph,
  RetrievalCuesV1,
} from '../types/graph';
import type { RetrievalCueMode } from '../types/recall';
import {
  BM25FIndex,
  BM25F_FIELDS,
  clearBm25fFieldCache,
  resolveBm25fOptions,
  type Bm25fDocument,
  type Bm25fOptions,
  type Bm25fPartialOptions,
} from './bm25f';
import { EntityTrie, normalizeForIndex, tokenizeText } from './tokenizer';

export type { RetrievalCueMode };

export const RETRIEVAL_INDEX_VERSION = 2;

const MAX_CACHE_ENTRIES_PER_GRAPH = 8;

export type RetrievalDocType = 'chapter' | 'entity' | 'event' | 'span';

export const HUB_MIN_FLOORS = 16;

export interface EntityFloorStats {
  floorCount: number;
  coverage: number;
  specificity: number;
  isHub: boolean;
}

/** Each event floor has one vote, regardless of atom count or repeated roles. */
export function measureEntityFloors(events: Iterable<EventNode>, ids: Iterable<string>) {
  const floors = new Set<number>();
  const byEntity = new Map<string, Set<number>>();
  for (const event of events) {
    floors.add(event.floorId);
    for (const id of [...event.actorIds, ...event.targetIds]) {
      let seen = byEntity.get(id);
      if (!seen) byEntity.set(id, seen = new Set());
      seen.add(event.floorId);
    }
  }
  const n = floors.size;
  const rho = Math.min(1, Math.max(0, (n - 8) / 16));
  const maxIdf = Math.log((n + 1) / 1.5);
  const entityStats = new Map<string, EntityFloorStats>();
  for (const id of ids) {
    const floorCount = byEntity.get(id)?.size ?? 0;
    const coverage = n ? floorCount / n : 0;
    const idf = Math.log((n + 1) / (floorCount + 0.5));
    const specificity = floorCount ? 1 - rho + rho * Math.sqrt(idf / maxIdf) : 1;
    entityStats.set(id, { floorCount, coverage, specificity, isHub: n >= HUB_MIN_FLOORS && coverage >= 0.45 });
  }
  return { totalEventFloors: n, entityStats };
}

export function querySourceWeight(index: number, decaySecondary: boolean, text = ''): number {
  if (!decaySecondary || index === 0) return 1;
  // Long narrative tails offer more opportunities for incidental matches than
  // a short preceding question. Apply the same discount to every channel.
  return 0.55 * 0.8 ** (index - 1) / Math.sqrt(Math.max(1, text.length / 64));
}

export function searchQueries(
  queries: readonly string[], decaySecondary: boolean, search: (text: string) => Map<string, number>,
): Map<string, number> {
  const merged = new Map<string, number>();
  for (const [i, query] of queries.entries()) {
    if (!query) continue;
    const weight = querySourceWeight(i, decaySecondary, query);
    for (const [id, score] of search(query)) {
      const weighted = score * weight;
      if (weighted > (merged.get(id) ?? 0)) merged.set(id, weighted);
    }
  }
  return merged;
}

export interface RetrievalIndexOptions {
  cacheKeyGraph?: ProjectedGraph;
  audienceKey?: string;
  policyRevision?: string;
  snapshotRevision?: string | number;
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
  /** Retrieval cue indexing mode: 'all' (default), 'fallback' (deterministic only), or 'none' (A3 control). */
  cueMode?: RetrievalCueMode;
}

export interface RetrievalIndex {
  readonly version: number;
  readonly fingerprint: string;
  readonly cueMode: RetrievalCueMode;
  readonly entityTrie: EntityTrie;
  readonly entityTrieFingerprint: string;
  readonly bm25f: BM25FIndex;
  readonly docTypes: ReadonlyMap<string, RetrievalDocType>;
  readonly totalEventFloors: number;
  readonly entityStats: ReadonlyMap<string, EntityFloorStats>;
  /** Match entities in a single query, returning normalized scores strictly in `[0, 1]`. */
  matchEntities(query: string): Map<string, number>;
  /** Match entities across multiple queries with optional decay on secondary context queries. */
  matchEntitiesMulti(queries: readonly string[], decaySecondary?: boolean): Map<string, number>;
  /** Search BM25F inverted index for a single query. */
  searchBm25f(query: string): Map<string, number>;
  /** Search BM25F inverted index across multiple queries with optional decay on secondary queries. */
  searchBm25fMulti(queries: readonly string[], decaySecondary?: boolean): Map<string, number>;
  /** Dedicated inverted search over event retrieval cues, concepts, and scene tags. */
  searchConcepts(query: string): Map<string, number>;
  /** Dedicated search over open loops (`status === 'open'`) by description, triggerCondition, implicitCues, and participants. */
  searchOpenLoops(query: string, activeEntityIds?: ReadonlySet<string>): Map<string, number>;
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
  cueMode: RetrievalCueMode;
}

function resolveScope(graph: ProjectedGraph, options: RetrievalIndexOptions = {}): ResolvedScope {
  const includeSpans = options.includeSpans ?? true;
  const maxFloorExclusive = options.maxFloorExclusive;
  const useUniformWeights = options.useUniformWeights ?? false;
  const cueMode: RetrievalCueMode = options.cueMode ?? 'all';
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
    if (allowedSet !== undefined && sortedAllowedFloors!.length === 0) {
      entities = filtered;
    } else {
      const maxAllowed = sortedAllowedFloors && sortedAllowedFloors.length > 0
        ? sortedAllowedFloors[sortedAllowedFloors.length - 1]
        : undefined;
      for (const [id, entity] of graph.entities) {
        if (maxFloorExclusive !== undefined && entity.firstFloor >= maxFloorExclusive) continue;
        if (maxAllowed !== undefined && entity.firstFloor > maxAllowed) continue;
        filtered.set(id, entity);
      }
      entities = filtered;
    }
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
    cueMode,
  };
}

function hashResolvedScope(graph: ProjectedGraph, scope: ResolvedScope, options: RetrievalIndexOptions): string {
  const h = new StreamHasher();

  // 1. Version & chat identity
  h.num(RETRIEVAL_INDEX_VERSION);
  h.str(graph.chatId);
  const root = options.cacheKeyGraph ?? graph;
  h.str(JSON.stringify([options.snapshotRevision, root.snapshotRevision, graph.snapshotRevision, options.audienceKey, options.policyRevision]));
  for (const revisionId of root.world?.revisionOrigins.keys() ?? []) h.str(revisionId);
  h.sep(0x17);

  // 2. Active floor swipe path
  h.num(graph.activeFloorSwipes.length);
  for (let i = 0; i < graph.activeFloorSwipes.length; i++) {
    const step = graph.activeFloorSwipes[i];
    h.num(step.floorId);
    h.num(step.swipeId);
  }
  h.sep(0x10);

  // 3. Scope boundaries & cue mode
  h.num(scope.maxFloorExclusive);
  h.num(scope.includeSpans ? 1 : 0);
  h.str(scope.cueMode);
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
    h.num(event.salience >= 0.4 ? 1 : 0);
    if (event.openLoop) {
      h.str(event.openLoop.id);
      h.str(event.openLoop.status);
      h.str(event.openLoop.commitmentStatus);
      h.str(event.openLoop.description);
      h.str(event.openLoop.triggerCondition);
      h.num(event.openLoop.resolvedAtFloor);
    } else {
      h.sep(0x05);
    }
    if (event.retrievalCues) {
      h.num(event.retrievalCues.version);
      h.strList(event.retrievalCues.concepts);
      h.strList(event.retrievalCues.searchAliases);
      h.strList(event.retrievalCues.implicitCues);
      h.str(event.retrievalCues.contextHint);
    } else {
      h.sep(0x06);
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

  for (const row of graph.manualOverrides.revisions) h.str(row.id);
  for (const [id, target] of graph.world?.mergedEntities ?? []) { h.str(id); h.str(target); }
  for (const id of graph.world?.retractions.keys() ?? []) h.str(id);

  return h.digest();
}

export function computeRetrievalIndexFingerprint(
  graph: ProjectedGraph,
  options: RetrievalIndexOptions = {},
): string {
  const scope = resolveScope(graph, options);
  return hashResolvedScope(graph, scope, options);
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

interface NarrativeSemanticFamily {
  concept: string;
  triggers: readonly string[];
  aliases: readonly string[];
}

/**
 * Generic, domain-agnostic Chinese narrative action/theme synonym families for
 * zero-LLM deterministic fallback cues on legacy archives without `retrievalCues`.
 */
const NARRATIVE_SEMANTIC_FAMILIES: readonly NarrativeSemanticFamily[] = [
  {
    concept: '会面约定',
    triggers: ['赴约', '会面', '碰头', '约定', '相见', '守约', '失约', '密会', '约好'],
    aliases: ['赴约', '会面', '约定', '碰头', '相见'],
  },
  {
    concept: '书信往来',
    triggers: ['密信', '书信', '信件', '密函', '字条', '信笺', '传书', '手谕', '密报', '遗书'],
    aliases: ['密信', '书信', '信件', '密函', '字条'],
  },
  {
    concept: '隐瞒秘密',
    triggers: ['隐瞒', '秘密', '真相', '瞒着', '暗中', '藏匿', '暗格', '保密', '揭露', '败露', '蒙在鼓里'],
    aliases: ['隐瞒', '秘密', '真相', '藏匿', '揭露'],
  },
  {
    concept: '物品交接',
    triggers: ['转交', '拿走', '保管', '持有', '托付', '寄存', '抵押', '典当', '夺走', '归还', '藏起', '失窃'],
    aliases: ['转交', '拿走', '保管', '持有', '交付'],
  },
  {
    concept: '背叛冲突',
    triggers: ['背叛', '反目', '刺杀', '伏击', '追杀', '暗算', '刺客', '截杀', '谋害', '投敌', '出卖'],
    aliases: ['背叛', '反目', '刺杀', '伏击', '暗算'],
  },
  {
    concept: '潜行追踪',
    triggers: ['逃离', '潜入', '追踪', '撤离', '跟踪', '潜伏', '脱身', '追查', '搜捕', '越狱'],
    aliases: ['逃离', '潜入', '追踪', '脱身', '跟踪'],
  },
  {
    concept: '承诺誓约',
    triggers: ['誓言', '立誓', '承诺', '发誓', '契约', '盟约', '许诺', '兑现', '违约', '托孤'],
    aliases: ['誓言', '承诺', '契约', '兑现', '约定'],
  },
  {
    concept: '中毒伤病',
    triggers: ['下毒', '中毒', '毒药', '药粉', '解药', '发苦', '晕倒', '昏迷', '剧痛', '迷魂', '安眠', '下药'],
    aliases: ['下毒', '中毒', '毒药', '下药', '解药'],
  },
  {
    concept: '火灾毁损',
    triggers: ['纵火', '烧毁', '失火', '火油', '焚毁', '火攻', '焚烧', '爆炸'],
    aliases: ['纵火', '烧毁', '火攻', '焚毁', '失火'],
  },
  {
    concept: '证词对质',
    triggers: ['作证', '不在场', '供词', '撒谎', '推翻', '伪证', '诬陷', '对质'],
    aliases: ['作证', '不在场', '供词', '撒谎', '证据'],
  },
  {
    concept: '信物暗号',
    triggers: ['暗号', '口令', '信物', '凭证', '令牌', '印信', '暗器'],
    aliases: ['信号', '暗号', '信物', '凭证', '口令'],
  },
  {
    concept: '军情战事',
    triggers: ['军情', '粮草', '粮道', '粮船', '调兵', '兵力', '关隘', '烽火', '战报', '断炊'],
    aliases: ['军情', '粮草', '补给', '调兵', '烽火'],
  },
  {
    concept: '雨夜赠物',
    triggers: ['雨夜', '暴雨', '油纸伞', '遮雨', '挡雨', '风雪'],
    aliases: ['暴雨', '雨夜', '雨伞', '遮雨'],
  },
];

const CUE_SPLIT_RE = /[，。、；：！？,.;:!?\s/()（）【】[\]「」『』“”"']+/;

function pushUniqueBounded(target: string[], seen: Set<string>, raw: string, maxItems: number, maxChars = 32): void {
  if (target.length >= maxItems) return;
  const compact = raw.trim().replace(/\s+/g, ' ');
  if (!compact) return;
  const clipped = Array.from(compact).slice(0, maxChars).join('').trim();
  if (!clipped) return;
  const key = normalizeForIndex(clipped);
  if (seen.has(key)) return;
  seen.add(key);
  target.push(clipped);
}

/**
 * Deterministic, zero-LLM fallback cue builder for legacy events missing `retrievalCues`.
 * Strictly uses generic Chinese narrative semantic families plus the event's own fields
 * (`atom`, `causalNotes`, `sceneTag`, `openLoop`, participating entities).
 */
export function buildFallbackRetrievalCues(
  event: EventNode,
  entities: ReadonlyMap<string, EntityNode>,
): RetrievalCuesV1 | undefined {
  // Skip low-salience routine background events without causal/scene/openLoop structure
  // so generic fallback synonyms do not dilute BM25F IDF or cause tag noise.
  if (event.salience < 0.4 && !event.openLoop && !event.causalNotes && !event.sceneTag) {
    return undefined;
  }

  const sourceParts = [
    event.atom,
    event.causalNotes ?? '',
    event.sceneTag ?? '',
    event.openLoop?.description ?? '',
    event.openLoop?.triggerCondition ?? '',
  ];
  const normSource = normalizeForIndex(sourceParts.join(' '));

  const concepts: string[] = [];
  const seenConcepts = new Set<string>();
  const searchAliases: string[] = [];
  const seenAliases = new Set<string>();
  const implicitCues: string[] = [];
  const seenImplicit = new Set<string>();

  if (event.sceneTag) {
    pushUniqueBounded(concepts, seenConcepts, event.sceneTag, 5);
  }

  for (let i = 0; i < NARRATIVE_SEMANTIC_FAMILIES.length; i++) {
    const family = NARRATIVE_SEMANTIC_FAMILIES[i];
    if (!family.triggers.some(trigger => normSource.includes(trigger))) continue;
    pushUniqueBounded(concepts, seenConcepts, family.concept, 5);
    let addedFromFamily = 0;
    for (let j = 0; j < family.aliases.length && addedFromFamily < 2 && searchAliases.length < 5; j++) {
      const alias = family.aliases[j];
      if (normSource.includes(alias)) continue;
      const before = searchAliases.length;
      pushUniqueBounded(searchAliases, seenAliases, alias, 5);
      if (searchAliases.length > before) addedFromFamily++;
    }
  }

  if (isPendingLoop(event.openLoop)) {
    const loopParts = [event.openLoop.triggerCondition, event.openLoop.description];
    for (const part of loopParts) {
      if (!part) continue;
      const segments = part.split(CUE_SPLIT_RE);
      for (const seg of segments) {
        const len = Array.from(seg).length;
        if (len >= 2 && len <= 24) {
          pushUniqueBounded(implicitCues, seenImplicit, seg, 5);
        }
      }
    }
  }

  const participantHintNames: string[] = [];
  const seenParticipant = new Set<string>();
  for (const id of [...event.actorIds, ...event.targetIds]) {
    if (seenParticipant.has(id)) continue;
    seenParticipant.add(id);
    const entity = entities.get(id);
    if (!entity?.name) continue;
    if (!normSource.includes(normalizeForIndex(entity.name))) {
      participantHintNames.push(entity.name);
    }
  }
  const contextHint = participantHintNames.length > 0
    ? Array.from(participantHintNames.join(' ')).slice(0, 80).join('').trim()
    : undefined;

  if (!concepts.length && !searchAliases.length && !implicitCues.length && !contextHint) {
    return undefined;
  }

  return {
    version: 1,
    ...(concepts.length ? { concepts } : {}),
    ...(searchAliases.length ? { searchAliases } : {}),
    ...(implicitCues.length ? { implicitCues } : {}),
    ...(contextHint ? { contextHint } : {}),
  };
}

function resolveEventCues(
  event: EventNode,
  entities: ReadonlyMap<string, EntityNode>,
  cueMode: RetrievalCueMode,
): RetrievalCuesV1 | undefined {
  if (cueMode === 'none') return undefined;
  if (cueMode === 'fallback') return buildFallbackRetrievalCues(event, entities);
  return event.retrievalCues ?? buildFallbackRetrievalCues(event, entities);
}

function buildRetrievalIndexFromScope(
  fingerprint: string,
  scope: ResolvedScope,
): RetrievalIndex {
  const entityTrie = new EntityTrie(scope.entities.values());
  // Match the exact authorized trie inputs, including insertion order for ambiguous aliases.
  const trieHash = new StreamHasher();
  for (const entity of scope.entities.values()) {
    trieHash.str(entity.id);
    trieHash.str(entity.name);
    trieHash.strList(entity.aliases);
  }
  const entityTrieFingerprint = trieHash.digest();
  const floorStats = measureEntityFloors(scope.events.values(), scope.entities.keys());
  const docTypes = new Map<string, RetrievalDocType>();
  const documents: Bm25fDocument[] = [];
  const conceptDocs: Bm25fDocument[] = [];
  const openLoopDocs: Bm25fDocument[] = [];
  const openLoopParticipants = new Map<string, string[]>();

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
    const participantIds = [...new Set([...event.actorIds, ...event.targetIds])];
    const participantNames = resolveEntityNames(
      participantIds,
      scope.entities,
      normalizedAtom,
    );
    const activeCues = resolveEventCues(event, scope.entities, scope.cueMode);

    const cueParts: string[] = [];
    if (event.sceneTag) cueParts.push(event.sceneTag);
    if (participantNames) cueParts.push(participantNames);
    const baseTextNorm = normalizeForIndex(
      `${event.atom} ${event.sceneTag ?? ''} ${event.openLoop?.description ?? ''} ${event.openLoop?.triggerCondition ?? ''}`,
    );
    const appendNovelCue = (raw: string | undefined) => {
      if (!raw) return;
      const norm = normalizeForIndex(raw);
      if (!norm || baseTextNorm.includes(norm)) return;
      cueParts.push(raw);
    };
    const hasExplicitCues = scope.cueMode === 'all' && event.retrievalCues !== undefined;
    if (activeCues) {
      if (hasExplicitCues) {
        for (const c of activeCues.concepts ?? []) appendNovelCue(c);
        appendNovelCue(activeCues.contextHint);
      }
      for (const a of activeCues.searchAliases ?? []) appendNovelCue(a);
      for (const imp of activeCues.implicitCues ?? []) appendNovelCue(imp);
    }

    let openLoopText = '';
    if (event.openLoop) {
      const loopCombined = `${event.openLoop.description ?? ''} ${event.openLoop.triggerCondition ?? ''}`.trim();
      if (isPendingLoop(event.openLoop)) {
        const novelImplicit = (activeCues?.implicitCues ?? []).filter(
          imp => !normalizeForIndex(loopCombined).includes(normalizeForIndex(imp)),
        );
        openLoopText = novelImplicit.length
          ? `${loopCombined} ${novelImplicit.join(' ')}`.trim()
          : loopCombined;
        openLoopParticipants.set(event.id, participantIds);
        const loopCueText = [
          ...(activeCues?.implicitCues ?? []),
          ...(activeCues?.concepts ?? []),
          ...(activeCues?.searchAliases ?? []),
        ].join(' ').trim();
        openLoopDocs.push({
          id: event.id,
          fields: {
            ...(event.openLoop.triggerCondition ? { openLoop: event.openLoop.triggerCondition } : {}),
            ...(event.openLoop.description ? { atom: event.openLoop.description } : {}),
            ...(loopCueText ? { cues: loopCueText } : {}),
          },
        });
      } else if (loopCombined) {
        // Resolved/broken loops stay searchable in cues without receiving active openLoop priority boost.
        cueParts.push(loopCombined);
      }
    }

    const conceptHead = [
      ...(activeCues?.concepts ?? []),
      ...(event.sceneTag ? [event.sceneTag] : []),
    ].join(' ').trim();
    const conceptBody = [
      ...(activeCues?.searchAliases ?? []),
      ...(activeCues?.implicitCues ?? []),
    ].join(' ').trim();
    const conceptHint = activeCues?.contextHint?.trim() ?? '';
    if (conceptHead || conceptBody || conceptHint) {
      conceptDocs.push({
        id: event.id,
        fields: {
          ...(conceptHead ? { entityName: conceptHead } : {}),
          ...(conceptBody ? { cues: conceptBody } : {}),
          ...(conceptHint ? { atom: conceptHint } : {}),
        },
      });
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
    entityTrieFingerprint,
  );

  const conceptIndex = new BM25FIndex(
    conceptDocs,
    {
      k1: 1.2,
      fields: {
        entityName: { weight: 2.5, b: 0.4 },
        cues: { weight: 2.0, b: 0.5 },
        atom: { weight: 1.2, b: 0.5 },
      },
      highDfThreshold: 0.4,
      emitEntityTokens: false,
    },
    entityTrie,
    false,
    entityTrieFingerprint,
  );

  const openLoopIndex = new BM25FIndex(
    openLoopDocs,
    {
      k1: 1.2,
      fields: {
        openLoop: { weight: 3.0, b: 0.45 },
        atom: { weight: 2.2, b: 0.5 },
        cues: { weight: 1.8, b: 0.5 },
      },
      highDfThreshold: 0.5,
      emitEntityTokens: true,
    },
    entityTrie,
    false,
    entityTrieFingerprint,
  );

  const matchEntities = (query: string): Map<string, number> => entityTrie.scoreEntities(query);

  const matchEntitiesMulti = (queries: readonly string[], decaySecondary = true) =>
    searchQueries(queries, decaySecondary, matchEntities);

  const searchBm25f = (query: string): Map<string, number> => bm25f.search(query);

  const searchBm25fMulti = (queries: readonly string[], decaySecondary = true) =>
    searchQueries(queries, decaySecondary, searchBm25f);

  const searchConcepts = (query: string): Map<string, number> => {
    if (!query || conceptDocs.length === 0) return new Map();
    return conceptIndex.search(query);
  };

  const searchOpenLoops = (
    query: string,
    activeEntityIds?: ReadonlySet<string>,
  ): Map<string, number> => {
    const result = new Map<string, number>();
    if (openLoopParticipants.size === 0) return result;
    const trimmed = query.trim();
    const terms = tokenizeText(entityTrie.withoutMentions(trimmed), undefined, { emitIdentifierParts: false }).tokens;
    // A rare single character in a short loop description can otherwise dominate
    // the entire channel, even when no part of the trigger is actually present.
    const lexScores = openLoopIndex.searchWeightedTokens(new Map(
      terms.filter(term => term.length > 1 || trimmed.length === 1).map(term => [term, 1]),
    ));
    const queryEntities = trimmed ? entityTrie.scoreEntities(trimmed) : new Map<string, number>();

    for (const [eventId, participants] of openLoopParticipants) {
      const lex = lexScores.get(eventId) ?? 0;
      let entityBonus = 0;
      for (let i = 0; i < participants.length; i++) {
        const pid = participants[i];
        const qConf = queryEntities.get(pid) ?? 0;
        const stats = floorStats.entityStats.get(pid);
        const strength = stats?.isHub ? 0 : stats?.specificity ?? 1;
        // Participants are a prior, not proof that a promise has come due.
        const confidence = qConf || (activeEntityIds?.has(pid) ? 0.6 : 0);
        entityBonus = Math.max(entityBonus, strength * confidence);
      }
      if (lex > 0 || entityBonus > 0) {
        const combined = lex > 0 && entityBonus > 0 ? (lex + entityBonus) * 1.15 : lex + entityBonus;
        result.set(eventId, combined);
      }
    }
    return result;
  };

  return {
    version: RETRIEVAL_INDEX_VERSION,
    fingerprint,
    cueMode: scope.cueMode,
    entityTrie,
    entityTrieFingerprint,
    ...floorStats,
    bm25f,
    docTypes,
    matchEntities,
    matchEntitiesMulti,
    searchBm25f,
    searchBm25fMulti,
    searchConcepts,
    searchOpenLoops,
  };
}

let indexCache = new WeakMap<ProjectedGraph, {
  world: ProjectedGraph['world'];
  entries: Map<string, RetrievalIndex>;
}>();

/**
 * Retrieve a cached RetrievalIndex for `(graph, scope)` or build and cache a fresh one,
 * along with whether the entry was served from the in-memory cache.
 */
export function getOrBuildRetrievalIndexWithStatus(
  graph: ProjectedGraph,
  options: RetrievalIndexOptions = {},
): { index: RetrievalIndex; cacheHit: boolean } {
  const scope = resolveScope(graph, options);
  const fingerprint = hashResolvedScope(graph, scope, options);

  const root = options.cacheKeyGraph ?? graph;
  const cached = indexCache.get(root);
  let byFingerprint = cached?.world === root.world ? cached?.entries : undefined;
  const hit = byFingerprint?.get(fingerprint);
  if (hit) {
    return { index: hit, cacheHit: true };
  }

  const built = buildRetrievalIndexFromScope(fingerprint, scope);
  if (!byFingerprint) {
    byFingerprint = new Map();
    indexCache.set(root, { world: root.world, entries: byFingerprint });
  }
  byFingerprint.set(fingerprint, built);

  if (byFingerprint.size > MAX_CACHE_ENTRIES_PER_GRAPH) {
    const oldestKey = byFingerprint.keys().next().value;
    if (oldestKey !== undefined) {
      byFingerprint.delete(oldestKey);
    }
  }

  return { index: built, cacheHit: false };
}

/**
 * Retrieve a cached RetrievalIndex for `(graph, scope)` or build and cache a fresh one.
 * Automatically invalidates whenever content, swipe path, allowed floors, overrides,
 * index version, or BM25F weights change.
 */
export function getOrBuildRetrievalIndex(
  graph: ProjectedGraph,
  options: RetrievalIndexOptions = {},
): RetrievalIndex {
  return getOrBuildRetrievalIndexWithStatus(graph, options).index;
}

/** Reset the in-memory WeakMap cache (intended for tests and cold-start benchmarks). */
export function clearRetrievalIndexCache(): void {
  indexCache = new WeakMap();
  clearBm25fFieldCache();
}

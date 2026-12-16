/**
 * Entity-aware Chinese & Chinese-English mixed tokenizer for ChronoWeave Next (WP1).
 *
 * Strictly produces derived index tokens from NFKC-normalized lowercased copies;
 * never mutates source prose or verbatimQuotes.
 */

export const NEGATION_CHARS: ReadonlySet<string> = new Set(['不', '没', '无', '未', '非']);
export const EXISTENCE_CHAR = '有';

/**
 * Pure function/filler Han stop words excluded as unigrams.
 * Intentionally excludes negation chars (不/没/无/未/非) and key existence char (有).
 */
export const HAN_STOP_WORDS_NEXT: ReadonlySet<string> = new Set(
  Array.from('的了是在我你他她它们这那和与也就都而及着把被让给从向到一个之其只很更最又再还要会能可吗呢吧啊呀哦'),
);

export const ENTITY_TOKEN_PREFIX = 'ent::';

const HAN_CHAR_RE = /\p{Script=Han}/u;
const ASCII_WORD_CHAR_RE = /^[a-z0-9_]$/;
const TOKEN_RUN_RE = /[\p{Script=Han}]+|[a-z0-9_]+(?:-[a-z0-9_]+)*/gu;
export const IDENTIFIER_RE = /^(?=[a-z0-9_-]*\d)(?=[a-z0-9_-]*[a-z])[a-z0-9_]+(?:-[a-z0-9_]+)+$/;
export const SERIAL_TOKEN_RE = /^([a-z]+)-\d+$/;

export function isHanChar(char: string): boolean {
  return char.length > 0 && HAN_CHAR_RE.test(char);
}

export function isAsciiWordChar(char: string): boolean {
  return char.length === 1 && ASCII_WORD_CHAR_RE.test(char);
}

/** NFKC-normalize and lowercase a string strictly for derived indexing/matching. */
export function normalizeForIndex(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

/** Keep lexical tokens, trie surfaces and offsets aligned. A space alone is
 * ambiguous in prose, so only join short labels followed by multiple digits. */
export function normalizeForMatching(text: string): string {
  const normalized = normalizeForIndex(text);
  if (!/\d/.test(normalized)) return normalized;
  return normalized
    .replace(/(?<![\w-])([a-z]+)(?:[ \t]*[_-][ \t]*)?(\d+)(?![\w-])/g, '$1-$2')
    .replace(/(?<![\w-])([a-z]{1,4})[ \t]+(\d{2,})(?![\w-])/g, '$1-$2');
}

export interface EntityLexiconItem {
  id: string;
  name: string;
  aliases?: readonly string[];
}

interface TrieEntry {
  entityId: string;
  canonicalName: string;
  isCanonical: boolean;
}

interface TrieNode {
  children: Map<string, TrieNode>;
  entries?: TrieEntry[];
}

export interface EntityMatch {
  entityId: string;
  surface: string;
  canonicalName: string;
  isCanonical: boolean;
  isSingleChar: boolean;
  start: number;
  end: number;
  confidence: number;
}

export interface TokenizeOptions {
  /** Keep parts in the index, but search a complete identifier as one term. */
  emitIdentifierParts?: boolean;
  /** Emit canonical entity tokens (`ent::<entityId>`) alongside lexical tokens (default true). */
  emitEntityTokens?: boolean;
  /** Minimum match confidence required to emit canonical entity tokens (default 0.5). */
  minEntityTokenConfidence?: number;
}

export interface TokenizedText {
  tokens: string[];
  matchedEntityIds: string[];
  entityMatches: EntityMatch[];
}

function createTrieNode(): TrieNode {
  return { children: new Map() };
}

function containsAsciiWordChar(chars: readonly string[], start: number, end: number): boolean {
  for (let i = start; i <= end; i++) {
    if (isAsciiWordChar(chars[i])) return true;
  }
  return false;
}

/**
 * Longest-match Trie over canonical entity names and trusted aliases.
 *
 * Multi-char proper names receive high confidence (subject to ASCII word-boundary checks
 * when containing Latin/digit characters). Single-char names/aliases require contextual
 * boundaries and are downweighted so short aliases do not falsely trigger inside ordinary
 * compound words (e.g., alias "黑" inside "黑夜", or "林" inside "森林").
 */
export class EntityTrie {
  private readonly root: TrieNode = createTrieNode();
  private _size = 0;

  constructor(entities: Iterable<EntityLexiconItem> = []) {
    for (const entity of entities) {
      this.addSurface(entity.name, entity.id, entity.name, true);
      if (entity.aliases) {
        for (const alias of entity.aliases) {
          if (!alias || alias === entity.name) continue;
          this.addSurface(alias, entity.id, entity.name, false);
        }
      }
    }
  }

  get size(): number {
    return this._size;
  }

  private addSurface(raw: string, entityId: string, canonicalName: string, isCanonical: boolean): void {
    const normalized = normalizeForMatching(raw).trim();
    if (!normalized) return;
    const chars = Array.from(normalized);
    if (chars.length === 0) return;

    // Never register single-char stop words, negation chars, or existence char as entity surfaces.
    if (chars.length === 1) {
      const ch = chars[0];
      if (HAN_STOP_WORDS_NEXT.has(ch) || NEGATION_CHARS.has(ch) || ch === EXISTENCE_CHAR) return;
    }

    let node = this.root;
    for (const ch of chars) {
      let next = node.children.get(ch);
      if (!next) {
        next = createTrieNode();
        node.children.set(ch, next);
      }
      node = next;
    }

    if (!node.entries) node.entries = [];
    const existing = node.entries.find(entry => entry.entityId === entityId);
    if (existing) {
      if (isCanonical) existing.isCanonical = true;
      return;
    }
    node.entries.push({ entityId, canonicalName, isCanonical });
    this._size++;
  }

  /**
   * Find longest valid entity matches in `text` (non-overlapping left-to-right).
   */
  match(text: string): EntityMatch[] {
    if (!text || this._size === 0) return [];
    const normalized = normalizeForMatching(text);
    const chars = Array.from(normalized);
    const total = chars.length;
    const matches: EntityMatch[] = [];

    let i = 0;
    while (i < total) {
      let node: TrieNode | undefined = this.root;
      let bestEnd = -1;
      let bestResolved: Array<{ entry: TrieEntry; confidence: number }> | null = null;

      for (let j = i; j < total; j++) {
        node = node.children.get(chars[j]);
        if (!node) break;
        if (node.entries && node.entries.length > 0) {
          const resolved = this.evaluateCandidate(chars, i, j, node.entries);
          if (resolved.length > 0) {
            bestEnd = j;
            bestResolved = resolved;
          }
        }
      }

      if (bestEnd >= i && bestResolved) {
        const surface = chars.slice(i, bestEnd + 1).join('');
        const isSingleChar = bestEnd === i;
        const ambiguityScale = bestResolved.length > 1 ? 1 / Math.sqrt(bestResolved.length) : 1;
        for (const { entry, confidence } of bestResolved) {
          matches.push({
            entityId: entry.entityId,
            surface,
            canonicalName: entry.canonicalName,
            isCanonical: entry.isCanonical,
            isSingleChar,
            start: i,
            end: bestEnd + 1,
            confidence: Math.min(1, Math.max(0, confidence * ambiguityScale)),
          });
        }
        i = bestEnd + 1;
      } else {
        i++;
      }
    }

    return matches;
  }

  /**
   * Compute per-entity normalized match scores strictly in `[0, 1]`.
   */
  scoreEntities(input: string | readonly EntityMatch[]): Map<string, number> {
    const matches = typeof input === 'string' ? this.match(input) : input;
    const scores = new Map<string, number>();
    const counts = new Map<string, number>();
    for (const m of matches) {
      const prevCount = counts.get(m.entityId) ?? 0;
      counts.set(m.entityId, prevCount + 1);
      const prevScore = scores.get(m.entityId) ?? 0;
      const boosted = Math.min(1, Math.max(prevScore, m.confidence) + (prevCount > 0 ? 0.04 : 0));
      scores.set(m.entityId, boosted);
    }
    return scores;
  }

  /** Mask complete mentions before measuring content independent of participants. */
  withoutMentions(text: string): string {
    const normalized = normalizeForMatching(text);
    const matches = this.match(normalized);
    if (!matches.length) return normalized;
    const chars = Array.from(normalized);
    for (const { start, end } of matches) chars.fill(' ', start, end);
    return chars.join('');
  }

  private evaluateCandidate(
    chars: readonly string[],
    start: number,
    end: number,
    entries: readonly TrieEntry[],
  ): Array<{ entry: TrieEntry; confidence: number }> {
    const len = end - start + 1;

    // If the surface contains any ASCII word character, enforce ASCII word boundaries
    // so e.g. "alias1" matches "alias1带回..." and "alias1 meteor", but NOT "alias10".
    if (containsAsciiWordChar(chars, start, end)) {
      if (start > 0 && isAsciiWordChar(chars[start - 1])) return [];
      if (end + 1 < chars.length && isAsciiWordChar(chars[end + 1])) return [];
      // A registered prefix must not turn every serial number into that entity.
      if (chars[end + 1] === '-' && /\d/.test(chars[end + 2] ?? '')) return [];
      if (chars[start - 1] === '-' && /\d/.test(chars[start]) && isAsciiWordChar(chars[start - 2] ?? '')) return [];
    }

    if (len >= 2) {
      const aliasConf = len >= 3 ? 0.9 : 0.82;
      return entries.map(entry => ({
        entry,
        confidence: entry.isCanonical ? 1.0 : aliasConf,
      }));
    }

    // Single-char candidate: strict context check to avoid substring false collisions.
    const ch = chars[start];
    const resolved: Array<{ entry: TrieEntry; confidence: number }> = [];

    if (isHanChar(ch)) {
      const leftChar = start > 0 ? chars[start - 1] : '';
      const rightChar = end + 1 < chars.length ? chars[end + 1] : '';
      const leftHard = start === 0 || !isHanChar(leftChar);
      const rightHard = end + 1 === chars.length || !isHanChar(rightChar);
      const leftSoft =
        leftHard || HAN_STOP_WORDS_NEXT.has(leftChar) || NEGATION_CHARS.has(leftChar) || leftChar === EXISTENCE_CHAR;
      const rightSoft =
        rightHard || HAN_STOP_WORDS_NEXT.has(rightChar) || NEGATION_CHARS.has(rightChar) || rightChar === EXISTENCE_CHAR;

      for (const entry of entries) {
        if (entry.isCanonical) {
          if (leftHard && rightHard) {
            resolved.push({ entry, confidence: 0.85 });
          } else if ((leftHard && rightSoft) || (leftSoft && rightHard)) {
            resolved.push({ entry, confidence: 0.55 });
          } else if (leftSoft && rightSoft) {
            resolved.push({ entry, confidence: 0.4 });
          }
        } else {
          // Single-char non-canonical alias: only allow when strictly isolated by non-Han boundaries.
          if (leftHard && rightHard) {
            resolved.push({ entry, confidence: 0.45 });
          }
        }
      }
      return resolved;
    }

    // Single-char ASCII/digit: only canonical names with strict ASCII boundaries.
    for (const entry of entries) {
      if (entry.isCanonical) {
        resolved.push({ entry, confidence: 0.5 });
      }
    }
    return resolved;
  }
}

export type EntityMatcher = EntityTrie;

/**
 * Tokenize Chinese / Chinese-English mixed text into lexical tokens plus optional
 * entity-aware tokens and matched entity metadata.
 */
export function tokenizeText(
  text: string,
  entityTrie?: EntityTrie,
  options: TokenizeOptions = {},
): TokenizedText {
  if (!text) {
    return { tokens: [], matchedEntityIds: [], entityMatches: [] };
  }

  const normalized = normalizeForMatching(text);
  const tokens: string[] = [];

  for (const match of normalized.matchAll(TOKEN_RUN_RE)) {
    const run = match[0];
    if (HAN_CHAR_RE.test(run)) {
      const chars = Array.from(run);
      const len = chars.length;

      // 1. Valid Han unigrams (preserving negation chars 不/没/无/未/非 and 有)
      for (let i = 0; i < len; i++) {
        const ch = chars[i];
        if (!HAN_STOP_WORDS_NEXT.has(ch)) {
          tokens.push(ch);
        }
      }

      // 2. Han bigrams (skip pure stop-word pairs; preserve negation prefixes)
      for (let i = 0; i < len - 1; i++) {
        const a = chars[i];
        const b = chars[i + 1];
        if (HAN_STOP_WORDS_NEXT.has(a) && HAN_STOP_WORDS_NEXT.has(b)) continue;
        tokens.push(a + b);

        // Negation skip-1 bigram: e.g. "没有拿" -> "没拿", "不再去" -> "不去"
        if (
          NEGATION_CHARS.has(a) &&
          i + 2 < len &&
          (b === EXISTENCE_CHAR || HAN_STOP_WORDS_NEXT.has(b))
        ) {
          const c = chars[i + 2];
          if (!HAN_STOP_WORDS_NEXT.has(c) && !NEGATION_CHARS.has(c)) {
            tokens.push(a + c);
          }
        }
      }
    } else if (run.includes('-')) {
      const identifier = IDENTIFIER_RE.test(run);
      if (identifier) tokens.push(run);
      if (!identifier || options.emitIdentifierParts !== false) tokens.push(...run.split('-'));
    } else {
      tokens.push(run);
    }
  }

  const entityMatches = entityTrie ? entityTrie.match(normalized) : [];
  const matchedIdSet = new Set<string>();
  const emitEntityTokens = options.emitEntityTokens ?? true;
  const minConfidence = options.minEntityTokenConfidence ?? 0.5;

  for (const em of entityMatches) {
    matchedIdSet.add(em.entityId);
    if (emitEntityTokens && em.confidence >= minConfidence) {
      // Emit full multi-char entity surface when >= 3 chars (2-char Han surfaces are already bigrams)
      if (!em.isSingleChar && Array.from(em.surface).length >= 3) {
        tokens.push(em.surface);
      }
      tokens.push(`${ENTITY_TOKEN_PREFIX}${em.entityId}`);
    }
  }

  return {
    tokens,
    matchedEntityIds: [...matchedIdSet],
    entityMatches,
  };
}

/**
 * Check whether a token is a single Han character (non-negation), used by BM25F query weighting.
 */
export function isSingleContentHanToken(token: string): boolean {
  if (token.length === 0 || token.startsWith(ENTITY_TOKEN_PREFIX)) return false;
  const chars = Array.from(token);
  return chars.length === 1 && isHanChar(chars[0]) && !NEGATION_CHARS.has(chars[0]);
}

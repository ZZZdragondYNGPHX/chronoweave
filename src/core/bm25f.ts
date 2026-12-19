/**
 * Multi-field inverted BM25F index for ChronoWeave Next (WP1).
 *
 * Implements Robertson et al. (CIKM 2004) BM25F over inverted postings:
 *   TF*(t,d) = Σ_f w_f · tf(t,d,f) / (1 - b_f + b_f · len(d,f) / avgLen(f))
 *   BM25F(q,d) = Σ_{t∈q} IDF(t) · (k1 + 1) · TF*(t,d) / (k1 + TF*(t,d)) · queryWeight(t)
 */

import {
  ENTITY_TOKEN_PREFIX,
  EntityTrie,
  IDENTIFIER_RE,
  SERIAL_TOKEN_RE,
  isSingleContentHanToken,
  tokenizeText,
} from './tokenizer';

export const BM25F_FIELDS = [
  'entityName',
  'openLoop',
  'atom',
  'causal',
  'cues',
  'verbatim',
] as const;

export type Bm25fField = (typeof BM25F_FIELDS)[number];

export interface Bm25fFieldConfig {
  weight: number;
  b: number;
}

export interface Bm25fOptions {
  k1: number;
  fields: Record<Bm25fField, Bm25fFieldConfig>;
  /** Optional multiplier applied to every field's `b` (clamped to [0, 1]). */
  bScale?: number;
  /** Document-frequency ratio threshold above which smooth high-DF dampening applies (default 0.35). */
  highDfThreshold?: number;
  /** Minimum dampening factor for ubiquitous terms (default 0.15). */
  highDfMinFactor?: number;
  /** Whether tokenizer emits `ent::<id>` canonical tokens (default true). */
  emitEntityTokens?: boolean;
  /** Query weight for single content Han unigrams relative to bigrams/phrases (default 0.85). */
  unigramQueryWeight?: number;
  /** Query weight for canonical `ent::<id>` tokens (default 0.5). */
  entityTokenQueryWeight?: number;
}

export interface Bm25fPartialOptions {
  k1?: number;
  fields?: Partial<Record<Bm25fField, Partial<Bm25fFieldConfig>>>;
  bScale?: number;
  highDfThreshold?: number;
  highDfMinFactor?: number;
  emitEntityTokens?: boolean;
  unigramQueryWeight?: number;
  entityTokenQueryWeight?: number;
}

export interface Bm25fDocument {
  id: string;
  fields: Partial<Record<Bm25fField, string>>;
}

export interface Bm25fPosting {
  docId: string;
  docIdx: number;
  field: Bm25fField;
  tf: number;
  /** This field contains a full serial with this prefix, not just the word. */
  serialPrefix?: boolean;
}

export const DEFAULT_BM25F_FIELDS: Record<Bm25fField, Bm25fFieldConfig> = {
  entityName: { weight: 3.0, b: 0.4 },
  openLoop: { weight: 2.5, b: 0.5 },
  atom: { weight: 2.0, b: 0.6 },
  causal: { weight: 1.8, b: 0.6 },
  cues: { weight: 1.5, b: 0.6 },
  verbatim: { weight: 1.0, b: 0.75 },
};

export const UNIFORM_BM25F_FIELDS: Record<Bm25fField, Bm25fFieldConfig> = {
  entityName: { weight: 1.0, b: 0.6 },
  openLoop: { weight: 1.0, b: 0.6 },
  atom: { weight: 1.0, b: 0.6 },
  causal: { weight: 1.0, b: 0.6 },
  cues: { weight: 1.0, b: 0.6 },
  verbatim: { weight: 1.0, b: 0.6 },
};

export const DEFAULT_BM25F_OPTIONS: Bm25fOptions = {
  k1: 1.5,
  fields: DEFAULT_BM25F_FIELDS,
  bScale: 1.0,
  highDfThreshold: 0.35,
  highDfMinFactor: 0.15,
  emitEntityTokens: true,
  unigramQueryWeight: 0.85,
  entityTokenQueryWeight: 0.5,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function resolveBm25fOptions(
  partial?: Bm25fPartialOptions,
  useUniformWeights = false,
): Bm25fOptions {
  const baseFields = useUniformWeights ? UNIFORM_BM25F_FIELDS : DEFAULT_BM25F_FIELDS;
  const bScale = partial?.bScale !== undefined && Number.isFinite(partial.bScale)
    ? Math.max(0, partial.bScale)
    : 1.0;

  const fields = {} as Record<Bm25fField, Bm25fFieldConfig>;
  for (const f of BM25F_FIELDS) {
    const base = baseFields[f];
    const override = partial?.fields?.[f];
    const weight = useUniformWeights
      ? (override?.weight !== undefined && Number.isFinite(override.weight) ? Math.max(0, override.weight) : 1.0)
      : (override?.weight !== undefined && Number.isFinite(override.weight) ? Math.max(0, override.weight) : base.weight);
    const rawB = override?.b !== undefined && Number.isFinite(override.b) ? override.b : base.b;
    fields[f] = {
      weight,
      b: clamp01(rawB * bScale),
    };
  }

  return {
    k1: partial?.k1 !== undefined && Number.isFinite(partial.k1) ? Math.max(0.01, partial.k1) : DEFAULT_BM25F_OPTIONS.k1,
    fields,
    // `fields[f].b` already has `bScale` applied; normalize to 1 so re-resolving is idempotent.
    bScale: 1,
    highDfThreshold: partial?.highDfThreshold !== undefined && Number.isFinite(partial.highDfThreshold)
      ? clamp01(partial.highDfThreshold)
      : DEFAULT_BM25F_OPTIONS.highDfThreshold,
    highDfMinFactor: partial?.highDfMinFactor !== undefined && Number.isFinite(partial.highDfMinFactor)
      ? clamp01(partial.highDfMinFactor)
      : DEFAULT_BM25F_OPTIONS.highDfMinFactor,
    emitEntityTokens: partial?.emitEntityTokens ?? DEFAULT_BM25F_OPTIONS.emitEntityTokens,
    unigramQueryWeight: partial?.unigramQueryWeight !== undefined && Number.isFinite(partial.unigramQueryWeight)
      ? Math.max(0, partial.unigramQueryWeight)
      : DEFAULT_BM25F_OPTIONS.unigramQueryWeight,
    entityTokenQueryWeight: partial?.entityTokenQueryWeight !== undefined && Number.isFinite(partial.entityTokenQueryWeight)
      ? Math.max(0, partial.entityTokenQueryWeight)
      : DEFAULT_BM25F_OPTIONS.entityTokenQueryWeight,
  };
}

interface FieldTerms {
  tokenCount: number;
  tokens: string[];
  counts: Uint32Array;
  serialPrefixes?: Set<string>;
}

function fieldTerms(text: string, trie: EntityTrie | undefined, emitEntityTokens: boolean): FieldTerms {
  const { tokens: rawTokens } = tokenizeText(text, trie, { emitEntityTokens });
  const tf = new Map<string, number>();
  let serialPrefixes: Set<string> | undefined;
  for (const token of rawTokens) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
    const prefix = SERIAL_TOKEN_RE.exec(token)?.[1];
    if (prefix) (serialPrefixes ??= new Set()).add(prefix);
  }
  const tokens = new Array<string>(tf.size);
  const counts = new Uint32Array(tf.size);
  let i = 0;
  for (const [token, count] of tf) {
    tokens[i] = token;
    counts[i] = count;
    i++;
  }
  return { tokenCount: rawTokens.length, tokens, counts, serialPrefixes };
}

interface FieldBucket {
  fields: Map<string, FieldTerms>;
  termCount: number;
}

// Buckets never hold a trie, document IDs, postings or corpus-dependent statistics.
const fieldBuckets = new Map<string, FieldBucket>();
const MAX_CACHED_FIELDS = 60_000;
const MAX_CACHED_TERMS = 1_500_000;

export function clearBm25fFieldCache(): void {
  fieldBuckets.clear();
}

function fieldCache(fingerprint: string, emit: boolean) {
  const key = JSON.stringify([fingerprint, emit]);
  const bucket = fieldBuckets.get(key) ?? { fields: new Map<string, FieldTerms>(), termCount: 0 };
  fieldBuckets.delete(key);
  if (fieldBuckets.size === 2) fieldBuckets.delete(fieldBuckets.keys().next().value!);
  const olderKey = fieldBuckets.keys().next().value;
  fieldBuckets.set(key, bucket);
  const totalFields = () => bucket.fields.size + (olderKey !== undefined ? (fieldBuckets.get(olderKey)?.fields.size ?? 0) : 0);
  const totalTerms = () => bucket.termCount + (olderKey !== undefined ? (fieldBuckets.get(olderKey)?.termCount ?? 0) : 0);
  return {
    get: (text: string) => bucket.fields.get(text),
    set(text: string, terms: FieldTerms) {
      const addTerms = terms.tokens.length;
      if (addTerms > MAX_CACHED_TERMS) return;
      if (olderKey !== undefined && (totalFields() >= MAX_CACHED_FIELDS || totalTerms() + addTerms > MAX_CACHED_TERMS)) {
        fieldBuckets.delete(olderKey);
      }
      while (bucket.fields.size >= MAX_CACHED_FIELDS || bucket.termCount + addTerms > MAX_CACHED_TERMS) {
        const oldestKey = bucket.fields.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = bucket.fields.get(oldestKey)!;
        bucket.fields.delete(oldestKey);
        bucket.termCount -= evicted.tokens.length;
      }
      const prev = bucket.fields.get(text);
      if (prev) bucket.termCount -= prev.tokens.length;
      bucket.fields.set(text, terms);
      bucket.termCount += addTerms;
    },
  };
}

export class BM25FIndex {
  private readonly docIds: string[] = [];
  private readonly postings = new Map<string, Bm25fPosting[]>();
  private readonly docFreq = new Map<string, number>();
  private readonly avgFieldLen: Record<Bm25fField, number>;
  private readonly fieldWeightNorm: Record<Bm25fField, Float32Array>;
  private readonly options: Bm25fOptions;
  private readonly entityTrie?: EntityTrie;

  constructor(
    documents: readonly Bm25fDocument[],
    options?: Bm25fPartialOptions,
    entityTrie?: EntityTrie,
    useUniformWeights = false,
    entityTrieFingerprint?: string,
  ) {
    this.options = resolveBm25fOptions(options, useUniformWeights);
    this.entityTrie = entityTrie;

    const docCount = documents.length;
    const rawLengths: Record<Bm25fField, Uint32Array> = {
      entityName: new Uint32Array(docCount),
      openLoop: new Uint32Array(docCount),
      atom: new Uint32Array(docCount),
      causal: new Uint32Array(docCount),
      cues: new Uint32Array(docCount),
      verbatim: new Uint32Array(docCount),
    };
    const totalLen: Record<Bm25fField, number> = {
      entityName: 0,
      openLoop: 0,
      atom: 0,
      causal: 0,
      cues: 0,
      verbatim: 0,
    };
    const nonEmptyCount: Record<Bm25fField, number> = {
      entityName: 0,
      openLoop: 0,
      atom: 0,
      causal: 0,
      cues: 0,
      verbatim: 0,
    };

    const emit = this.options.emitEntityTokens ?? true;
    const cache = docCount && entityTrieFingerprint !== undefined ? fieldCache(entityTrieFingerprint, emit) : undefined;

    for (let docIdx = 0; docIdx < docCount; docIdx++) {
      const doc = documents[docIdx];
      this.docIds.push(doc.id);
      const seenInDoc = new Set<string>();

      for (const field of BM25F_FIELDS) {
        const text = doc.fields[field];
        if (!text) continue;
        let terms = cache?.get(text);
        if (!terms) {
          terms = fieldTerms(text, this.entityTrie, emit);
          cache?.set(text, terms);
        }
        const { tokenCount, tokens, counts, serialPrefixes } = terms;
        if (!tokenCount) continue;

        rawLengths[field][docIdx] = tokenCount;
        totalLen[field] += tokenCount;
        nonEmptyCount[field]++;

        for (let i = 0; i < tokens.length; i++) {
          const token = tokens[i];
          const tf = counts[i];
          let list = this.postings.get(token);
          if (!list) {
            list = [];
            this.postings.set(token, list);
          }
          const posting: Bm25fPosting = { docId: doc.id, docIdx, field, tf };
          if (serialPrefixes?.has(token)) posting.serialPrefix = true;
          list.push(posting);
          seenInDoc.add(token);
        }
      }

      for (const token of seenInDoc) {
        this.docFreq.set(token, (this.docFreq.get(token) ?? 0) + 1);
      }
    }

    this.avgFieldLen = {
      entityName: nonEmptyCount.entityName > 0 ? totalLen.entityName / nonEmptyCount.entityName : 0,
      openLoop: nonEmptyCount.openLoop > 0 ? totalLen.openLoop / nonEmptyCount.openLoop : 0,
      atom: nonEmptyCount.atom > 0 ? totalLen.atom / nonEmptyCount.atom : 0,
      causal: nonEmptyCount.causal > 0 ? totalLen.causal / nonEmptyCount.causal : 0,
      cues: nonEmptyCount.cues > 0 ? totalLen.cues / nonEmptyCount.cues : 0,
      verbatim: nonEmptyCount.verbatim > 0 ? totalLen.verbatim / nonEmptyCount.verbatim : 0,
    };

    // Precompute w_f / (1 - b_f + b_f * len(d, f) / avgLen(f)) per (field, docIdx)
    this.fieldWeightNorm = {
      entityName: new Float32Array(docCount),
      openLoop: new Float32Array(docCount),
      atom: new Float32Array(docCount),
      causal: new Float32Array(docCount),
      cues: new Float32Array(docCount),
      verbatim: new Float32Array(docCount),
    };

    for (const field of BM25F_FIELDS) {
      const avg = this.avgFieldLen[field];
      const { weight, b } = this.options.fields[field];
      if (avg <= 0 || weight <= 0) continue;
      const lens = rawLengths[field];
      const norms = this.fieldWeightNorm[field];
      const invAvg = b / avg;
      const oneMinusB = 1 - b;
      for (let docIdx = 0; docIdx < docCount; docIdx++) {
        const len = lens[docIdx];
        if (len === 0) continue;
        const denom = oneMinusB + invAvg * len;
        norms[docIdx] = denom > 0 ? weight / denom : weight;
      }
    }
  }

  get size(): number {
    return this.docIds.length;
  }

  get vocabularySize(): number {
    return this.postings.size;
  }

  getOptions(): Bm25fOptions {
    return this.options;
  }

  getAverageFieldLength(field: Bm25fField): number {
    return this.avgFieldLen[field];
  }

  getPostings(token: string): readonly Bm25fPosting[] {
    return this.postings.get(token) ?? [];
  }

  getDocumentFrequency(token: string): number {
    return this.docFreq.get(token) ?? 0;
  }

  /**
   * Compute IDF for a term once per query, including smooth high-DF dampening on non-trivial corpora.
   */
  computeIdf(token: string): number {
    const n = this.docIds.length;
    if (n === 0) return 0;
    const df = this.docFreq.get(token) ?? 0;
    if (df === 0) return 0;

    const baseIdf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    const threshold = this.options.highDfThreshold ?? 0.35;
    const minFactor = this.options.highDfMinFactor ?? 0.15;

    if (n >= 8 && df / n > threshold) {
      const excess = Math.min(1, (df / n - threshold) / Math.max(1e-6, 1 - threshold));
      const damp = minFactor + (1 - minFactor) * (1 - excess) * (1 - excess);
      return baseIdf * damp;
    }

    return baseIdf;
  }

  /**
   * Search the inverted index with a raw text query.
   * Only documents matching at least one query term are returned in the score map.
   */
  search(query: string): Map<string, number> {
    if (!query || this.docIds.length === 0) return new Map();

    const { tokens } = tokenizeText(query, this.entityTrie, {
      emitEntityTokens: this.options.emitEntityTokens,
      emitIdentifierParts: false,
    });
    if (tokens.length === 0) return new Map();

    const qtfMap = new Map<string, number>();
    for (const token of tokens) {
      qtfMap.set(token, (qtfMap.get(token) ?? 0) + 1);
    }

    const unigramWeight = this.options.unigramQueryWeight ?? 0.85;
    const entityTokenWeight = this.options.entityTokenQueryWeight ?? 0.5;
    const weightedQuery = new Map<string, number>();
    for (const [token, qtf] of qtfMap) {
      let baseWeight = 1.0;
      if (isSingleContentHanToken(token)) {
        baseWeight = unigramWeight;
      } else if (token.startsWith(ENTITY_TOKEN_PREFIX)) {
        baseWeight = entityTokenWeight;
      } else if (IDENTIFIER_RE.test(token)) {
        // An exact compound identifier carries at least two independent parts.
        baseWeight = 2.5;
      }
      if (baseWeight <= 0) continue;
      const qWeight = qtf > 1 ? baseWeight * (1 + 0.25 * Math.log(qtf)) : baseWeight;
      weightedQuery.set(token, qWeight);
    }

    return this.searchWeightedTokens(weightedQuery);
  }

  /**
   * Search with pre-weighted query terms.
   * Walks inverted postings directly without full-table scans; IDF is computed once per query term.
   */
  searchWeightedTokens(queryWeights: ReadonlyMap<string, number>): Map<string, number> {
    const scores = new Map<string, number>();
    if (this.docIds.length === 0 || queryWeights.size === 0) return scores;

    const k1 = this.options.k1;
    const k1Plus1 = k1 + 1;

    for (const [token, qWeight] of queryWeights) {
      if (!Number.isFinite(qWeight) || qWeight <= 0) continue;
      const list = this.postings.get(token);
      if (!list || list.length === 0) continue;

      const idf = this.computeIdf(token);
      if (idf <= 0) continue;

      const idfScale = idf * k1Plus1 * qWeight;

      // Postings for the same docIdx are guaranteed adjacent because documents were added in order 0..N-1.
      let idx = 0;
      const listLen = list.length;
      while (idx < listLen) {
        const first = list[idx];
        const currentDocIdx = first.docIdx;
        let tfStar = first.tf * this.fieldWeightNorm[first.field][currentDocIdx];
        idx++;

        while (idx < listLen && list[idx].docIdx === currentDocIdx) {
          const p = list[idx];
          tfStar += p.tf * this.fieldWeightNorm[p.field][currentDocIdx];
          idx++;
        }

        if (tfStar > 0) {
          const contrib = (idfScale * tfStar) / (k1 + tfStar);
          const docId = first.docId;
          scores.set(docId, (scores.get(docId) ?? 0) + contrib);
        }
      }
    }

    return scores;
  }
}

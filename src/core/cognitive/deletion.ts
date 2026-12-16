import { comparePosition, type Assertion, type CognitiveSpan, type EntityRecord, type Proposition, type RevisionOp } from '../../types/cognitive';
import { hashJson } from '../hash';

export type Deletion = Extract<RevisionOp, { kind: 'retract' }>;

export function claimSignature(claim: Proposition, entities: ReadonlyMap<string, EntityRecord>): string {
  const atom = claim.summary ?? (claim.value.kind === 'text' ? claim.value.value : '');
  // 本楼新建的 ent_ ID 含消息位置，移位后以类型和规范名识别同一参与者。
  const canonical = (ids: string[] = []) => [...new Set(ids.map(id => {
    const e = entities.get(id);
    return e && /^ent_[a-f0-9]{16}$/.test(id) ? hashJson([e.kind, e.canonicalName]) : id;
  }))].sort();
  return hashJson([claim.predicate, claim.modality ?? 'FACT', atom.normalize('NFKC').trim().replace(/\s+/gu, ' '),
    canonical(claim.actorIds), canonical(claim.targetIds)]);
}

// 只索引抽取修订。以原始断言定位命题，后续转述和人工改写均不移动它。
export function indexClaimOrigins(ops: readonly RevisionOp[]) {
  const sources = new Map<string, string>(), spans = new Map<string, CognitiveSpan>();
  const claims = new Map<string, Proposition>(), origins = new Map<string, Assertion>();
  const entities = new Map<string, EntityRecord>();
  for (const op of ops) {
    if (op.kind === 'register_source') sources.set(op.source.id, op.source.contentHash);
    if (op.kind === 'upsert_span') spans.set(op.span.id, op.span);
    if (op.kind === 'upsert_entity' && !entities.has(op.entity.id)) entities.set(op.entity.id, op.entity);
    if (op.kind === 'upsert_claim' && !claims.has(op.claim.id)) claims.set(op.claim.id, op.claim);
    if (op.kind !== 'assert' || op.value.scope.kind === 'meta') continue;
    const a = op.value, prior = origins.get(a.claim);
    if (!prior || (a.scope.kind === 'world' && prior.scope.kind !== 'world')
      || (a.scope.kind === prior.scope.kind && comparePosition(a.acquiredAt, prior.acquiredAt) < 0)) origins.set(a.claim, a);
  }
  function locate(id: string): { contentHash: string; originalClaimSignature: string;
    spanRanges?: Range[]; occurrenceIndex?: number } | undefined {
    const claim = claims.get(id), origin = origins.get(id);
    if (!claim || !origin) return;
    const { sourceId, sequence } = origin.acquiredAt;
    const contentHash = sources.get(sourceId);
    if (!contentHash) return;
    const spanRanges = origin.evidence.flatMap(key => {
      const span = spans.get(key);
      return span?.sourceId === sourceId ? [{ start: span.start, end: span.end }] : [];
    });
    // 无片段时编译器以该来源中的抽取序号作为 sequence，删除相邻命题后仍不变。
    return { contentHash, originalClaimSignature: claimSignature(claim, entities),
      ...(spanRanges.length ? { spanRanges } : { occurrenceIndex: sequence }) };
  }
  return { sources, spans, claims, origins, locate };
}

type Range = { start: number; end: number };
const overlaps = (a: Range, b: Range) => a.start < b.end && a.end > b.start;

export function matchDeletions(deletions: readonly Deletion[], ops: readonly RevisionOp[]) {
  const matches = new Map<string, Deletion>(), ranges = new Set<string>();
  const rules = new Map<string, Deletion[]>();
  for (const d of deletions) {
    if (!d.contentHash || !d.claimSignature) { matches.set(d.id, d); continue; }
    const group = rules.get(d.contentHash) ?? [];
    group.push(d);
    rules.set(d.contentHash, group);
  }
  // Older revisions only retracted a claim. Recover its evidence before either
  // the persistent scrubber or the projection removes the supporting records.
  if (matches.size) for (const op of ops) {
    const record = op.kind === 'assert' ? op.value : op.kind === 'record_observation' ? op.observation : undefined;
    if (record && matches.has(record.claim)) for (const id of record.evidence) ranges.add(id);
  }
  if (!rules.size) return { matches, ranges };
  const { sources, spans, claims, origins, locate } = indexClaimOrigins(ops);
  for (const d of deletions) if (!claims.has(d.id)) matches.set(d.id, d);
  for (const span of spans.values()) {
    const group = rules.get(sources.get(span.sourceId) ?? '');
    if (group?.some(d => d.erasedRanges?.some(r => overlaps(span, r)))) ranges.add(span.id);
  }
  for (const [id, origin] of origins) {
    const group = rules.get(sources.get(origin.acquiredAt.sourceId) ?? '');
    if (!group) continue;
    const candidate = locate(id);
    if (!candidate) continue;
    const matched = group.find(d => {
      if (d.spanRanges && !d.spanRanges.some(r => candidate.spanRanges?.some(s => overlaps(r, s)))) return false;
      if (d.occurrenceIndex !== undefined && d.occurrenceIndex !== (candidate.occurrenceIndex ?? origin.acquiredAt.sequence)) return false;
      return candidate.originalClaimSignature === (d.originalClaimSignature ?? d.claimSignature);
    });
    if (matched) matches.set(id, { ...matched, id });
  }
  return { matches, ranges };
}

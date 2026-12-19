import type { CovenantHistoryEntry, CovenantRecord, ManualCovenantOverrides } from '../../types/covenant';
import type { ClaimId, Revision, RevisionOp, SpanId } from '../../types/cognitive';
import type { ChapterSummaryNode, FloorDelta, ManualGraphOverrides } from '../../types/graph';
import { matchDeletions, type Deletion } from '../cognitive/deletion';
import { compileDeltaToRevision } from '../cognitive/bridge';
import { splitEmbeddings, type VectorRecord } from './derivedIndexStore';

export interface EraseTargets {
  claimIds?: readonly ClaimId[];
  spanIds?: readonly SpanId[];
  sharedSpanIds?: readonly SpanId[];
  deletions?: readonly Deletion[];
}

export function erasureTargets(rows: readonly Revision[]): EraseTargets | undefined {
  const deletions: Deletion[] = [];
  const spanIds = new Set<SpanId>(), sharedSpanIds = new Set<SpanId>();
  for (const row of rows) for (const op of row.operations) {
    if (op.kind === 'retract' && op.targetKind === 'claim' && op.reason === 'user_delete') deletions.push(op);
    if (op.kind === 'suppress_spans' && op.mode === 'privacy_erase') op.spans.forEach(id => (op.preserveClaims ? sharedSpanIds : spanIds).add(id));
  }
  if (deletions.length || spanIds.size || sharedSpanIds.size) return { deletions, sharedSpanIds: [...sharedSpanIds], spanIds: [...spanIds] };
}

interface MemoryRows {
  deltas: FloorDelta[];
  revisions?: Revision[];
  overrides?: ManualGraphOverrides;
  chapters?: ChapterSummaryNode[];
  covenants?: { overrides: ManualCovenantOverrides };
}

const normalizeQuote = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '');

function quotesErasedText(texts: ReadonlySet<string>) {
  const originals = [...texts].map(normalizeQuote).filter(text => /^.{12}/u.test(text));
  return (value?: string) => {
    if (!value || !originals.length) return false;
    const quote = normalizeQuote(value);
    return originals.some(text => quote.includes(text));
  };
}

type FloorSource = { floorId: number; swipeId: number };
const pathKey = (source: FloorSource) => source.floorId + ':' + source.swipeId;

export function scrubCovenantOverridesForErase(overrides: ManualCovenantOverrides, erasedEventIds: ReadonlySet<string>,
  erasedSourceIds: ReadonlySet<string>, erasedSpanTexts: ReadonlySet<string> = new Set(), removed = new Set<string>(),
  erasedPaths: ReadonlySet<string> = new Set()) {
  const erased = (id?: string) => !!id && (erasedEventIds.has(id) || erasedSourceIds.has(id));
  const fromErasedFloor = (source?: FloorSource) => !!source && erasedPaths.has(pathKey(source));
  const quoted = quotesErasedText(erasedSpanTexts);
  // sourcePath 是分支前缀，只有末项代表本次操作。短引文必须另有同楼同 Swipe 的来源证据。
  const localQuote = (value?: string) => !!value && [...erasedSpanTexts].some(text => text.includes(value));
  const lostOrigin = (record: Partial<CovenantRecord>) => record.sourceEventIds?.length
    ? record.sourceEventIds.some(erased) : fromErasedFloor(record.source ?? record.sourcePath?.at(-1));
  function retainOutcome(entry: CovenantHistoryEntry) {
    if (erased(entry.evidenceEventId) || !entry.evidenceEventId && fromErasedFloor(entry)) return false;
    if (quoted(entry.note)) entry.note = '';
    if (quoted(entry.signalBefore)) delete entry.signalBefore;
    if (quoted(entry.signalText)) delete entry.signalText;
    return true;
  }

  function scrubRecord(record: Partial<CovenantRecord>) {
    if (quoted(record.originQuote)) delete record.originQuote;
    for (const key of ['signal', 'title', 'meaning', 'expectedResponse', 'triggerContext'] as const) {
      if (quoted(record[key])) record[key] = '';
    }
    if (record.sceneCues) record.sceneCues = record.sceneCues.filter(value => !quoted(value));
    if (record.participants) record.participants = record.participants.filter(p => !erased(p.sourceEventId));
    for (const p of record.participants ?? []) if (quoted(p.detail)) delete p.detail;
    if (record.history) record.history = record.history.filter(retainOutcome);
    if (record.originatorAwareness) record.originatorAwareness = record.originatorAwareness.filter(a => !erased(a.evidenceEventId));
    const offer = record.pendingOffer;
    if (offer && (quoted(offer.signalText) || fromErasedFloor({ floorId: offer.offeredAtFloor, swipeId: offer.offeredAtSwipeId }))) {
      delete record.pendingOffer;
    }
  }
  const removedOutcomes = new Set<string>();
  for (const { entry } of overrides.outcomeOverrides) if (!retainOutcome(entry)) removedOutcomes.add(entry.id);
  for (const record of overrides.creations) {
    if (lostOrigin(record)) removed.add(record.id);
    else scrubRecord(record);
  }
  overrides.locks = overrides.locks.filter(op => {
    if (!op.snapshot) return true;
    if (lostOrigin(op.snapshot)) removed.add(op.id);
    else {
      if (op.snapshot.history.some(entry => entry.outcome === 'modified' && fromErasedFloor(entry))
        && localQuote(op.snapshot.signal)) return false;
      scrubRecord(op.snapshot);
    }
    return true;
  });
  const keep = (id: string) => !removed.has(id) && !erased(id);
  for (const key of ['creations', 'locks', 'deletions', 'vetoes'] as const) {
    Object.assign(overrides, { [key]: overrides[key].filter(op => keep(op.id)) });
  }
  overrides.patches = overrides.patches.filter(op => {
    if (!keep(op.id) || erased(op.evidenceEventId) || op.relatedOutcomeId && removedOutcomes.has(op.relatedOutcomeId)
      || lostOrigin(op.patch) || fromErasedFloor(op.sourcePath.at(-1)) && localQuote(op.patch.signal)) return false;
    scrubRecord(op.patch);
    return Object.keys(op.patch).length > 0;
  });
  overrides.participantUpdates = overrides.participantUpdates.filter(({ covenantId, participant }) => {
    if (quoted(participant.detail)) delete participant.detail;
    return keep(covenantId) && !erased(participant.sourceEventId);
  });
  overrides.outcomeOverrides = overrides.outcomeOverrides.filter(({ covenantId, entry }) =>
    keep(covenantId) && !removedOutcomes.has(entry.id));
  overrides.alertResolutions = overrides.alertResolutions.filter(op => keep(op.alertId));
  for (const op of overrides.alertResolutions) if (quoted(op.note)) delete op.note;
  overrides.deliveries = overrides.deliveries.filter(d => !d.injectedCovenantId || keep(d.injectedCovenantId));
}

// 所有副本先共同计算证据依赖，再就地裁剪。调用方只传入本次提交独占的草稿。
export function scrubMemory(targets: EraseTargets, { deltas, revisions = [], overrides, chapters = [], covenants }: MemoryRows) {
  const exclusive = new Set<string>(targets.spanIds), claims = new Set<string>(targets.claimIds);
  const rows = [...revisions, ...overrides?.revisions ?? []];
  const compiled = new Map<FloorDelta, Revision>();
  for (const delta of deltas) {
    const row = delta.revision ?? compileDeltaToRevision(splitEmbeddings(delta).delta);
    compiled.set(delta, row);
    rows.push(row);
  }

  const { matches, ranges } = matchDeletions(targets.deletions ?? [], rows.flatMap(r =>
    r.operations.some(op => op.kind === 'register_source') ? r.operations : []));
  for (const id of matches.keys()) claims.add(id);
  const spans = new Set([...exclusive, ...targets.sharedSpanIds ?? [], ...ranges]);
  const removedObservations = new Set<string>(), removedAssertions = new Set<string>(), affectedAssertions = new Set<string>();
  const affected = new Set<string>(), supported = new Set<string>();
  const lostWorld = new Set<string>(), keptWorld = new Set<string>();
  const floors = new Set<number>(), sources = new Set<string>(), sourceFloors = new Map<string, FloorSource>();
  const erasedPaths = new Set<string>();
  // 实体 ID 可跨楼、跨 Swipe 复用。污染只沿相关来源及其复制的摘要、别名传播。
  const entities = new Map<string, Set<string | undefined>>();
  function affectEntity(id: string, source?: string) {
    if (!entities.has(id)) entities.set(id, new Set());
    entities.get(id)!.add(source);
  }
  const affectedEntity = (id: string, source?: string) => {
    const origins = entities.get(id);
    return origins && (!source || origins.has(undefined) || origins.has(source));
  };
  const keepSpan = (id: string) => !spans.has(id);
  const keepClaim = (id: string) => !claims.has(id);
  const lostAll = (evidence: string[]) => evidence.length > 0 && evidence.every(id => exclusive.has(id));
  const removedTexts = new Set<string>();
  for (const row of rows) for (const op of row.operations) {
    if (op.kind === 'register_source') sourceFloors.set(op.source.id, op.source);
    if (op.kind === 'upsert_span' && spans.has(op.span.id)) {
      floors.add(op.span.floorId);
      erasedPaths.add(pathKey(op.span));
      sources.add(op.span.sourceId);
      if (op.span.text) removedTexts.add(op.span.text);
    }
    if (op.kind === 'record_mention' && spans.has(op.mention.spanId)) affectEntity(op.mention.entityId, row.sourceId ?? op.mention.sourceId);
    if (op.kind === 'record_observation' && lostAll(op.observation.evidence)) removedObservations.add(op.observation.id);
  }
  for (const row of rows) for (const op of row.operations) {
    if (op.kind !== 'record_observation' && op.kind !== 'assert') continue;
    const record = op.kind === 'assert' ? op.value : op.observation;
    const lost = lostAll(record.evidence) || (op.kind === 'assert' && op.value.observations.length > 0
      && op.value.observations.every(id => removedObservations.has(id)) && !record.evidence.some(keepSpan));
    if (record.evidence.some(id => spans.has(id)) || lost) affected.add(record.claim);
    if (!lost) supported.add(record.claim);
    if (op.kind === 'assert' && op.value.scope.kind === 'world') (lost ? lostWorld : keptWorld).add(record.claim);
    if (op.kind === 'assert' && (lost || record.evidence.some(id => spans.has(id)) || claims.has(record.claim))) affectedAssertions.add(op.value.id);
    if (lost && op.kind === 'assert') removedAssertions.add(op.value.id);
  }
  for (const [delta, row] of compiled) for (const span of delta.evidenceSpans) {
    if (!spans.has(span.id)) continue;
    if (span.text) removedTexts.add(span.text);
    floors.add(span.floorId);
    erasedPaths.add(pathKey(span));
    span.entityIds.forEach(id => affectEntity(id, row.sourceId));
    span.eventIds.forEach(id => affected.add(id));
  }
  // 二手观察不能在原始事实失去全部证据后独自保留该事实。
  for (const id of affected) if (!supported.has(id) || lostWorld.has(id) && !keptWorld.has(id)) claims.add(id);
  for (const row of rows) for (const op of row.operations) {
    if (op.kind !== 'upsert_claim') continue;
    const c = op.claim;
    if (c.predicate === 'event') continue;
    const target = c.value.kind === 'entity' ? c.value.id : c.value.kind === 'text' ? c.value.value : undefined;
    if (claims.has(c.subject) || target && claims.has(target)) claims.add(c.id);
  }
  for (const row of rows) {
    for (const op of row.operations) {
      if (op.kind === 'upsert_claim' && (claims.has(op.claim.id) || affected.has(op.claim.id))) {
        const c = op.claim;
        if (c.predicate === 'event') {
          for (const id of [c.subject, ...c.actorIds ?? [], ...c.targetIds ?? []]) affectEntity(id, row.sourceId);
        }
        if (row.sourceId) sources.add(row.sourceId);
      }
      if (op.kind === 'assert' && claims.has(op.value.claim)) removedAssertions.add(op.value.id);
      if (op.kind === 'record_observation' && claims.has(op.observation.claim)) removedObservations.add(op.observation.id);
      if (op.kind === 'upsert_span' && spans.has(op.span.id) || op.kind === 'assert' && removedAssertions.has(op.value.id)
        || op.kind === 'record_observation' && removedObservations.has(op.observation.id)) {
        if (row.sourceId) sources.add(row.sourceId);
      }
    }
  }
  for (const [delta, row] of compiled) {
    const removed = delta.upsertEvents.filter(event => claims.has(event.id) || affected.has(event.id));
    for (const event of removed) for (const id of [...event.actorIds, ...event.targetIds]) affectEntity(id, row.sourceId);
    if (removed.length || delta.evidenceSpans.some(s => spans.has(s.id) || s.eventIds.some(id => claims.has(id)))) {
      floors.add(delta.floorId);
      erasedPaths.add(pathKey(delta));
      if (row.sourceId) sources.add(row.sourceId);
    }
  }
  for (const id of sources) {
    const source = sourceFloors.get(id);
    if (source) {
      floors.add(source.floorId);
      erasedPaths.add(pathKey(source));
    }
  }

  type Entity = { id: string; summary: string; aliases: string[]; embedding?: number[] };
  const polluted = new Map<string, Set<string>>();
  function collectFields(entity: Entity, source?: string) {
    if (!affectedEntity(entity.id, source)) return;
    const fields = polluted.get(entity.id) ?? new Set<string>();
    for (const field of [entity.summary, ...entity.aliases]) if (field) fields.add(field);
    polluted.set(entity.id, fields);
  }
  for (const row of rows) for (const op of row.operations) {
    if (op.kind === 'upsert_entity') collectFields(op.entity, row.sourceId);
  }
  for (const [delta, row] of compiled) for (const e of delta.upsertEntities) collectFields(e, row.sourceId);
  const invalidVectors = new Set<string>();
  function scrubEntity(entity: Entity, source?: string) {
    const fields = polluted.get(entity.id);
    if (!fields) return false;
    const direct = affectedEntity(entity.id, source);
    const aliases = direct ? [] : entity.aliases.filter(alias => !fields.has(alias));
    if (direct || fields.has(entity.summary)) entity.summary = '';
    else if (aliases.length === entity.aliases.length) return false;
    entity.aliases = aliases;
    delete entity.embedding;
    return true;
  }
  const copied = (value: string) => [...removedTexts].some(text => value.includes(text));
  function retain(row: Revision, op: RevisionOp): boolean {
    switch (op.kind) {
      case 'register_source':
        if (sources.has(op.source.id)) op.source = { ...op.source, privacyErased: true, nextTurnHooks: undefined };
        break;
      case 'upsert_span': {
        if (!keepSpan(op.span.id)) return false;
        const span = op.span as typeof op.span & { eventIds?: string[] };
        if (span.eventIds) span.eventIds = span.eventIds.filter(keepClaim);
        break;
      }
      case 'record_mention': return keepSpan(op.mention.spanId);
      case 'upsert_entity':
        scrubEntity(op.entity, row.sourceId);
        break;
      case 'upsert_claim': {
        if (!keepClaim(op.claim.id)) return false;
        const loop = op.claim.openLoop;
        if (loop?.supersededByClaimId && !keepClaim(loop.supersededByClaimId)) delete loop.supersededByClaimId;
        if (affected.has(op.claim.id)) {
          const { id, predicate, subject, value, actorIds, targetIds, modality, salience, qualifiers } = op.claim;
          op.claim = { id, predicate, subject, actorIds, targetIds, modality, salience, qualifiers, verbatimQuotes: [],
            value: value.kind === 'text' && copied(value.value) ? { kind: 'text', value: '' } : value };
        }
        break;
      }
      case 'record_observation':
        if (!keepClaim(op.observation.claim) || removedObservations.has(op.observation.id)) return false;
        op.observation.evidence = op.observation.evidence.filter(keepSpan);
        break;
      case 'assert':
        if (!keepClaim(op.value.claim) || removedAssertions.has(op.value.id)) return false;
        op.value.evidence = op.value.evidence.filter(keepSpan);
        op.value.observations = op.value.observations.filter(id => !removedObservations.has(id));
        if (op.value.supersedes) op.value.supersedes = op.value.supersedes.filter(id => !removedAssertions.has(id));
        break;
      case 'resolve_loop':
        if (op.supersededByClaimId && !keepClaim(op.supersededByClaimId)) delete op.supersededByClaimId;
        return keepClaim(op.claimId);
      case 'pin': return keepClaim(op.id) && !removedAssertions.has(op.id) && (!op.spanId || keepSpan(op.spanId));
      case 'unpin': return keepClaim(op.id) && !removedAssertions.has(op.id);
    }
    return true;
  }

  const erasedEvents = new Set([...claims, ...affected]);
  const erasedCovenants = new Set<string>(), erasedAlerts = new Set<string>();
  const erasedTexts = new Set(removedTexts);
  for (const delta of deltas) {
    for (const e of delta.upsertEvents) if (claims.has(e.id)) {
      for (const text of [e.atom, e.causalNotes, ...e.verbatimQuotes]) if (text) erasedTexts.add(text);
      erasedCovenants.add('covenant::' + e.id);
    }
    for (const c of delta.upsertCovenants ?? []) if (c.sourceEventId && claims.has(c.sourceEventId)) erasedCovenants.add(c.id);
  }
  for (const row of rows) for (const op of row.operations) {
    if (op.kind !== 'upsert_claim' || op.claim.predicate !== 'event' || !claims.has(op.claim.id)) continue;
    const { value, summary, causalNotes, verbatimQuotes } = op.claim;
    if (value.kind === 'text' && value.value) erasedTexts.add(value.value);
    for (const text of [summary, causalNotes, ...verbatimQuotes ?? []]) if (text) erasedTexts.add(text);
  }
  const quoted = quotesErasedText(erasedTexts);
  if (covenants) scrubCovenantOverridesForErase(covenants.overrides, erasedEvents, sources, erasedTexts, erasedCovenants, erasedPaths);
  for (const delta of deltas) for (const a of delta.continuityAlerts ?? []) {
    if (a.relatedCovenantId && erasedCovenants.has(a.relatedCovenantId)
      || [...a.relatedEventIds, ...a.triggerEventIds ?? [], ...a.prerequisiteClaimIds ?? []].some(id => erasedEvents.has(id))) {
      erasedAlerts.add(a.id);
    }
  }
  if (covenants) covenants.overrides.alertResolutions = covenants.overrides.alertResolutions.filter(op => !erasedAlerts.has(op.alertId));
  const changed = new Set<Revision>(), dirty = new Set<FloorDelta>();
  for (const row of rows) {
    const before = JSON.stringify(row.operations);
    row.operations = row.operations.filter(op => retain(row, op));
    if (JSON.stringify(row.operations) !== before) changed.add(row);
  }
  const keepEdge = (edge: { id: string; fromId: string; toId: string }) =>
    keepClaim(edge.fromId) && keepClaim(edge.toId) && !removedAssertions.has(edge.id);
  if (overrides?.alertGuessBeliefs) overrides.alertGuessBeliefs = overrides.alertGuessBeliefs.filter(g => keepClaim(g.claimId));
  if (overrides?.alertKnowledgeGrants) {
    overrides.alertKnowledgeGrants = overrides.alertKnowledgeGrants.filter(g => !g.edge || keepEdge(g.edge));
    for (const { edge } of overrides.alertKnowledgeGrants) {
      if (edge?.detail && quoted(edge.detail)) delete edge.detail;
    }
  }
  for (const [delta, row] of compiled) {
    const before = JSON.stringify(delta);
    delta.upsertEvents = delta.upsertEvents.filter(e => keepClaim(e.id)).map(event => {
      const loop = event.openLoop;
      if (loop?.supersededByClaimId && !keepClaim(loop.supersededByClaimId)) delete loop.supersededByClaimId;
      if (!affected.has(event.id)) return event;
      const { id, floorId, swipeId, sequence, actorIds, targetIds, modality, atom, salience } = event;
      return { id, floorId, swipeId, sequence, actorIds, targetIds, modality, salience, atom: copied(atom) ? '' : atom, verbatimQuotes: [] };
    });
    delta.upsertEdges = delta.upsertEdges.filter(keepEdge);
    delta.invalidateEdgeIds = delta.invalidateEdgeIds.filter(e => !removedAssertions.has(e.edgeId));
    delta.resolveLoopIds = delta.resolveLoopIds.filter(r => keepClaim(r.eventId));
    for (const row of delta.resolveLoopIds) {
      if (row.supersededByClaimId && !keepClaim(row.supersededByClaimId)) delete row.supersededByClaimId;
    }
    const erasedSpans = delta.evidenceSpans.filter(s => !keepSpan(s.id));
    delta.evidenceSpans = delta.evidenceSpans.filter(s => keepSpan(s.id));
    for (const span of delta.evidenceSpans) span.eventIds = span.eventIds.filter(keepClaim);
    for (const e of delta.upsertEntities) {
      if (scrubEntity(e, row.sourceId)) invalidVectors.add([delta.floorId, delta.swipeId, e.id].join(':'));
    }
    if (row.sourceId && sources.has(row.sourceId)) delete delta.nextTurnHooks;
    if (delta.continuityAlerts) delta.continuityAlerts = delta.continuityAlerts.filter(a => !erasedAlerts.has(a.id));
    for (const alert of delta.continuityAlerts ?? []) {
      const review = alert.auditReview;
      if (review && [review.headline, review.analysis, review.actionReason].some(quoted)) delete alert.auditReview;
    }
    if (delta.upsertCovenants) delta.upsertCovenants = delta.upsertCovenants.filter(c => !erasedCovenants.has(c.id));
    if (erasedSpans.length) for (const c of delta.upsertCovenants ?? []) {
      const quote = c.originQuote;
      if (quote && (erasedSpans.some(s => s.text.includes(quote)) || !delta.evidenceSpans.some(s => s.text.includes(quote)))) {
        delete c.originQuote;
      }
    }
    const sourceAffected = erasedSpans.length > 0 || !!row.sourceId && sources.has(row.sourceId);
    if (delta.covenantUpdates) delta.covenantUpdates = delta.covenantUpdates.filter(u => {
      if (erasedCovenants.has(u.covenantId) || u.evidenceEventId && erasedEvents.has(u.evidenceEventId)) return false;
      if (!sourceAffected) return true;
      if (!delta.evidenceSpans.length) return false;
      const signal = u.signalText;
      return !signal || delta.evidenceSpans.some(s => s.text.includes(signal))
        || !erasedSpans.some(s => s.text.includes(signal)) && !quoted(signal);
    });
    if (changed.has(row) || JSON.stringify(delta) !== before) {
      delta.revision = row;
      dirty.add(delta);
    }
  }
  for (const row of rows) for (const op of row.operations) {
    if (op.kind === 'assert' && (claims.has(op.value.claim) || removedAssertions.has(op.value.id))) affectedAssertions.add(op.value.id);
  }
  const stale = new Set<string>();
  // 无来源关联的章节与默契共用完整长引文判定，句末标点不能证明引用关系。
  for (const chapter of chapters) {
    const scoped = !!chapter.sourceAssertionIds?.length && (chapter.perspectiveScope === 'shared' || chapter.perspectiveScope === 'actor');
    if (!chapter.milestoneEventIds.some(id => erasedEvents.has(id))
      && !chapter.sourceAssertionIds?.some(id => affectedAssertions.has(id))
      && (scoped || ![...floors].some(f => f >= chapter.floorStart && f <= chapter.floorEnd))
      && ![chapter.title, chapter.summary, chapter.storyTimeSpan, ...chapter.netStateChanges].some(quoted)) continue;
    stale.add(chapter.id);
    Object.assign(chapter, { status: 'stale', sourceDeltaHash: '', title: '', summary: '', milestoneEventIds: [], netStateChanges: [], keyEntityIds: [] });
    delete chapter.sourceAssertionIds;
    delete chapter.sourceAssertionDigest;
    delete chapter.storyTimeSpan;
    delete chapter.embedding;
  }
  function removeVector(record: VectorRecord) {
    switch (record.kind) {
      case 'event': return claims.has(record.nodeId) || affected.has(record.nodeId);
      case 'span': return spans.has(record.nodeId);
      case 'entity': return invalidVectors.has([record.floorId, record.swipeId, record.nodeId].join(':'));
      case 'chapter': return stale.has(record.nodeId);
    }
  }
  return { changed, dirty, removeVector, floors };
}

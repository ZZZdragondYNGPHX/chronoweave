import type { Assertion, ClaimId, CognitiveSpan, EntityId, Position, Proposition, Revision, RevisionId } from '../../types/cognitive';
import { createEmptyManualOverrides, type EvidenceSpan, type FloorDelta, type GraphEdge,
  type ManualGraphOverrides, type ProjectedGraph, type VectorMetadata } from '../../types/graph';
import { comparePosition } from '../../types/cognitive';
import { hashJson, hashText } from '../hash';
import { replayTimeline } from '../timeline';
import { makeSource, RevisionWriter, type Anchor } from './commitCompiler';
import { predicateScope, statePredicate } from './predicateRegistry';
import { isRestrictedSpan, splitProseIntoSpans } from './spanSplitter';
import { claimScope, type WorldSnapshot } from './worldModel';

// 仅保存无法由原语推导的显示属性。边的端点、有效性和证据均由投影决定。
type EdgeInfo = Omit<GraphEdge, 'id' | 'fromId' | 'toId'>;
interface GraphAssertion extends Assertion { edgeInfo?: EdgeInfo }
interface GraphSpan extends CognitiveSpan { entityIds?: string[]; eventIds?: string[]; embedding?: number[]; embeddingMetadata?: VectorMetadata }
type GraphClaim = Proposition & { embedding?: number[]; embeddingMetadata?: VectorMetadata; locked?: boolean; sequence?: number };

export interface DeltaOptions {
  entityKinds?: ReadonlyMap<string, string>;
  parent?: RevisionId;
  speaker?: string;
  role?: CognitiveSpan['role'];
}

function sequenceOf(record: object, fallback: number) {
  return 'sequence' in record && typeof record.sequence === 'number' && Number.isInteger(record.sequence)
    ? record.sequence : fallback;
}

export function compileDeltaToRevision(delta: FloorDelta, options: DeltaOptions = {}): Revision {
  const { floorId, swipeId, chatId, extractedAt: createdAt } = delta;
  const first = delta.evidenceSpans.find(s => s.floorId === floorId);
  const source = makeSource({ chatId, floorId, swipeId, createdAt, role: options.role ?? first?.role ?? 'assistant',
    rawSpeaker: options.speaker ?? first?.speaker, contentHash: delta.proseHash, mvuHash: delta.mvuHash,
    nextTurnHooks: delta.nextTurnHooks, pairedUserProseHash: delta.pairedUserProseHash || undefined });
  const revision: Revision = { id: 'rev_' + hashJson([source.id, options.parent, delta]), parent: options.parent,
    chatId, sourceId: source.id, createdAt, operations: [{ kind: 'register_source', source }] };
  const writer = new RevisionWriter(revision), ops = revision.operations;
  for (const { name, ...entity } of delta.upsertEntities) {
    ops.push({ kind: 'upsert_entity', entity: { ...entity, canonicalName: name } });
  }
  const groups = new Map<number, EvidenceSpan[]>();
  for (const s of delta.evidenceSpans) {
    if (!groups.has(s.floorId)) groups.set(s.floorId, []);
    groups.get(s.floorId)!.push(s);
  }
  const spans: GraphSpan[] = [];
  for (const [floor, inputs] of groups) {
    const prose = inputs.map(s => s.text).join('');
    const origin = floor === floorId ? source : makeSource({ chatId, floorId: floor, swipeId: inputs[0].swipeId,
      contentHash: hashText(prose), role: inputs[0].role, rawSpeaker: inputs[0].speaker, createdAt });
    if (origin !== source) ops.push({ kind: 'register_source', source: origin });
    const parts = splitProseIntoSpans({ unclosedStrategy: 'paragraph', ...origin, sourceId: origin.id, speakerName: origin.rawSpeaker, prose }).spans;
    let offset = 0, nextSequence = 0;
    for (const input of inputs) {
      const end = offset + input.text.length;
      const matches = parts.filter(s => s.start < end && s.end > offset);
      for (const part of matches) {
        const start = Math.max(offset, part.start), stop = Math.min(end, part.end);
        const span: GraphSpan = { ...part, start, end: stop, text: prose.slice(start, stop),
          id: matches.length === 1 ? input.id : input.id + '_' + part.sequence,
          sequence: sequenceOf(input, nextSequence++), entityIds: input.entityIds, eventIds: input.eventIds,
          perception: { ...part.perception },
          embedding: matches.length === 1 ? input.embedding : undefined,
          ...(matches.length === 1 && input.embeddingMetadata && { embeddingMetadata: input.embeddingMetadata }) };
        spans.push(span);
        ops.push({ kind: 'upsert_span', span });
        for (const id of input.entityIds) {
          const e = delta.upsertEntities.find(x => x.id === id);
          if (!e) continue;
          for (const surface of [e.name, ...e.aliases]) {
            if (!surface || !span.text.includes(surface)) continue;
            ops.push({ kind: 'record_mention', mention: { surface, entityId: id, sourceId: origin.id, spanId: span.id,
              at: { sourceId: origin.id, floorOrder: floor, sequence: span.sequence },
              mentionKind: surface === e.name ? 'canonical' : 'alias' } });
          }
        }
      }
      offset = end;
    }
  }
  const at = (sequence: number): Position => ({ sourceId: source.id, floorOrder: floorId, sequence });
  const anchors = new Map<ClaimId, Anchor>();
  for (const [index, event] of delta.upsertEvents.entries()) {
    const { id, actorIds, atom, targetIds, modality, salience, verbatimQuotes, openLoop,
      causalNotes, sceneTag, mvuDiffNotes, mvuDiscrepancy, retrievalCues } = event;
    const matched = spans.filter(s => s.text.includes(atom) || verbatimQuotes.some(q => q && s.text.includes(q)));
    const linked = spans.filter(s => s.eventIds?.includes(id) || (!s.eventIds?.length && matched.includes(s)));
    const anchor = { at: at(sequenceOf(event, linked[0]?.sequence ?? index)), spans: linked };
    anchors.set(id, anchor);
    const claim: GraphClaim = { id, subject: actorIds[0] ?? targetIds[0] ?? 'ent_' + hashJson([chatId, 'scene']),
      predicate: 'event', value: { kind: 'text', value: atom }, actorIds, targetIds, summary: atom, modality,
      salience, verbatimQuotes, openLoop, causalNotes, sceneTag, mvuDiffNotes, mvuDiscrepancy, retrievalCues,
      embedding: event.embedding, ...(event.embeddingMetadata && { embeddingMetadata: event.embeddingMetadata }), locked: event.locked,
      ...('sequence' in event && { sequence: anchor.at.sequence }) };
    ops.push({ kind: 'upsert_claim', claim });
    writer.assert(id, { kind: 'world' }, anchor);
    for (const actor of actorIds) {
      for (const s of linked) {
        if (s.perception.audience !== 'self') continue;
        if (s.speakerName && !delta.upsertEntities.some(e => e.id === actor && (e.name === s.speakerName || e.aliases.includes(s.speakerName!)))) continue;
        s.perception.recipients = [...new Set([...(s.perception.recipients ?? []), actor])];
      }
      if (linked.every(s => !isRestrictedSpan(s) || s.perception.recipients?.includes(actor))) writer.observe(id, actor, anchor);
      else if (linked.every(s => isRestrictedSpan(s) && s.kind !== 'thought')) writer.observe(id, actor, { at: anchor.at, spans: [] });
    }
  }
  const kinds = new Map(options.entityKinds);
  for (const entity of delta.upsertEntities) kinds.set(entity.id, entity.kind);
  for (const edge of delta.upsertEdges) {
    const { id, fromId, toId, locked: _ignored, ...edgeInfo } = edge;
    const linked = anchors.get(toId);
    const support = linked?.spans ?? spans.filter(s => s.entityIds?.includes(fromId) && s.entityIds?.includes(toId));
    const anchor = { at: at(sequenceOf(edge, linked?.at.sequence ?? support[0]?.sequence ?? 0)), spans: support };
    let assertion: GraphAssertion;
    if (edge.kind === 'KNOWS' || edge.kind === 'MISBELIEVES') {
      if ((!support.length && spans.some(isRestrictedSpan)) ||
        support.some(s => isRestrictedSpan(s) && !s.perception.recipients?.includes(fromId))) continue;
      assertion = writer.observe(toId, fromId, anchor, { id, attitude: edge.kind === 'KNOWS' ? 'accepts' : 'rejects' });
    } else {
      const { predicate, reverse } = edge.kind === 'STATE'
        ? statePredicate(edge.label, kinds.get(fromId), kinds.get(toId))
        : { predicate: edge.kind === 'CONCEALS' ? 'intent_conceal' : 'relation', reverse: false };
      const claim: Proposition = { id: 'cl_' + hashJson([source.id, id]), subject: reverse ? toId : fromId, predicate,
        value: edge.kind === 'STATE' || edge.kind === 'SYNONYM'
          ? { kind: 'entity', id: reverse ? fromId : toId } : { kind: 'text', value: toId },
        qualifiers: { kind: { kind: 'text', value: edge.kind }, label: { kind: 'text', value: edge.label },
          scope: { kind: 'text', value: edge.scope ?? predicateScope(edge.label) } } };
      ops.push({ kind: 'upsert_claim', claim });
      assertion = writer.assert(claim.id, { kind: 'world' }, anchor, { id });
    }
    if (edge.kind === 'STATE') {
      for (const actor of [fromId, toId]) {
        if (kinds.get(actor) !== 'character') continue;
        const witnessed = support.filter((s: GraphSpan) => !isRestrictedSpan(s) && s.entityIds?.includes(actor)
          && delta.upsertEvents.some(e => e.actorIds.includes(actor) && s.eventIds?.includes(e.id)));
        if (witnessed.length) writer.observe(assertion.claim, actor, { ...anchor, spans: witnessed });
      }
    }
    assertion.edgeInfo = edgeInfo;
    if (edge.locked) ops.push({ kind: 'pin', targetKind: 'assertion', id, sourceId: source.id });
    if (edge.invalidAtFloor !== undefined && edge.invalidAtFloor <= floorId) ops.push({ kind: 'retract', id, reason: 'stale' });
  }
  for (const { edgeId } of delta.invalidateEdgeIds) ops.push({ kind: 'retract', id: edgeId, reason: 'correction' });
  for (const r of delta.resolveLoopIds) ops.push({ kind: 'resolve_loop', claimId: r.eventId, status: r.status,
    ...(r.supersededByClaimId && { supersededByClaimId: r.supersededByClaimId }),
    at: { ...at(spans.length), floorOrder: r.resolvedAtFloor } });
  if (delta.timeMark) ops.push({ kind: 'set_time_mark', floorId, swipeId, mark: delta.timeMark });
  return revision;
}

export function edgeFor(a: GraphAssertion, c: Proposition, floorId: number, swipeId: number): GraphEdge | undefined {
  const info = a.edgeInfo && { ...a.edgeInfo };
  if (info) delete info.locked;
  const common = { id: a.id, sequence: a.acquiredAt.sequence, sourceFloor: floorId, sourceSwipeId: swipeId, validFromFloor: floorId, weight: 1 };
  if (a.scope.kind === 'belief') {
    if (!info && (c.predicate !== 'event' || (c.actorIds?.includes(a.scope.holder) && a.scope.attitude === 'accepts')
      || !['accepts', 'rejects'].includes(a.scope.attitude))) return;
    if (!info && a.scope.attitude === 'rejects') return { ...common, kind: 'MISBELIEVES', label: 'MISBELIEVES', fromId: a.scope.holder, toId: c.id };
    return { ...common, kind: 'KNOWS', label: 'KNOWS', ...info, fromId: a.scope.holder, toId: c.id };
  }
  if (a.scope.kind !== 'world' || c.predicate === 'event') return;
  const toId = c.value.kind === 'entity' ? c.value.id : String(c.value.value);
  const qualifier = c.qualifiers?.kind;
  const relation = qualifier?.kind === 'text' ? qualifier.value : undefined;
  const kind = c.predicate === 'intent_conceal' ? 'CONCEALS'
    : relation === 'CAUSES' || relation === 'ENABLES' || relation === 'CONTRADICTS' || relation === 'FULFILLS'
      || relation === 'UNAWARE_OF' || relation === 'SYNONYM' ? relation : 'STATE';
  const label = c.qualifiers?.label;
  const scope = claimScope(c);
  return { ...common, kind, label: label?.kind === 'text' ? label.value : c.predicate, ...info,
    ...(kind === 'STATE' && scope !== 'default' && { scope }), fromId: c.subject, toId };
}

export function projectGraphFromWorld(world: WorldSnapshot, baseOverrides: ManualGraphOverrides = createEmptyManualOverrides()): ProjectedGraph {
  const graph: ProjectedGraph = { chatId: world.chatId, activeFloorSwipes: [...world.activeFloorSwipes],
    entities: new Map(), events: new Map(), edges: new Map(), spans: new Map(), floorDeltaStatus: new Map(world.floorDeltaStatus),
    floorActiveEntityIds: new Map(), floorProseHashes: new Map(), manualOverrides: structuredClone(baseOverrides) };
  const timeline = new Map<string, FloorDelta>();
  for (const s of world.sources.values()) {
    if (s.nextTurnHooks?.activeEntityIds.length) graph.floorActiveEntityIds!.set(s.floorId,
      [...new Set(s.nextTurnHooks.activeEntityIds.map(id => world.mergedEntities.get(id) ?? id))].filter(id => world.entities.has(id)));
    graph.floorProseHashes!.set(s.floorId, s.contentHash);
    if (world.entityOnlyFloors.has(s.floorId)) continue;
    timeline.set(s.floorId + ':' + s.swipeId, { chatId: world.chatId, key: s.id, floorId: s.floorId, swipeId: s.swipeId,
      inputHash: '', proseHash: s.contentHash, mvuHash: s.mvuHash ?? '', extractedAt: s.createdAt, status: 'ok',
      upsertEntities: [], upsertEvents: [], upsertEdges: [], invalidateEdgeIds: [], resolveLoopIds: [], evidenceSpans: [],
      timeMark: world.timeMarks.get(s.floorId) ?? undefined });
  }
  graph.timeline = replayTimeline(graph.activeFloorSwipes, timeline, new Set(), new Set(), Object.fromEntries(
    graph.activeFloorSwipes.filter(p => world.manualTimeMarks.has(p.floorId))
      .map(p => [p.floorId + ':' + p.swipeId, world.manualTimeMarks.get(p.floorId)!])));
  for (const { canonicalName: name, ...e } of world.entities.values()) {
    graph.entities.set(e.id, { ...e, name, ...(world.pins.has(e.id) && { locked: true }) });
  }
  const eventIds = new Map<string, Set<string>>(), entityIds = new Map<string, Set<EntityId>>();
  for (const m of world.mentions) {
    if (!entityIds.has(m.spanId)) entityIds.set(m.spanId, new Set());
    entityIds.get(m.spanId)!.add(m.entityId);
  }
  // 同一托词的接收者可以改判，发言楼层与原文证据始终取最初的发言。
  const statements = new Map<ClaimId, Assertion>();
  for (const a of world.assertionHistory.values()) {
    if (a.scope.kind !== 'belief' || world.claims.get(a.claim)?.modality !== 'CLAIM') continue;
    const first = statements.get(a.claim);
    if (!first || comparePosition(a.acquiredAt, first.acquiredAt) < 0) statements.set(a.claim, a);
  }
  for (const a of world.assertions.values()) {
    const c: GraphClaim = world.claims.get(a.claim)!, origin = world.sources.get(a.acquiredAt.sourceId);
    if (!origin) continue;
    const { floorId, swipeId } = world.revisionOrigins.get(a.recordedIn) ?? origin;
    const pinned = world.pins.has(a.id) || world.pins.has(c.id);
    if (c.predicate === 'event' && (a.scope.kind === 'world' ||
      (c.modality !== 'FACT' && !graph.events.has(c.id) && a.scope.kind === 'belief'))) {
      const first = a.scope.kind === 'world' ? a : statements.get(c.id) ?? a;
      const source = world.revisionOrigins.get(first.recordedIn) ?? world.sources.get(first.acquiredAt.sourceId)!;
      graph.events.set(c.id, { id: c.id, floorId: source.floorId, swipeId: source.swipeId, atom: c.summary ?? (c.value.kind === 'text' ? c.value.value : ''),
        actorIds: c.actorIds ?? [c.subject], targetIds: c.targetIds ?? [], salience: c.salience ?? 0.5,
        modality: c.modality ?? 'FACT', verbatimQuotes: c.verbatimQuotes ?? [], sceneTag: c.sceneTag, causalNotes: c.causalNotes,
        retrievalCues: c.retrievalCues, openLoop: c.openLoop, mvuDiffNotes: c.mvuDiffNotes, mvuDiscrepancy: c.mvuDiscrepancy,
        ...(c.embedding && { embedding: c.embedding }), ...(c.embeddingMetadata && { embeddingMetadata: c.embeddingMetadata }),
        ...(pinned || c.locked !== undefined ? { locked: pinned || c.locked } : {}), sequence: first.acquiredAt.sequence });
      for (const id of first.evidence) {
        if (!eventIds.has(id)) eventIds.set(id, new Set());
        eventIds.get(id)!.add(c.id);
      }
    }
    const edge = edgeFor(a, c, floorId, swipeId);
    if (edge) graph.edges.set(edge.id, { ...edge, ...(world.pins.has(a.id) && { locked: true }) });
  }
  // 历史认知边只能保留在有效区间内。
  for (const a of world.assertionHistory.values() as Iterable<GraphAssertion>) {
    if (!a.edgeInfo || a.scope.kind !== 'belief' || graph.edges.has(a.id) || world.retractions.has(a.id)) continue;
    const origin = world.sources.get(a.acquiredAt.sourceId);
    const edge = origin && edgeFor(a, world.claims.get(a.claim)!, origin.floorId, origin.swipeId);
    if (!edge) continue;
    const cutoff = world.amnesiaCutoffs.get(a.scope.holder)?.get(a.claim);
    // MISBELIEVES 的显式失效仍由生效区间内的知情裁决决定。
    const until = cutoff && comparePosition(a.acquiredAt, cutoff) <= 0 ? cutoff
      : edge.kind === 'KNOWS' ? world.supersededAt.get(a.id) : undefined;
    if (until) edge.invalidAtFloor = Math.min(edge.invalidAtFloor ?? Infinity, until.floorOrder);
    if (world.pins.has(a.id)) edge.locked = true;
    graph.edges.set(a.id, edge);
  }
  for (const [id, op] of world.retractions) {
    if (op.reason !== 'correction' && op.reason !== 'stale') continue;
    const a = world.assertionHistory.get(id);
    const origin = a && world.sources.get(a.acquiredAt.sourceId);
    if (!a || !origin) continue;
    const edge = edgeFor(a, world.claims.get(a.claim)!, origin.floorId, origin.swipeId);
    if (edge) graph.edges.set(id, { ...edge, ...(world.pins.has(id) && { locked: true }), invalidAtFloor: world.retractedAt.get(id) });
  }
  for (const span of world.spans.values() as Iterable<GraphSpan>) {
    if (world.suppressedSpanIds.has(span.id) || span.role === 'system') continue;
    graph.spans.set(span.id, { id: span.id, floorId: span.floorId, swipeId: span.swipeId, role: span.role,
      sequence: span.sequence, speaker: span.speakerName ?? '', text: span.text, ...(span.embedding && { embedding: span.embedding }),
      ...(span.embeddingMetadata && { embeddingMetadata: span.embeddingMetadata }),
      entityIds: [...(entityIds.get(span.id) ?? span.entityIds ?? [])], eventIds: span.eventIds?.filter(id => world.retractions.get(id)?.targetKind !== 'claim')
        ?? [...(eventIds.get(span.id) ?? [])] });
  }
  return { ...structuredClone(graph), world };
}

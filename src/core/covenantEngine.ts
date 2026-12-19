import {
  createEmptyManualCovenantOverrides, type ActiveCovenantOpportunity, type ContinuityAlert, type CovenantDeltaUpdate,
  type CovenantDraftInput, type CovenantHistoryEntry, type CovenantOriginatorAwareness, type CovenantParticipantKnowledge, type CovenantRecord,
  type ManualCovenantOverrides, type ProjectedCovenantState, type StageDeliveryRecord,
} from '../types/covenant';
import type { EntityNode, EventNode, FloorDelta, GraphEdge, ManualGraphOverrides, ProjectedGraph } from '../types/graph';
import type { RecallPerspective } from '../types/recall';
import type { SimulationSource } from '../types/simulation';
import { tokenize } from './bm25';
import { isRestrictedSpan, projectActorView, type ActorWorldView } from './cognitive';
import { filterByPerspective } from './epistemic';
import { matchesProseHashes } from './proseValidity';
import { hasHiddenPair, isFloorDeltaValid } from './ledger';
import { normalizeForIndex } from './tokenizer';

export function orderCovenantUpdates(updates: readonly CovenantDeltaUpdate[], events: readonly EventNode[]) {
  const positions = new Map(events.map((event, index) => [event.id, event.sequence ?? index]));
  // A legacy floor with no events only has floor-level knowledge. Retain its
  // update order and apply that knowledge at the end of the floor.
  return updates.map((update, order) => ({ update, order,
    sequence: positions.get(update.evidenceEventId ?? '') ?? (events.length ? order : Infinity),
  })).sort((a, b) => a.sequence - b.sequence || a.order - b.order);
}

/** 同一楼层新建默契的 origin 只有在证据事件早于回应时才构成授权。 */
export function isParticipantAuthorizedAtSequence(
  participant: CovenantParticipantKnowledge | undefined,
  floorId: number,
  sequence: number,
  floorEvents: readonly EventNode[],
): boolean {
  if (!participant || !knowsCovenantMeaning(participant.status)) return false;
  if (participant.acquiredAtFloor < floorId) return true;
  if (participant.acquiredAtFloor > floorId) return false;
  if (participant.status !== 'originator' || !participant.sourceEventId) return true;
  const index = floorEvents.findIndex(event => event.id === participant.sourceEventId);
  if (index < 0) return true;
  const originSeq = floorEvents[index].sequence ?? index;
  return originSeq < sequence;
}

export function matchesBranchSourcePath(
  path: readonly SimulationSource[] | undefined,
  activeSwipeMap: ReadonlyMap<number, number>,
  activeProseHashes?: ReadonlyMap<number, string>,
): boolean {
  return !path || path.every(({ floorId, swipeId, proseHash }) => {
    const activeHash = activeProseHashes?.get(floorId);
    return activeSwipeMap.get(floorId) === swipeId && (!proseHash || activeHash === undefined || activeHash === proseHash);
  });
}

/** 兄弟分支上的既有裁决也必须保留，不能用更短的路径覆盖它。 */
export function alertsWithDescendantDecisions(ids: ReadonlySet<string>, alerts: ReadonlyMap<string, ContinuityAlert>,
  overrides: ManualCovenantOverrides, manual: ManualGraphOverrides) {
  const result = new Set<string>();
  for (const history of [overrides.alertResolutions, manual.alertKnowledgeGrants ?? [], manual.alertGuessBeliefs ?? []]) {
    for (const { alertId, sourcePath } of history) {
      if (!ids.has(alertId) || result.has(alertId)) continue;
      const alert = alerts.get(alertId);
      if (alert && sourcePath.some(step => step.floorId > alert.floorId)) result.add(alertId);
    }
  }
  return result;
}

export function buildCovenantDraftFromEvent(event: EventNode, graph: ProjectedGraph): CovenantDraftInput {
  const characters = (ids: string[]) => ids.filter(id => graph.entities.get(id)?.kind === 'character');
  const actors = characters(event.actorIds);
  const participants = [...new Set([...actors, ...characters(event.targetIds)])];
  const quotes = event.verbatimQuotes.filter(text => text.trim());
  const sceneCues = [...new Set([event.sceneTag, ...(event.retrievalCues?.implicitCues ?? []),
    ...(event.retrievalCues?.concepts ?? [])].filter((text): text is string => !!text?.trim()))];
  return {
    id: `covenant::${event.id}`, kind: 'secret_signal', title: (event.openLoop?.description || event.atom).slice(0, 32),
    signal: quotes[0] || event.atom, meaning: event.causalNotes || event.atom,
    expectedResponse: quotes[1] || event.openLoop?.description || '按约定回应',
    triggerContext: event.openLoop?.triggerCondition || event.retrievalCues?.contextHint || event.sceneTag || event.atom,
    sceneCues, initiatorIds: actors.length ? actors : participants.slice(0, 1), participantIds: participants,
    sourceEventId: event.id, originQuote: quotes[0] || event.atom,
  };
}

export function createCovenantRecord(draft: CovenantDraftInput, sourcePath: SimulationSource[], createdAt: number): CovenantRecord {
  const { participantIds, sourceEventId, ...fields } = structuredClone(draft);
  const source = sourcePath.at(-1);
  const participants = [...new Set([...participantIds, ...fields.initiatorIds])].map(entityId => ({
    entityId, status: 'originator' as const, acquiredAtFloor: source?.floorId ?? 0, acquiredAtSwipeId: source?.swipeId,
    sourceEventId, sourcePath,
  }));
  return {
    ...fields, sceneCues: fields.sceneCues ?? [], participants, history: [], lifecycle: 'dormant',
    source, sourcePath, sourceEventIds: sourceEventId ? [sourceEventId] : [],
    allowProactiveInitiation: fields.allowProactiveInitiation ?? true, cooldownFloors: fields.cooldownFloors ?? 3,
    createdAt, updatedAt: createdAt,
  };
}

export function isParticipantVisibleToAudience(record: CovenantRecord, person: CovenantParticipantKnowledge,
  viewers: readonly string[], canSeeEvent: (id: string) => boolean, throughFloor: number) {
  if (person.acquiredAtFloor > throughFloor) return false;
  if (person.status === 'originator') return true;
  // An observed revocation is direct evidence of participation even after the
  // former originator's knowledge status has been replaced.
  if (person.status === 'revoked' && person.sourceEventId && canSeeEvent(person.sourceEventId)
    && record.history.some(h => h.outcome === 'revoked' && h.floorId === person.acquiredAtFloor
      && h.evidenceEventId === person.sourceEventId && (h.responderId ?? h.actorId) === person.entityId)) return true;
  const others = viewers.filter(v => v !== person.entityId);
  if (!others.length) return true;
  for (const viewer of others) {
    if (!record.participants.some(p => p.entityId === viewer && p.status === 'originator')) continue;
    const awareness = record.originatorAwareness?.filter(row => row.originatorId === viewer
      && row.thirdPartyId === person.entityId && row.floorId <= throughFloor).sort((a, b) => b.floorId - a.floorId)[0];
    if (!awareness || awareness.awareness === 'unaware' || awareness.evidenceEventId && !canSeeEvent(awareness.evidenceEventId)) return false;
  }
  const independent = (id?: string) => !!id && !record.sourceEventIds.includes(id) && canSeeEvent(id);
  return independent(person.sourceEventId) || record.history.some(h => h.floorId <= throughFloor
    && (h.actorId === person.entityId || h.responderId === person.entityId) && independent(h.evidenceEventId));
}

function upsertParticipant(record: CovenantRecord, participant: CovenantParticipantKnowledge) {
  const index = record.participants.findIndex(item => item.entityId === participant.entityId);
  if (index < 0) record.participants.push(participant);
  else record.participants[index] = participant;
}

export function canRelearnCovenant(participant: CovenantParticipantKnowledge | undefined, evidence?: EventNode): boolean {
  if (participant?.status !== 'revoked') return true;
  const revokedAt = Math.max(participant.acquiredAtFloor, participant.sourcePath?.at(-1)?.floorId ?? -1);
  return !!evidence && evidence.floorId > revokedAt;
}

export function witnessedOffer(record: CovenantRecord, canSeeEvent: (id: string) => boolean) {
  const offer = record.pendingOffer;
  return !!offer && record.history.some(entry => entry.outcome === 'initiated' && entry.floorId === offer.offeredAtFloor
    && entry.actorId === offer.offeredByEntityId && entry.evidenceEventId && canSeeEvent(entry.evidenceEventId));
}

export function independentlyLearned(record: CovenantRecord, person: CovenantParticipantKnowledge, canSeeEvent: (id: string) => boolean) {
  return person.status === 'learned' && (!person.sourceEventId
    || !record.sourceEventIds.includes(person.sourceEventId) && canSeeEvent(person.sourceEventId));
}

export function knowsCovenantMeaning(status?: CovenantParticipantKnowledge['status']) {
  return status === 'originator' || status === 'learned';
}

export function outcomeKnowledge({ outcome, newKnowledgeStatus }: Pick<CovenantDeltaUpdate, 'outcome' | 'newKnowledgeStatus'>,
  prior?: CovenantParticipantKnowledge) {
  // 看到动作不会揭示含义、撤回既有理解或解除遗忘限制。
  if (outcome === 'observed_signal' || newKnowledgeStatus === 'observed_signal') {
    return prior ? undefined : 'observed_signal';
  }
  const status = newKnowledgeStatus ?? (outcome === 'learned' || outcome === 'revoked' ? outcome : undefined);
  return status === 'learned' && prior?.status === 'originator' ? undefined : status;
}

const OFFER_LIFETIME = 2;
export function offerExpired(offer: NonNullable<CovenantRecord['pendingOffer']>, floor: number) {
  return floor - offer.offeredAtFloor > offer.expiresAfterFloors;
}

function startOffer(record: CovenantRecord, offeredByEntityId: string, floorId: number, swipeId: number,
  sourcePath?: SimulationSource[], signalText = record.signal, expiresAfterFloors = OFFER_LIFETIME) {
  record.lifecycle = 'awaiting_response';
  delete record.manualClosureFloor;
  record.lastTriggeredFloor = floorId;
  record.pendingOffer = { offeredAtFloor: floorId, offeredAtSwipeId: swipeId, offeredByEntityId,
    signalText, expiresAfterFloors, sourcePath };
}

function endsOffer(outcome: CovenantHistoryEntry['outcome']) {
  return outcome === 'answered' || outcome === 'intercepted' || outcome === 'missed' || outcome === 'refused' || outcome === 'revoked';
}

function applyOfferOutcome(record: CovenantRecord, entry: CovenantHistoryEntry, expiresAfterFloors?: number) {
  const { outcome, actorId, floorId, swipeId, sourcePath } = entry;
  if (outcome === 'initiated') {
    const actor = actorId ?? record.initiatorIds[0];
    if (actor) startOffer(record, actor, floorId, swipeId, sourcePath, entry.signalText || record.signal, expiresAfterFloors);
  } else if (endsOffer(outcome)) {
    record.lifecycle = outcome === 'refused' ? 'missed' : outcome === 'revoked' ? 'armed' : outcome;
    delete record.manualClosureFloor;
    delete record.pendingOffer;
  }
}

function recordOutcome(record: CovenantRecord, entry: CovenantHistoryEntry, update?: CovenantDeltaUpdate) {
  if (record.history.some(item => item.id === entry.id)) return;
  const { outcome, floorId, swipeId, sourcePath, actorId, responderId } = entry;
  const entityId = responderId?.trim() || actorId?.trim();
  if (!entityId && ['answered', 'intercepted', 'observed_signal', 'learned', 'revoked'].includes(outcome)) return;
  const prior = record.participants.find(item => item.entityId === entityId);
  if (outcome === 'initiated' && record.participants.some(p => p.entityId === actorId && p.status === 'observed_signal')) return;
  if (outcome === 'modified') entry.signalBefore = record.signal;
  if (outcome === 'initiated' && update?.signalText) entry.signalText = update.signalText;
  record.history.push(entry);
  // A subsequent transition on the same floor supersedes the earlier patch.
  if (record.manualLifecycle?.floorId === floorId && (outcome === 'initiated' || endsOffer(outcome))) delete record.manualLifecycle;
  record.updatedAt = Math.max(record.updatedAt, entry.createdAt);
  const status = outcomeKnowledge(update ?? entry, prior);
  if (entityId && status) {
    upsertParticipant(record, { entityId, status, acquiredAtFloor: floorId, acquiredAtSwipeId: swipeId,
      sourceEventId: entry.evidenceEventId, detail: entry.note, sourcePath });
  }
  applyOfferOutcome(record, entry);
  if (outcome === 'modified' && update?.signalText) record.signal = update.signalText;
}

export function contradictedEvent(edge: GraphEdge, events: ReadonlyMap<string, EventNode>) {
  if (edge.kind !== 'CONTRADICTS') return;
  const from = events.get(edge.fromId), to = events.get(edge.toId);
  if (from?.modality === 'FACT' && to && from.floorId >= to.floorId) return to.id;
  if (to?.modality === 'FACT' && from && to.floorId > from.floorId) return from.id;
}

// Keep only dependency IDs. A filtered graph alone cannot distinguish an unseen
// contradiction from a legacy manual closure with no manualClosureFloor.
export function covenantBreakEvidence(graph: ProjectedGraph) {
  const ids = new Set<string>();
  const floor = graph.activeFloorSwipes.at(-1)?.floorId ?? -1;
  for (const edge of graph.edges.values()) {
    if (edge.kind === 'STATE' && edge.invalidAtFloor !== undefined && edge.invalidAtFloor <= floor) ids.add(edge.id);
    if (edge.kind !== 'CONTRADICTS' || edge.validFromFloor > floor || edge.invalidAtFloor !== undefined) continue;
    const id = contradictedEvent(edge, graph.events);
    if (id) ids.add(id);
  }
  return ids;
}

/** Project wording in ledger order. Only reconstruct offer state when the audience missed a transition. */
export function replayCovenantHistory(record: CovenantRecord, through: number,
  witnessed: (entry: CovenantHistoryEntry) => boolean, hiddenClosure: boolean, visibleFloor?: (floorId: number) => boolean) {
  const { history, pendingOffer, lastTriggeredFloor, updatedAt, lifecycle, manualClosureFloor, manualLifecycle, source, sourcePath, ...base } = record;
  const revisions = history.filter(entry => entry.outcome === 'modified');
  const initial = revisions.length ? revisions[0].signalBefore : record.signal;
  const result: CovenantRecord = { ...base, signal: initial ?? '', history: [], updatedAt: record.createdAt, lifecycle };
  const transitions: Array<{ entry: CovenantHistoryEntry; expiresAfterFloors?: number }> = [];
  const hiddenManual = manualLifecycle && (manualLifecycle.floorId > through || visibleFloor?.(manualLifecycle.floorId) === false);
  let revision = 0, hiddenTransition = false;
  for (const entry of history) {
    if (entry.outcome === 'modified') revision++;
    const actualSignal = revision < revisions.length ? revisions[revision].signalBefore : record.signal;
    if (entry.floorId > through || !witnessed(entry)) {
      // An older snapshot may contain a changed phrase without an ordered
      // modification. There is no evidence for publishing that version.
      if (entry.outcome !== 'modified' && entry.signalBefore && entry.signalBefore !== actualSignal) return;
      if (entry.outcome === 'initiated' || endsOffer(entry.outcome)) hiddenTransition = true;
      continue;
    }
    const { sourcePath, ...visible } = entry;
    result.updatedAt = Math.max(result.updatedAt, entry.createdAt);
    if (entry.outcome === 'modified') {
      visible.signalBefore = result.signal || undefined;
      result.signal = actualSignal ?? '';
    }
    result.history.push(visible);
    if (entry.outcome === 'initiated') {
      // A later witnessed initiation supersedes earlier hidden outcomes, even on the same floor.
      hiddenTransition = !entry.signalText && actualSignal !== result.signal;
      if (hiddenTransition) continue;
      const offer = pendingOffer?.offeredAtFloor === entry.floorId && pendingOffer.offeredAtSwipeId === entry.swipeId
        && pendingOffer.offeredByEntityId === (entry.actorId ?? record.initiatorIds[0]) ? pendingOffer : undefined;
      transitions.push({ entry: { ...visible, signalText: entry.signalText || offer?.signalText || result.signal },
        expiresAfterFloors: offer?.expiresAfterFloors });
    } else if (endsOffer(entry.outcome)) transitions.push({ entry: visible });
  }
  if (!result.signal) return;
  if (!hiddenClosure && !hiddenTransition && !hiddenManual) {
    // Manual changes need not append an outcome. Preserve the snapshot, omitting branch metadata.
    if (lastTriggeredFloor !== undefined) result.lastTriggeredFloor = lastTriggeredFloor;
    if (pendingOffer) {
      const { sourcePath, ...offer } = pendingOffer;
      result.pendingOffer = offer;
    }
    return result;
  }
  result.lifecycle = (!hiddenManual && lifecycle === 'armed') || lastTriggeredFloor !== undefined ? 'armed' : 'dormant';
  for (const { entry, expiresAfterFloors } of transitions) applyOfferOutcome(result, entry, expiresAfterFloors);
  if (manualLifecycle && !hiddenManual && manualLifecycle.lifecycle !== 'awaiting_response'
    && (result.history.at(-1)?.floorId ?? -1) <= manualLifecycle.floorId) {
    result.lifecycle = manualLifecycle.lifecycle;
    delete result.pendingOffer;
  }
  if (!record.locked && result.pendingOffer && offerExpired(result.pendingOffer, through)) {
    result.lifecycle = 'missed';
    delete result.pendingOffer;
  }
  return result;
}

export interface CovenantProjectionInput {
  chatId?: string;
  activeFloorSwipes?: SimulationSource[];
  activeProseHashes?: ReadonlyMap<number, string>;
  /** Re-extraction can see later decisions about earlier alerts, but never later story events. */
  alertResolutionPath?: readonly SimulationSource[];
  hiddenFloorIds?: ReadonlySet<number>;
  pairedUserHash?: (floorId: number) => string | undefined;
  deltas: FloorDelta[];
  graph: ProjectedGraph;
  manualOverrides?: ManualCovenantOverrides;
}

export function projectCovenants(input: CovenantProjectionInput): ProjectedCovenantState {
  const { graph, chatId = graph.chatId } = input;
  const activeFloorSwipes: SimulationSource[] = input.activeFloorSwipes ?? graph.activeFloorSwipes;
  const active = new Map(activeFloorSwipes.map(source => [source.floorId, source.swipeId]));
  const newest = new Map<number, FloorDelta>();
  for (const delta of input.deltas) {
    if (delta.chatId !== chatId || active.get(delta.floorId) !== delta.swipeId) continue;
    if ((newest.get(delta.floorId)?.extractedAt ?? -Infinity) <= delta.extractedAt) newest.set(delta.floorId, delta);
  }
  const hashes = new Map<number, string>();
  const paths = [...activeFloorSwipes].sort((a, b) => a.floorId - b.floorId).map(({ floorId, swipeId, proseHash }) => {
    const hash = input.activeProseHashes?.get(floorId) ?? proseHash ?? graph.floorProseHashes?.get(floorId) ?? newest.get(floorId)?.proseHash;
    if (hash !== undefined) hashes.set(floorId, hash);
    return { floorId, swipeId, ...(hash ? { proseHash: hash } : {}) };
  });
  const matches = (path?: SimulationSource[]) => matchesBranchSourcePath(path, active, hashes);
  const unavailable = new Set(input.hiddenFloorIds);
  for (const delta of newest.values()) {
    const userFloor = delta.floorId - 1;
    const paired = input.pairedUserHash ? input.pairedUserHash(userFloor) : delta.pairedUserProseHash;
    if (hasHiddenPair(delta, input.hiddenFloorIds) || (delta.pairedUserProseHash && !active.has(userFloor))
      || graph.floorDeltaStatus.get(delta.floorId) === 'stale_edit'
      || !matchesProseHashes(delta, hashes.get(delta.floorId), paired)) unavailable.add(delta.floorId);
  }
  // The generation graph has already omitted hidden events. Resolve their IDs against the active Delta.
  const hiddenEvents = new Set<string>();
  for (const floorId of unavailable) {
    for (const event of newest.get(floorId)?.upsertEvents ?? []) hiddenEvents.add(event.id);
  }
  const erasedFloors = new Set([...graph.world?.erasedSourceIds ?? []].map(id => graph.world?.sources.get(id)?.floorId));
  const liveEvent = (id: string) => {
    const event = graph.events.get(id);
    return !!event && !hiddenEvents.has(id) && !graph.world?.retractions.has(id) && !erasedFloors.has(event.floorId);
  };
  const visibleSource = (record: CovenantRecord) => {
    const source = record.source ?? record.sourcePath?.at(-1);
    return (!source || (!unavailable.has(source.floorId) && matches([source])))
      && record.sourceEventIds.every(liveEvent) && (!source || !erasedFloors.has(source.floorId))
      && !record.history.some(entry => unavailable.has(entry.floorId))
      && (!record.pendingOffer || !unavailable.has(record.pendingOffer.offeredAtFloor));
  };
  const validFloor = (floorId: number) => {
    if (unavailable.has(floorId)) return false;
    const delta = newest.get(floorId);
    return !delta || (isFloorDeltaValid(delta) && delta.proseHash === hashes.get(floorId));
  };
  const latestFloor = paths.at(-1)?.floorId ?? -1;
  const manualOverrides = input.manualOverrides ? structuredClone(input.manualOverrides) : createEmptyManualCovenantOverrides();
  const covenants = new Map<string, CovenantRecord>(), alerts = new Map<string, ContinuityAlert>();
  const knowledge = new Map<string, GraphEdge[]>(), contradicted = new Set<string>();
  const validEdge = (edge: GraphEdge) => edge.invalidAtFloor === undefined && edge.validFromFloor <= latestFloor
    && active.get(edge.sourceFloor) === edge.sourceSwipeId && validFloor(edge.sourceFloor);
  for (const edge of graph.edges.values()) {
    if (!validEdge(edge)) continue;
    if (edge.kind === 'KNOWS') {
      const edges = knowledge.get(edge.toId) ?? [];
      edges.push(edge);
      knowledge.set(edge.toId, edges);
    } else if (edge.kind === 'CONTRADICTS') {
      const id = contradictedEvent(edge, graph.events);
      if (id) contradicted.add(id);
    }
  }
  const syncKnowledge = (record: CovenantRecord, throughFloor: number, sequence = Infinity) => {
    if (record.locked || record.vetoed) return;
    for (const sourceEventId of record.sourceEventIds) {
      for (const edge of knowledge.get(sourceEventId) ?? []) {
        if (Math.max(edge.validFromFloor, edge.sourceFloor) > throughFloor) continue;
        if (edge.sourceFloor === throughFloor && (edge.sequence ?? Number.MAX_SAFE_INTEGER) >= sequence) continue;
        if (record.participants.some(item => item.entityId === edge.fromId)) continue;
        // 仅当同楼不晚于该 KNOWS 边的显式目击记录存在时，才以仅见信号优先；更晚的目击不得倒推屏蔽先前合法获知。
        const edgeFloorDelta = newest.get(edge.sourceFloor);
        const edgeSeq = edge.sequence ?? Infinity;
        if (edgeFloorDelta && orderCovenantUpdates(edgeFloorDelta.covenantUpdates ?? [], edgeFloorDelta.upsertEvents).some(({ update, sequence: updateSeq }) =>
          update.covenantId === record.id && (update.responderId || update.actorId) === edge.fromId
          && outcomeKnowledge(update) === 'observed_signal' && updateSeq <= edgeSeq)) continue;
        upsertParticipant(record, {
          entityId: edge.fromId, status: 'learned', acquiredAtFloor: edge.validFromFloor,
          acquiredAtSwipeId: edge.sourceSwipeId, sourceEventId, sourcePath: paths.filter(path => path.floorId <= edge.sourceFloor),
        });
      }
    }
  };

  const expireOffer = (record: CovenantRecord, throughFloor: number, index: number) => {
    const offer = record.pendingOffer;
    if (record.locked || record.vetoed || !offer || !offerExpired(offer, throughFloor)) return;
    const { floorId, swipeId } = paths[index];
    recordOutcome(record, {
      id: `missed::${record.id}::${offer.offeredAtFloor}::${offer.offeredAtSwipeId}::${floorId}::${swipeId}`,
      floorId, swipeId, outcome: 'missed', actorId: offer.offeredByEntityId, note: `「${offer.signalText}」未在约定时间内获得回应`,
      createdAt: newest.get(floorId)?.extractedAt ?? record.updatedAt, sourcePath: paths.slice(0, index + 1),
    });
  };

  // Manual creations must be available to later floors. Keep one write order across all operation kinds.
  const operations = [
    ...manualOverrides.creations, ...manualOverrides.patches, ...manualOverrides.locks, ...manualOverrides.vetoes,
    ...manualOverrides.participantUpdates, ...manualOverrides.outcomeOverrides,
    ...manualOverrides.deletions.map(op => ({ ...op, deleted: true })),
  ].filter(op => matches(op.sourcePath)).sort((a, b) => a.createdAt - b.createdAt).map(op => ({
    op, floorId: op.sourcePath?.length ? op.sourcePath.reduce((last, source) => Math.max(last, source.floorId), -1)
      : 'participants' in op ? op.source?.floorId ?? -1 : latestFloor,
  }));
  const deleted = new Set<string>();
  let cursor = 0;
  const applyThrough = (floor: number) => {
    while (cursor < operations.length) {
      const { op, floorId } = operations[cursor];
      if (floorId > floor) break;
      cursor++;
      if ('participants' in op) {
        if (visibleSource(op)) {
          deleted.delete(op.id);
          covenants.set(op.id, structuredClone(op));
        }
        continue;
      }
      const id = 'covenantId' in op ? op.covenantId : op.id;
      if ('deleted' in op) {
        deleted.add(id);
        covenants.delete(id);
        continue;
      }
      if ('locked' in op && op.locked && op.snapshot) {
        if (deleted.has(id) || !matches(op.snapshot.sourcePath) || !visibleSource(op.snapshot)) continue;
        const previous = covenants.get(id);
        const snap = structuredClone(op.snapshot);
        if (!snap.manualLifecycle && previous?.manualLifecycle?.lifecycle === snap.lifecycle) {
          snap.manualLifecycle = structuredClone(previous.manualLifecycle);
        }
        if (snap.manualClosureFloor === undefined && previous?.manualClosureFloor !== undefined
          && (snap.lifecycle === 'retired' || snap.lifecycle === 'broken')) {
          snap.manualClosureFloor = previous.manualClosureFloor;
        }
        // A re-extraction may have removed the draft or changed optional fields.
        covenants.set(id, { ...snap, id, locked: true, updatedAt: op.createdAt });
        continue;
      }
      const record = covenants.get(id);
      if (!record) continue;
      if ('patch' in op) {
        const { id: _id, source: _source, sourcePath: _path, createdAt: _created, ...fields } = structuredClone(op.patch);
        Object.assign(record, fields);
        if (fields.pendingOffer && op.relatedOutcomeId) {
          const initiation = record.history.find(entry => entry.id === op.relatedOutcomeId && entry.outcome === 'initiated');
          if (initiation) initiation.signalText = fields.pendingOffer.signalText;
        }
        if (fields.lifecycle) {
          record.manualLifecycle = { lifecycle: fields.lifecycle, floorId };
          if (fields.lifecycle !== 'awaiting_response') delete record.pendingOffer;
          if (fields.lifecycle === 'retired' || fields.lifecycle === 'broken') record.manualClosureFloor = floorId;
          else delete record.manualClosureFloor;
        }
        if (record.lifecycle === 'awaiting_response' && !record.pendingOffer) {
          const eligible = record.participants.filter(person => person.entityId.trim() && person.acquiredAtFloor <= floorId
            && knowsCovenantMeaning(person.status));
          const actor = record.initiatorIds.find(id => eligible.some(person => person.entityId === id)) ?? eligible[0]?.entityId;
          const swipeId = active.get(floorId);
          if (actor && swipeId !== undefined) startOffer(record, actor, floorId, swipeId, op.sourcePath);
          else record.lifecycle = 'dormant';
        }
      } else if ('locked' in op) {
        record.locked = op.locked;
      } else if ('vetoed' in op) {
        record.vetoed = op.vetoed;
      } else if ('participant' in op) {
        if (matches(op.participant.sourcePath)) upsertParticipant(record, { ...op.participant, sourcePath: op.sourcePath });
      } else if ('entry' in op) {
        if (matches(op.entry.sourcePath)) recordOutcome(record, { ...op.entry, sourcePath: op.sourcePath, createdAt: op.createdAt });
      }
      record.updatedAt = op.createdAt;
    }
  };
  applyThrough(-1);
  for (const [index, source] of paths.entries()) {
    const { floorId, swipeId } = source;
    const delta = newest.get(floorId);
    if (delta && validFloor(floorId)) {
      for (const draft of delta.upsertCovenants ?? []) {
        const prior = covenants.get(draft.id);
        if (deleted.has(draft.id) || prior?.locked || prior?.vetoed) continue;
        if (draft.sourceEventId && hiddenEvents.has(draft.sourceEventId)) continue;
        if (draft.sourceEventId && !graph.events.has(draft.sourceEventId)
          && (!delta.upsertEvents.some(event => event.id === draft.sourceEventId && event.floorId === floorId)
            || graph.world?.retractions.has(draft.sourceEventId))) continue;
        const record = createCovenantRecord(draft, paths.slice(0, index + 1), delta.extractedAt);
        if (!prior) covenants.set(record.id, record);
        else {
          const { participantIds, sourceEventId, ...fields } = structuredClone(draft);
          Object.assign(prior, fields, { updatedAt: delta.extractedAt });
          if (sourceEventId && !prior.sourceEventIds.includes(sourceEventId)) prior.sourceEventIds.push(sourceEventId);
          for (const person of record.participants) {
            if (!prior.participants.some(item => item.entityId === person.entityId)) prior.participants.push(person);
          }
        }
      }
      for (const { order, update, sequence } of orderCovenantUpdates(delta.covenantUpdates ?? [], delta.upsertEvents)) {
        const record = covenants.get(update.covenantId);
        if (!record || record.locked || record.vetoed || record.lifecycle === 'retired') continue;
        const { actorId, responderId, outcome, evidenceEventId } = update;
        const evidence = evidenceEventId ? graph.events.get(evidenceEventId) : undefined;
        if (evidenceEventId && (!evidence || evidence.floorId > floorId || unavailable.has(evidence.floorId))) continue;
        const response = outcome === 'answered' || outcome === 'intercepted';
        const offer = record.pendingOffer;
        if (response && (!offer || record.lifecycle !== 'awaiting_response' || floorId < offer.offeredAtFloor)) continue;
        if ((response || outcome === 'refused') && (record.lifecycle === 'missed'
          || (offer && offerExpired(offer, floorId)))) continue;
        syncKnowledge(record, floorId, sequence);
        const responder = responderId?.trim() || actorId?.trim();
        const participant = record.participants.find(person => person.entityId === responder);
        if (response && (!responder || !isParticipantAuthorizedAtSequence(participant, floorId, sequence, delta.upsertEvents))) continue;
        if ((outcome === 'learned' || update.newKnowledgeStatus === 'learned') && !canRelearnCovenant(participant, evidence)) continue;
        recordOutcome(record, {
          id: `${record.id}::${floorId}::${swipeId}::${order}`, floorId, swipeId, outcome, actorId, responderId,
          evidenceEventId, note: update.detail ?? '', createdAt: delta.extractedAt, sourcePath: paths.slice(0, index + 1),
        }, update);
      }
      for (const alert of delta.continuityAlerts ?? []) {
        if (alert.floorId === floorId && alert.swipeId === swipeId && matches(alert.sourcePath)) {
          alerts.set(alert.id, { ...structuredClone(alert), sourcePath: paths.slice(0, index + 1) });
        }
      }
    }
    applyThrough(floorId);
    // An extracted floor is closed only after its updates. An unextracted deadline stays open until the next floor.
    const throughFloor = delta && validFloor(floorId) ? floorId + 1 : floorId;
    for (const record of covenants.values()) {
      if (!record.pendingOffer) continue;
      // A paired response rejected on this branch cannot close its own deadline.
      const rejectedReply = delta?.pairedUserProseHash && delta.covenantUpdates?.some(update => update.covenantId === record.id
        && (update.outcome === 'intercepted' || update.outcome === 'answered'));
      expireOffer(record, rejectedReply ? floorId : throughFloor, index);
    }
  }
  if (alerts.size && manualOverrides.alertResolutions.length) {
    const branch = input.alertResolutionPath;
    const swipes = branch ? new Map(branch.map(s => [s.floorId, s.swipeId])) : active;
    const prose = branch ? new Map(branch.map(s => [s.floorId, s.proseHash ?? ''])) : hashes;
    for (const op of [...manualOverrides.alertResolutions].sort((a, b) => a.createdAt - b.createdAt)) {
      const alert = alerts.get(op.alertId);
      if (!alert || !matchesBranchSourcePath(op.sourcePath, swipes, prose)) continue;
      alert.resolution = op.resolution;
      alert.resolutionNote = op.note;
      alert.resolvedAt = op.resolution === 'open' ? undefined : op.createdAt;
    }
  }
  for (const record of covenants.values()) {
    if (record.sourceEventIds.some(id => graph.world?.retractions.has(id))) { covenants.delete(record.id); continue; }
    if (record.locked || record.vetoed) continue;
    syncKnowledge(record, latestFloor);
    const invalidState = record.requiredStateEdgeIds?.some(id => {
      const edge = graph.edges.get(id);
      return !edge || edge.kind !== 'STATE' || !validEdge(edge);
    });
    if (record.lifecycle !== 'retired' && (invalidState || record.sourceEventIds.some(id => contradicted.has(id)))) record.lifecycle = 'broken';
  }
  deriveAwareness(graph, covenants, validFloor, latestFloor);
  // 仅按最终默契状态隐藏告警，保留原始告警和裁决供取消否决、解封或历史回放使用。
  for (const alert of alerts.values()) {
    if (!alert.relatedCovenantId) continue;
    const linked = covenants.get(alert.relatedCovenantId);
    if (!linked || linked.vetoed || (alert.kind === 'covenant_missed' && (linked.lifecycle === 'retired' || linked.lifecycle === 'broken'))) {
      alerts.delete(alert.id);
    }
  }
  const deliveries = manualOverrides.deliveries.filter(item => active.get(item.floorId) === item.swipeId && matches(item.sourcePath))
    .sort((a, b) => a.createdAt - b.createdAt);
  return { chatId, activeFloorSwipes: paths, covenants, alerts: [...alerts.values()], deliveries, manualOverrides };
}

function deriveAwareness(graph: ProjectedGraph, records: ReadonlyMap<string, CovenantRecord>,
  validFloor: (floorId: number) => boolean, latestFloor: number) {
  if (!records.size) return;
  const { world } = graph;
  const sources = new Set([...records.values()].flatMap(record => record.sourceEventIds));
  const views = new Map<string, ActorWorldView>();
  const view = (id: string) => {
    if (!world) return;
    if (!views.has(id)) views.set(id, projectActorView(world, [id]));
    return views.get(id)!;
  };
  const publicEvidence = (ids: readonly string[]) => ids.length > 0 && ids.every(id => {
    const span = world?.spans.get(id);
    return span && !isRestrictedSpan(span) && span.perception.channel !== 'internal';
  });
  // 角色视图会隐藏观察时间。先按原始证据索引截胡当时的目击，避免事后听说倒填早先的判断。
  const interceptions = new Set<string>();
  for (const record of records.values()) for (const entry of record.history) {
    if (entry.outcome === 'intercepted' && entry.evidenceEventId) interceptions.add(entry.evidenceEventId);
  }
  const witnessedAt = new Map<string, Map<string, number>>();
  if (interceptions.size) for (const o of world?.observations.values() ?? []) {
    if (!interceptions.has(o.claim) || (o.via !== 'witness' && o.via !== 'heard') || !publicEvidence(o.evidence)) continue;
    const observers = witnessedAt.get(o.claim) ?? new Map<string, number>();
    observers.set(o.observer, Math.min(observers.get(o.observer) ?? Infinity, o.at.floorOrder));
    witnessedAt.set(o.claim, observers);
  }
  const evidence = new Map<string, CovenantOriginatorAwareness[]>();
  for (const a of world?.assertions.values() ?? []) {
    const s = a.scope, floorId = a.acquiredAt.floorOrder;
    if (s.kind !== 'meta' || !sources.has(a.claim) || floorId > latestFloor || !validFloor(floorId)
      || !publicEvidence(a.evidence) || !view(s.holder)?.claims.has(a.claim)) continue;
    const rows = evidence.get(a.claim) ?? [];
    rows.push({ originatorId: s.holder, thirdPartyId: s.subject, floorId, evidenceEventId: a.claim,
      awareness: s.assumed === 'accepts' ? 'known' : s.assumed === 'suspects' ? 'suspected' : 'unaware' });
    evidence.set(a.claim, rows);
  }
  for (const record of records.values()) {
    const origins = record.participants.filter(person => person.status === 'originator');
    const thirdParties = record.participants.filter(person => person.status !== 'originator');
    const slots = new Map<string, CovenantOriginatorAwareness>();
    const put = (row: CovenantOriginatorAwareness) => {
      const key = JSON.stringify([row.originatorId, row.thirdPartyId]);
      if ((slots.get(key)?.floorId ?? -1) <= row.floorId) slots.set(key, row);
    };
    for (const { entityId: originatorId, acquiredAtFloor } of origins) {
      for (const { entityId: thirdPartyId } of thirdParties) {
        put({ originatorId, thirdPartyId, awareness: 'unaware', floorId: acquiredAtFloor });
      }
      for (const id of record.sourceEventIds) for (const row of evidence.get(id) ?? []) {
        if (row.originatorId === originatorId && !origins.some(p => p.entityId === row.thirdPartyId)) put(row);
      }
      for (const entry of record.history) {
        const { evidenceEventId, floorId } = entry, thirdPartyId = entry.responderId ?? entry.actorId;
        if (entry.outcome !== 'intercepted' || !thirdPartyId || !evidenceEventId || !validFloor(floorId)
          || origins.some(p => p.entityId === thirdPartyId)) continue;
        const event = graph.events.get(evidenceEventId);
        if (!event || event.modality !== 'FACT' || event.floorId > floorId || !validFloor(event.floorId)) continue;
        const witnessed = world ? (witnessedAt.get(evidenceEventId)?.get(originatorId) ?? Infinity) <= floorId
          && view(originatorId)?.observations.some(o => o.claim === evidenceEventId && (o.via === 'witness' || o.via === 'heard'))
          : event.actorIds.includes(originatorId) ||
            [...graph.edges.values()].some(e => e.kind === 'KNOWS' && e.fromId === originatorId && e.toId === event.id
              && e.invalidAtFloor === undefined && e.validFromFloor <= floorId);
        if (witnessed) put({ originatorId, thirdPartyId, awareness: 'known', floorId, evidenceEventId });
      }
    }
    if (slots.size) record.originatorAwareness = [...slots.values()];
  }
}

export interface ForegroundCovenantInput {
  covenants: ProjectedCovenantState | ReadonlyMap<string, CovenantRecord>;
  graph: ProjectedGraph;
  currentFloor: number;
  onstageEntityIds: Iterable<string>;
  speakerEntityId?: string;
  userName?: string;
  playerEntityIds?: ReadonlySet<string>;
  currentFloorDeliveries?: readonly StageDeliveryRecord[];
  epistemicHiddenIds?: ReadonlySet<string>;
  queryText: string;
  recentTexts: readonly string[];
  perspective: RecallPerspective;
  proactiveInitiation: boolean;
}

export function isPlayerEntity(entity: EntityNode, userName?: string): boolean {
  const user = normalizeForIndex(userName?.trim() ?? '');
  const name = normalizeForIndex(entity.name.trim());
  if (user && name === user) return true;
  // 第一人称仅在缺少宿主姓名时可作规范名兜底，不能凭 NPC 的自称识别玩家。
  if (!user && name === '我') return true;
  return [entity.id, name, ...entity.aliases].some(value => {
    const key = normalizeForIndex(value.trim());
    return (!!user && key === user && key !== '我') || /^(?:(?:e|ent)[_:.-])?(?:user|player|玩家|\{\{user\}\})$/.test(key);
  });
}

/** Rewind private revisions until the latest change known by the whole audience. */
export function visibleCovenantSignal(record: CovenantRecord, viewers: readonly string[], canSeeEvent: (id: string) => boolean,
  offer?: CovenantRecord['pendingOffer']) {
  let signal = offer?.signalText || record.signal;
  let end = record.history.length;
  if (offer) {
    for (let index = end - 1; index >= 0; index--) {
      const entry = record.history[index];
      if (entry.floorId < offer.offeredAtFloor) break;
      if (entry.floorId > offer.offeredAtFloor) end = index;
      else if (entry.outcome === 'initiated') { end = index; break; }
    }
  }
  for (let index = end - 1; index >= 0; index--) {
    const entry = record.history[index];
    if (entry.outcome !== 'modified') continue;
    if (entry.evidenceEventId ? canSeeEvent(entry.evidenceEventId)
      : viewers.every(id => id === entry.actorId || id === entry.responderId)) break;
    if (!entry.signalBefore) return;
    signal = entry.signalBefore;
  }
  return signal;
}

function playerHandledOffer(query: string, expected: string): boolean {
  const negated = /(?:没(?:有)?|未|不|拒绝)(?:再|曾|去|肯|愿意?|打算|按(?:照)?约定|选择|要|故意|\s)*$/;
  const avoidance = /(?:转移|岔开)(?:了)?话题|换个话题|避而不谈|回避|顾左右而言他|故意(?:避开|无视)|不予回应|拒绝回应|别提了|说点别的|change the subject/gi;
  for (const match of query.matchAll(avoidance)) if (!negated.test(query.slice(0, match.index))) return true;
  const action = (value: string) => normalizeForIndex(value).replace(/[\p{P}\s]/gu, '')
    .replace(/轻轻地?/g, '轻').replace(/了/g, '')
    .replace(/[一二两三四五六七八九](?=下|次|声|遍|回)/g, digit => String('零一二三四五六七八九'.indexOf(digit === '两' ? '二' : digit)));
  const response = action(expected);
  if (!response) return false;
  const count = response.match(/\d+(?:下|次|声|遍|回)$/)?.[0];
  return query.split(/[，。！？；,!?;\n]/).some(clause => {
    const text = action(clause);
    let index = text.indexOf(response);
    // Both “敲杯沿两下” and “敲两下杯沿” must bind the count to this action.
    if (index < 0 && count && text.includes(count)) {
      const core = response.slice(0, -count.length);
      index = text.replace(count, '').indexOf(core);
      const position = text.indexOf(count);
      if (position <= index || position >= index + core.length) return false;
    }
    return index >= 0 && !negated.test(text.slice(0, index));
  });
}

function contextualScore(record: CovenantRecord, text: string, tokens: Set<string>): number {
  const cues = [record.triggerContext, ...record.sceneCues].map(cue => normalizeForIndex(cue).trim()).filter(Boolean);
  const phrases = cues.filter(cue => cue.length >= 2 && text.includes(cue));
  const terms = new Set(tokenize(cues.join(' ')).filter(term => term.length > 1));
  const hits = [...terms].filter(term => tokens.has(term)).length;
  const ratio = hits / Math.max(1, terms.size);
  if (!phrases.length && hits < 2 && ratio < 0.25) return 0;
  return Math.min(1, ratio * 0.6 + Math.min(0.4, phrases.length * 0.25));
}

export function matchForegroundCovenant(input: ForegroundCovenantInput): ActiveCovenantOpportunity | null {
  const { covenants, currentFloor, graph, perspective, queryText, speakerEntityId } = input;
  const records = 'covenants' in covenants ? covenants.covenants : covenants;
  const delivered = new Set([...('deliveries' in covenants ? covenants.deliveries : []), ...(input.currentFloorDeliveries ?? [])]
    .filter(item => item.floorId === currentFloor).map(item => item.injectedCovenantId));
  const viewers = perspective.mode === 'character' ? [...new Set(perspective.entityIds)] : undefined;
  if (viewers && !viewers.length) return null;
  const onstage = new Set(input.onstageEntityIds);
  const name = (id: string) => graph.entities.get(id)?.name || id;
  const players = new Set(input.playerEntityIds);
  for (const entity of graph.entities.values()) {
    if (entity.kind === 'character' && isPlayerEntity(entity, input.userName)) players.add(entity.id);
  }
  const canAct = (id: string) => graph.entities.get(id)?.kind === 'character' && onstage.has(id) && !players.has(id)
    && (!speakerEntityId || speakerEntityId === id);
  const hidden = viewers ? input.epistemicHiddenIds ?? new Set(filterByPerspective(graph, perspective, {
    events: [...graph.events.values()], asOfFloor: currentFloor,
  }).excludedItems.map(item => item.id)) : undefined;
  const canSeeEvent = (id: string) => (graph.events.get(id)?.floorId ?? Infinity) <= currentFloor && !hidden?.has(id);
  const sceneTags: string[] = [];
  for (const event of graph.events.values()) {
    if (!hidden?.has(event.id) && event.sceneTag && event.floorId <= currentFloor && event.floorId >= currentFloor - 2) sceneTags.push(event.sceneTag);
  }
  const text = normalizeForIndex([queryText, ...input.recentTexts, ...sceneTags].join(' '));
  const tokens = new Set(tokenize(text));
  let best: ActiveCovenantOpportunity | null = null;
  const consider = (covenantId: string, mode: ActiveCovenantOpportunity['mode'], actorId: string, score: number, directiveText: string) => {
    if (!best || score > best.score || (score === best.score && covenantId < best.covenantId)) {
      best = { covenantId, mode, actorId, score, directiveText };
    }
  };
  for (const record of records.values()) {
    const { id, title, meaning, expectedResponse, lifecycle, participants, pendingOffer: offer } = record;
    if (delivered.has(id) || record.vetoed || lifecycle === 'broken' || lifecycle === 'retired') continue;
    const knowledge = (entityId: string) => participants.find(person => person.entityId === entityId && person.acquiredAtFloor <= currentFloor)?.status;
    if (viewers && !viewers.every(viewer => knowsCovenantMeaning(knowledge(viewer)))) continue;
    const privateOrigin = viewers && record.sourceEventIds.some(id => !canSeeEvent(id));
    if (privateOrigin && !viewers.every(id => participants.some(p => p.entityId === id && p.acquiredAtFloor <= currentFloor
        && independentlyLearned(record, p, canSeeEvent)))) continue;
    const signal = viewers ? visibleCovenantSignal(record, viewers, canSeeEvent, offer) : offer?.signalText || record.signal;
    if (!signal) continue;
    // A restricted audience can act on its own learning, never another character's hidden acquisition.
    const visibleActor = (actor: string) => !viewers || knowledge(actor) === 'originator' || viewers.every(viewer => viewer === actor);
    if (offer) {
      const age = currentFloor - offer.offeredAtFloor;
      if (age < 0 || offerExpired(offer, currentFloor) || playerHandledOffer(queryText, expectedResponse)
        || (privateOrigin || !visibleActor(offer.offeredByEntityId)) && !witnessedOffer(record, canSeeEvent)) continue;
      const offeredByName = name(offer.offeredByEntityId);
      for (const { entityId } of participants) {
        if (entityId === offer.offeredByEntityId || !canAct(entityId) || !visibleActor(entityId)) continue;
        const actorName = name(entityId), status = knowledge(entityId);
        if (status === 'learned') {
          consider(id, 'intercept', entityId, 4 + 0.5 / (age + 1),
            `默契截胡契机【${title}】：${offeredByName}发出「${signal}」后尚未获预期回应；在场且已习得该约定的${actorName}看懂了暗号，可顺势接过暗号「${expectedResponse}」解围（注意：原缔结者可能尚不知情此人已学会该默契）。`);
        } else if (status === 'originator') {
          consider(id, 'respond', entityId, 3 + 0.5 / (age + 1),
            `待回应默契【${title}】：${offeredByName}已在前文发出「${signal}」（含义：${meaning}）；知情角色${actorName}可按约定做出「${expectedResponse}」或符合当下心境的自然回应。`);
        }
      }
      continue;
    }
    const elapsed = currentFloor - (record.lastTriggeredFloor ?? -999);
    const last = [...record.history].reverse().find(entry => ['intercepted', 'missed', 'answered', 'refused'].includes(entry.outcome));
    if (last && (last.outcome === 'intercepted' || last.outcome === 'missed') && elapsed > 0 && currentFloor >= last.floorId && currentFloor - last.floorId <= 3) {
      const actor = participants.find(person => knowledge(person.entityId) === 'originator' && canAct(person.entityId));
      if (actor) {
        const actorName = name(actor.entityId), score = 2 + 0.5 / (1 + currentFloor - last.floorId);
        if (last.outcome === 'missed') {
          consider(id, 'aftermath_missed', actor.entityId, score,
            `默契余波【${title}】：前文发出的「${signal}」未获回应而被错过；${actorName}不必强行说破，但可在神态、疏离感或自我防备中体现这次落空的余温。`);
        } else {
          const responder = last.responderId ?? last.actorId;
          const witnessed = (viewer: string) => last.evidenceEventId && canSeeEvent(last.evidenceEventId)
            && (record.originatorAwareness?.some(row => row.originatorId === viewer && row.thirdPartyId === responder
              && row.evidenceEventId === last.evidenceEventId && row.awareness === 'known' && row.floorId <= currentFloor)
              || !record.originatorAwareness && [...graph.edges.values()].some(edge => edge.kind === 'KNOWS' && edge.fromId === viewer && edge.toId === last.evidenceEventId
                && edge.invalidAtFloor === undefined && edge.validFromFloor <= currentFloor));
          if (responder && (!viewers || viewers.every(viewer => viewer === responder || witnessed(viewer)))) {
            const responderName = name(responder);
            consider(id, 'aftermath_intercepted', actor.entityId, score,
              `默契余波【${title}】：前文「${signal}」由非原约定方${responderName}接手；${actorName}已察觉专属默契可能外泄，可在言行间自然流露试探、疑虑或克制追问。`);
          }
        }
      }
    }
    if (!input.proactiveInitiation || !record.allowProactiveInitiation || !['dormant', 'armed', 'answered'].includes(lifecycle)
      || elapsed < record.cooldownFloors) continue;
    const actor = record.initiatorIds.find(entityId => canAct(entityId) && visibleActor(entityId)
      && knowsCovenantMeaning(knowledge(entityId)));
    if (!actor) continue;
    const recipients = [...onstage].filter(other => other !== actor && graph.entities.get(other)?.kind === 'character'
      && visibleActor(other) && knowsCovenantMeaning(knowledge(other)));
    const playerPresent = !players.size || recipients.some(id => players.has(id));
    if (!playerPresent && !recipients.length) continue;
    const score = contextualScore(record, text, tokens);
    if (!score) continue;
    const actorName = name(actor);
    const ending = playerPresent ? '随后停下来把回应权留给玩家，切勿强行替玩家接戏。' : '等待在场知情者回应，勿向旁人解释暗号。';
    consider(id, 'initiate', actor, 1 + score,
      `默契契机【${title}】：若当下场景令${actorName}感到适合动用你们的旧约定，可自然做出「${signal}」（含义：${meaning}），${ending}`);
  }
  return best;
}

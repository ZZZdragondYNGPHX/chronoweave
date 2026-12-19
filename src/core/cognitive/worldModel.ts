import type {
  Assertion, AssertionId, AssertionScope, ClaimId, CognitiveSpan, CommitmentRecord, EntityId, EntityMention, EntityRecord,
  Observation, ObservationId, Position, Proposition, PropValue, Revision, RevisionOp, SourceId, SourceRevision, SpanId,
} from '../../types/cognitive';
import { isRestrictedSpan } from './spanSplitter';
import { indexClaimOrigins, matchDeletions } from './deletion';
import { matchesProseHashes } from '../proseValidity';
import { comparePosition } from '../../types/cognitive';
import { isPendingLoop, type FloorDeltaStatus, type FloorTimeMark, type ProjectedGraph } from '../../types/graph';
import { statePredicate, getPredicateSpec, normalizePredicateLabel, predicateScope, propValuesEqual } from './predicateRegistry';

type Path = ProjectedGraph['activeFloorSwipes'][number];
type Pin = Extract<RevisionOp, { kind: 'pin' }>;
type Retraction = Extract<RevisionOp, { kind: 'retract' }>;
type SlotScope = 'world' | `belief:${string}`;
export interface StateSlot {
  scope: SlotScope;
  subject: EntityId;
  predicate: string;
  value: PropValue;
  claim: ClaimId;
  assertionId: AssertionId;
  at: Position;
  supersededAt?: Position;
}

export interface SlotConflict {
  scope: SlotScope;
  subject: EntityId;
  predicate: string;
  at: Position;
  assertionIds: AssertionId[];
}

export interface WorldSnapshot {
  chatId: string;
  activeFloorSwipes: Path[];
  floorDeltaStatus: Map<number, FloorDeltaStatus>;
  sources: Map<SourceId, SourceRevision>;
  revisionOrigins: Map<string, SourceRevision>;
  entityOnlyFloors: Set<number>;
  entitySources: Map<EntityId, SourceId>;
  entities: Map<EntityId, EntityRecord>;
  mergedEntities: Map<EntityId, EntityId>;
  spans: Map<SpanId, CognitiveSpan>;
  mentions: EntityMention[];
  claims: Map<ClaimId, Proposition>;
  commitments: Map<ClaimId, CommitmentRecord>;
  commitmentResolutionEvidence: Map<ClaimId, SpanId[]>;
  observations: Map<ObservationId, Observation>;
  /** 原文的一阶证据归属，独立于当前仍能授予知情权的观察与断言。 */
  readonly evidenceClaimLinks: ReadonlyMap<SpanId, ReadonlySet<ClaimId>>;
  readonly transmissionEvidenceAudiences: ReadonlyMap<SpanId, ReadonlyMap<string, ReadonlySet<EntityId>>>;
  assertions: Map<AssertionId, Assertion>;
  assertionHistory: Map<AssertionId, Assertion>;
  retractedAt: Map<string, number>;
  amnesiaCutoffs: Map<EntityId, Map<ClaimId, Position>>;
  supersededAt: Map<AssertionId, Position>;
  stateSlotHistory: Map<string, StateSlot[]>;
  retractions: Map<string, Retraction>;
  suppressedSpanIds: Set<SpanId>;
  erasedSpanIds: Set<SpanId>;
  erasedSourceIds: Set<SourceId>;
  erasedContentHashes: Set<string>;
  pins: Map<string, Pin>;
  danglingPins: Map<string, Pin>;
  manualTimeMarks: Map<number, FloorTimeMark | null>;
  timeMarks: Map<number, FloorTimeMark | null>;
  stateSlots: Map<string, StateSlot>;
  slotConflicts: SlotConflict[];
  diagnostics: { code: 'entity_kind_immutable' | 'merge_cycle' | 'merge_kind_mismatch' | 'source_id_conflict'; id: string }[];
}

export interface WorldOptions {
  floorStatuses?: ReadonlyMap<number, FloorDeltaStatus>;
  hiddenFloorIds?: ReadonlySet<number>;
  entityOnlyFloors?: ReadonlySet<number>;
  currentProse?: ReadonlyMap<number, string>;
  currentRawProse?: ReadonlyMap<number, string>;
  currentProseHashes?: ReadonlyMap<number, string>;
  currentPairedUserProseHashes?: ReadonlyMap<number, string>;
  erasedContentHashes?: ReadonlySet<string>;
}

interface Frame {
  revisionId?: string;
  manual?: boolean;
  sourceId?: SourceId;
  op: RevisionOp;
  floor: number;
  sequence: number;
}
interface Replay {
  chatId: string;
  paths: Path[];
  statuses: Map<number, FloorDeltaStatus>;
  entityOnlyFloors: Set<number>;
  frames: Frame[];
  erasedContentHashes: Set<string>;
  diagnostics: WorldSnapshot['diagnostics'];
}

// 仅保留已选分支的回放依据；未经裁剪的输入修订不挂在可导出的快照上。
const replayFor = new WeakMap<WorldSnapshot, Replay>();
const spanPosition = (s: CognitiveSpan): Position => ({ sourceId: s.sourceId, floorOrder: s.floorId, sequence: s.sequence });
// 同一位置保留修订内的写入顺序，避免受原文哈希（含私密片段）影响。
const ordered = (a: Assertion, b: Assertion) => comparePosition(a.acquiredAt, b.acquiredAt);

function positionOf(op: RevisionOp): Position | undefined {
  switch (op.kind) {
    case 'assert': return op.value.acquiredAt;
    case 'retract': return op.at;
    case 'record_observation': return op.observation.at;
    case 'record_mention': return op.mention.at;
    case 'upsert_span': return spanPosition(op.span);
    case 'resolve_loop': return op.at;
  }
}

function selectBranch(chatId: string, paths: Path[], revisions: readonly Revision[], options: WorldOptions): Replay {
  const active = new Map(paths.map(p => [p.floorId, p.swipeId]));
  const statuses = new Map<number, FloorDeltaStatus>(paths.map(p => [p.floorId, options.floorStatuses?.get(p.floorId) ?? 'unextracted']));
  const diagnostics: Replay['diagnostics'] = [];
  const candidates = revisions.filter(r => r.chatId === chatId);
  const registered = new Map<SourceId, SourceRevision>();
  const latest = new Map<number, { source: SourceRevision; revision: Revision }>();
  const conflicts = new Set<SourceId>();
  const erasedContentHashes = new Set<string>(options.erasedContentHashes);
  const allSourceHashes = new Map<SourceId, string>();
  const spanSourceHashes = new Map<SpanId, string>();
  for (const revision of candidates) {
    for (const op of revision.operations) {
      if (op.kind === 'register_source') {
        allSourceHashes.set(op.source.id, op.source.contentHash);
        if (op.source.privacyErased) erasedContentHashes.add(op.source.contentHash);
      } else if (op.kind === 'retract' && op.reason === 'user_delete' && op.targetKind === 'claim' && op.contentHash) {
        erasedContentHashes.add(op.contentHash);
      }
    }
    for (const op of revision.operations) {
      if (op.kind === 'upsert_span') {
        const hash = allSourceHashes.get(op.span.sourceId);
        if (hash) spanSourceHashes.set(op.span.id, hash);
      }
    }
  }
  for (const revision of candidates) {
    for (const op of revision.operations) {
      if (op.kind === 'suppress_spans' && op.mode === 'privacy_erase') {
        const sourceHash = revision.sourceId ? allSourceHashes.get(revision.sourceId) : undefined;
        if (sourceHash) erasedContentHashes.add(sourceHash);
        for (const id of op.spans) {
          const hash = spanSourceHashes.get(id);
          if (hash) erasedContentHashes.add(hash);
        }
      } else if (op.kind === 'retract' && op.reason === 'user_delete' && op.targetKind === 'claim' && !op.contentHash && revision.sourceId) {
        const hash = allSourceHashes.get(revision.sourceId);
        if (hash) erasedContentHashes.add(hash);
      }
    }
  }
  for (const revision of candidates) {
    for (const op of revision.operations) {
      if (op.kind !== 'register_source') continue;
      const s = op.source;
      if (s.chatId !== chatId) continue;
      const prior = registered.get(s.id);
      if (prior && (prior.contentHash !== s.contentHash || prior.floorId !== s.floorId || prior.swipeId !== s.swipeId)) {
        conflicts.add(s.id);
        diagnostics.push({ code: 'source_id_conflict', id: s.id });
      }
      registered.set(s.id, s);
      // 宿主有时只列出助手楼；配对用户楼仍有独立哈希和证据。
      const paired = revision.sourceId && revision.sourceId !== s.id && s.role === 'user';
      if (active.get(s.floorId) !== s.swipeId && !(paired && !active.has(s.floorId))) continue;
      const old = latest.get(s.floorId);
      if (old) {
        const wasPaired = old.revision.sourceId !== old.source.id;
        if (wasPaired === !!paired ? old.revision.createdAt > revision.createdAt : paired) continue;
      }
      latest.set(s.floorId, { source: s, revision });
    }
  }
  const live = new Set<SourceId>();
  const acceptedEdits = new Map<number, string>();
  function matchesSource(s: SourceRevision, revision: Revision, paired: string | undefined) {
    const hash = options.currentProseHashes?.get(s.floorId);
    const valid = matchesProseHashes({ proseHash: s.contentHash, pairedUserProseHash: s.pairedUserProseHash,
      revision, sourceId: s.id }, hash, paired, options.currentProse?.get(s.floorId), active.get(s.floorId - 1), options.currentRawProse?.get(s.floorId));
    if (valid && hash && hash !== s.contentHash) acceptedEdits.set(s.floorId, s.contentHash);
    return valid;
  }
  for (const [floor, { source: s, revision }] of latest) {
    const pairedHash = options.currentPairedUserProseHashes && revision.sourceId === s.id
      ? options.currentPairedUserProseHashes.get(floor) : s.pairedUserProseHash;
    const hiddenPair = options.hiddenFloorIds?.has(floor - 1) && (s.pairedUserProseHash || revision.operations.some(op =>
      op.kind === 'register_source' && op.source.role === 'user' && op.source.floorId === floor - 1));
    const stale = conflicts.has(s.id) || hiddenPair || !matchesSource(s, revision, pairedHash);
    const status = options.floorStatuses?.get(floor);
    if (status === 'pending' || status === 'error') continue;
    if (revision.sourceId === s.id) statuses.set(floor, stale ? 'stale_edit' : status ?? 'ok');
    if (!stale && status !== 'stale_edit' && !options.hiddenFloorIds?.has(floor)) live.add(s.id);
  }

  // 配对片段可与同一玩家楼的独立抽取并存，不影响其抽取状态。
  for (const revision of candidates) {
    if (!revision.sourceId || !live.has(revision.sourceId)) continue;
    for (const op of revision.operations) {
      if (op.kind !== 'register_source' || op.source.id === revision.sourceId || op.source.role !== 'user') continue;
      const { id, floorId, swipeId } = op.source;
      if (options.hiddenFloorIds?.has(floorId) || conflicts.has(id) || (active.has(floorId) && active.get(floorId) !== swipeId)) continue;
      if (matchesSource(op.source, revision, undefined)) live.add(id);
    }
  }
  const frames: Frame[] = [];
  let frontier = -1;
  for (const r of candidates) {
    const primary = r.sourceId ? registered.get(r.sourceId) : undefined;
    const replaces = primary && r.operations.some(op => op.kind === 'register_source' && op.source.id === r.sourceId);
    const selected = !r.sourceId || (live.has(r.sourceId) && (!replaces || latest.get(primary!.floorId)?.revision === r));
    const anchors = new Map<string, Position>();
    const pairedSources = new Set<SourceId>();
    const anchor = (key: string, at: Position) => {
      const prev = anchors.get(key);
      if (!prev || comparePosition(at, prev) < 0) anchors.set(key, at);
    };
    for (const op of r.operations) {
      if (op.kind === 'register_source' && primary && op.source.id !== primary.id && op.source.role === 'user') {
        pairedSources.add(op.source.id);
      }
      const at = positionOf(op);
      if (!at || !live.has(at.sourceId)) continue;
      if (op.kind === 'assert') anchor('c:' + op.value.claim, at);
      if (op.kind === 'record_observation') anchor('c:' + op.observation.claim, at);
      if (op.kind === 'record_mention') anchor('e:' + op.mention.entityId, at);
    }
    const floor = r.effectiveFloor ?? primary?.floorId ?? frontier;
    let end = frontier;
    for (const op of r.operations) {
      if ('sourcePath' in op && op.sourcePath?.some(({ floorId, swipeId, proseHash }) =>
        active.get(floorId) !== swipeId || proseHash && (acceptedEdits.get(floorId) ?? options.currentProseHashes?.get(floorId)
          ?? (op.kind === 'retract' ? latest.get(floorId)?.source.contentHash : proseHash)) !== proseHash)) continue;
      const deletion = op.kind === 'retract' && op.reason === 'user_delete' &&
        (op.contentHash || op.targetKind === 'entity' && primary === undefined && !!r.sourceId);
      if (!selected && !deletion && op.kind !== 'pin' && op.kind !== 'unpin' && op.kind !== 'suppress_spans') continue;
      if (primary && options.entityOnlyFloors?.has(primary.floorId)
        && op.kind !== 'register_source' && op.kind !== 'upsert_entity') continue;
      let at = positionOf(op);
      if (op.kind === 'register_source') {
        if (!live.has(op.source.id)) continue;
        at = { sourceId: op.source.id, floorOrder: op.source.floorId, sequence: -1 };
      } else if (op.kind === 'upsert_claim') at = anchors.get('c:' + op.claim.id);
      else if (op.kind === 'upsert_entity') at = anchors.get('e:' + op.entity.id);
      if (at && !live.has(at.sourceId)) continue;
      if (op.kind === 'set_time_mark' && active.get(op.floorId) !== op.swipeId) continue;
      // 晚到的人工修订即使引用早期证据，也不能倒灌到修订之前。
      const deferred = at && !pairedSources.has(at.sourceId) && at.floorOrder < floor;
      const order = deferred ? floor : at?.floorOrder ?? (op.kind === 'set_time_mark' ? op.floorId : floor);
      end = Math.max(end, order);
      frames.push({ op, sourceId: r.sourceId, revisionId: replaces && op.kind === "register_source" && op.source.id === r.sourceId ? r.id : undefined, manual: !replaces, floor: order, sequence: deferred ? Infinity : at?.sequence ?? Infinity });
    }
    frontier = Math.max(frontier, end);
  }
  return { chatId, paths, frames, statuses, diagnostics, erasedContentHashes, entityOnlyFloors: new Set(options.entityOnlyFloors) };
}

const extractionOps = (replay: Replay) => replay.frames.filter(f => !f.manual).map(f => f.op);

export function originalClaimLocation(world: WorldSnapshot, id: ClaimId) {
  const replay = replayFor.get(world);
  return replay && indexClaimOrigins(extractionOps(replay)).locate(id);
}

function supports(op: RevisionOp) {
  return op.kind === 'assert' ? op.value : op.kind === 'record_observation' ? op.observation : undefined;
}

/** 擦除在回放快照落地前执行，防止历史切面或断言历史恢复正文和派生引文。 */
function erase(replay: Replay) {
  const erased = new Set<SpanId>(), exclusive = new Set<SpanId>();
  const deletions: Retraction[] = [];
  for (const { op } of replay.frames) {
    if (op.kind === 'retract' && (op.contentHash || op.reason === 'user_delete' && op.targetKind === 'claim')) deletions.push(op);
    if (op.kind !== 'suppress_spans' || op.mode !== 'privacy_erase') continue;
    for (const id of op.spans) {
      erased.add(id);
      if (!op.preserveClaims) exclusive.add(id);
    }
  }
  if (deletions.length) {
    const { matches, ranges } = matchDeletions(deletions, extractionOps(replay));
    replay.frames = replay.frames.filter(({ op }) => op.kind !== 'retract' || !op.contentHash);
    const remove = (op: RevisionOp) => replay.frames.push({ op, floor: -1, sequence: 0, manual: true });
    for (const op of matches.values()) if (op.contentHash) remove(op);
    if (ranges.size) remove({ kind: 'suppress_spans', spans: [...ranges], mode: 'privacy_erase', preserveClaims: true });
    for (const id of ranges) erased.add(id);
  }
  if (!erased.size) return;
  const affected = new Set<ClaimId>(), remaining = new Set<ClaimId>(), entities = new Set<EntityId>();
  const sources = new Set<SourceId>();
  for (const { op } of replay.frames) {
    if (op.kind === 'upsert_span' && erased.has(op.span.id)) sources.add(op.span.sourceId);
    if (op.kind === 'record_mention' && erased.has(op.mention.spanId)) entities.add(op.mention.entityId);
    const record = supports(op);
    if (!record) continue;
    if (record.evidence.some(id => erased.has(id))) affected.add(record.claim);
    if (!record.evidence.length || record.evidence.some(id => !exclusive.has(id))) remaining.add(record.claim);
  }
  for (const { op } of replay.frames) {
    if (op.kind !== 'upsert_claim' || !affected.has(op.claim.id) || op.claim.predicate !== 'event') continue;
    for (const id of [op.claim.subject, ...op.claim.actorIds ?? [], ...op.claim.targetIds ?? []]) entities.add(id);
  }
  replay.frames = replay.frames.filter(({ op }) => {
    if (op.kind === 'register_source' && sources.has(op.source.id)) op.source = { ...op.source, privacyErased: true, nextTurnHooks: undefined };
    if (op.kind === 'upsert_span') return !erased.has(op.span.id);
    if (op.kind === 'record_mention') return !erased.has(op.mention.spanId);
    if (op.kind === 'upsert_entity' && entities.has(op.entity.id)) {
      op.entity.summary = '';
      op.entity.aliases = [];
      if ('embedding' in op.entity) delete op.entity.embedding;
    }
    if (op.kind === 'upsert_claim' && affected.has(op.claim.id)) {
      if (!remaining.has(op.claim.id)) return false;
      const { id, predicate, subject, value, actorIds, targetIds, modality, salience, qualifiers } = op.claim;
      op.claim = { id, predicate, subject, value, actorIds, targetIds, modality, salience, qualifiers, verbatimQuotes: [] };
    }
    const record = supports(op);
    if (!record?.evidence.length) return true;
    if (record.evidence.every(id => exclusive.has(id))) return false;
    record.evidence = record.evidence.filter(id => !erased.has(id));
    return true;
  });
}

export function projectWorld(chatId: string, activeFloorSwipes: readonly Path[], revisions: readonly Revision[], options: WorldOptions = {}): WorldSnapshot {
  const paths = [...activeFloorSwipes].sort((a, b) => a.floorId - b.floorId);
  const replay = structuredClone(selectBranch(chatId, paths, revisions, options));
  erase(replay);
  return materialize(replay);
}

export interface AsOfOptions {
  asOfSequence?: number;
  preserveDeletions?: boolean;
}

export const canReplayWorld = (world: WorldSnapshot) => replayFor.has(world);

export function projectWorldAsOf(world: WorldSnapshot, asOfFloor: number, options: AsOfOptions = {}): WorldSnapshot {
  const replay = replayFor.get(world);
  if (!replay) throw new Error('历史切面需要 projectWorld 生成的快照');
  const limit = options.asOfSequence ?? Infinity;
  const frames = replay.frames.filter(({ floor, sequence, op }) => {
    if (floor < asOfFloor || (floor === asOfFloor && sequence <= limit)) return true;
    if (op.kind === 'suppress_spans') return op.mode === 'privacy_erase' || !!options.preserveDeletions;
    return options.preserveDeletions && op.kind === 'retract' && op.reason === 'user_delete';
  });
  return materialize({ ...replay, frames, paths: replay.paths.filter(p => p.floorId <= asOfFloor),
    statuses: new Map([...replay.statuses].filter(([f]) => f <= asOfFloor)) });
}

function materialize(replay: Replay): WorldSnapshot {
  const evidenceClaimLinks = new Map<SpanId, Set<ClaimId>>();
  const transmissionEvidenceAudiences = new Map<SpanId, Map<string, Set<EntityId>>>();
  const w: WorldSnapshot = {
    chatId: replay.chatId, activeFloorSwipes: [...replay.paths], floorDeltaStatus: new Map(replay.statuses),
    revisionOrigins: new Map(), entityOnlyFloors: replay.entityOnlyFloors, sources: new Map(), entitySources: new Map(), entities: new Map(), mergedEntities: new Map(), claims: new Map(), mentions: [],
    spans: new Map(), observations: new Map(), assertions: new Map(), assertionHistory: new Map(), commitments: new Map(), commitmentResolutionEvidence: new Map(),
    evidenceClaimLinks, transmissionEvidenceAudiences, amnesiaCutoffs: new Map(), supersededAt: new Map(), stateSlotHistory: new Map(),
    retractedAt: new Map(), retractions: new Map(), suppressedSpanIds: new Set(), erasedSpanIds: new Set(), erasedSourceIds: new Set(), erasedContentHashes: new Set(replay.erasedContentHashes), pins: new Map(),
    danglingPins: new Map(), timeMarks: new Map(), manualTimeMarks: new Map(), stateSlots: new Map(), slotConflicts: [],
    diagnostics: [...replay.diagnostics],
  };
  const resolve = (id: EntityId): EntityId => {
    let root = id;
    while (w.mergedEntities.has(root)) root = w.mergedEntities.get(root)!;
    return root;
  };
  const ops = replay.frames.map(f => f.op);
  const pinFloors = new Map<string, number>();
  const loopOrigins = new Map<ClaimId, number>();
  const erasedHashes = new Set<string>(replay.erasedContentHashes);
  for (const { manual, op, floor, revisionId } of replay.frames) {
    if (op.kind === 'upsert_claim' && op.claim.openLoop && !loopOrigins.has(op.claim.id)) loopOrigins.set(op.claim.id, floor);
    if (op.kind === 'register_source' && revisionId) w.revisionOrigins.set(revisionId, op.source);
    if (op.kind === 'pin') { w.pins.set(op.id, op); pinFloors.set(op.id, floor); }
    if (op.kind === 'unpin') w.pins.delete(op.id);
    if (op.kind !== 'set_time_mark') continue;
    if (!manual) w.timeMarks.set(op.floorId, op.mark);
    else if (op.clear) w.manualTimeMarks.delete(op.floorId);
    else w.manualTimeMarks.set(op.floorId, op.mark);
  }
  const lockedSources = new Set(replay.frames.flatMap(({ op, sourceId }) => op.kind === 'upsert_entity'
    && w.pins.get(op.entity.id)?.sourceId === sourceId ? [op.entity.id] : []));
  for (const { op, sourceId, manual, floor } of replay.frames) {
    switch (op.kind) {
      case 'register_source':
        w.sources.set(op.source.id, op.source);
        if (op.source.privacyErased) w.erasedSourceIds.add(op.source.id);
        break;
      case 'upsert_entity': {
        const e = op.entity, prev = w.entities.get(e.id);
        if (prev && prev.kind !== e.kind) {
          w.diagnostics.push({ code: 'entity_kind_immutable', id: e.id });
          break;
        }
        const pinned = w.pins.get(e.id);
        if (!manual && lockedSources.has(e.id) && pinned?.sourceId !== sourceId && w.entitySources.get(e.id) === pinned?.sourceId) break;
        if (sourceId) w.entitySources.set(e.id, sourceId);
        w.entities.set(e.id, prev && !manual ? { ...e, firstFloor: Math.min(prev.firstFloor, e.firstFloor),
          lastFloor: Math.max(prev.lastFloor, e.lastFloor), aliases: [...new Set([...prev.aliases, ...e.aliases])] } : e);
        break;
      }
      case 'suppress_spans':
        if (sourceId && op.mode === 'privacy_erase') w.erasedSourceIds.add(sourceId);
        for (const id of op.spans) {
          w.suppressedSpanIds.add(id);
          if (op.mode === 'privacy_erase') w.erasedSpanIds.add(id);
        }
        break;
      case 'retract':
        if (op.reason === 'user_delete' && op.targetKind === 'claim') {
          if (op.contentHash) erasedHashes.add(op.contentHash);
          else if (sourceId) w.erasedSourceIds.add(sourceId);
        }
        if (op.reason === 'correction') {
          const lock = w.pins.get(op.id);
          if (lock && (!lock.sourceId || w.sources.has(lock.sourceId)) && floor > (pinFloors.get(op.id) ?? -1)) break;
        }
        if (op.reason !== 'amnesia' || !op.targetKind || op.targetKind === 'assertion') {
          w.retractedAt.set(op.id, floor);
          w.retractions.set(op.id, op);
        }
        break;
    }
  }
  for (const hash of erasedHashes) w.erasedContentHashes.add(hash);
  for (const source of w.sources.values()) {
    if (erasedHashes.has(source.contentHash)) w.erasedSourceIds.add(source.id);
  }
  for (const op of ops) {
    if (op.kind !== 'merge_entity') continue;
    const from = resolve(op.from), into = resolve(op.into);
    const a = w.entities.get(from), b = w.entities.get(into);
    if (from === into) w.diagnostics.push({ code: 'merge_cycle', id: op.from });
    else if (a && b && a.kind !== b.kind) w.diagnostics.push({ code: 'merge_kind_mismatch', id: op.from });
    else if (a && b) {
      w.mergedEntities.set(from, into);
      w.entities.set(into, { ...b, aliases: [...new Set([...b.aliases, a.canonicalName, ...a.aliases])],
        firstFloor: Math.min(a.firstFloor, b.firstFloor), lastFloor: Math.max(a.lastFloor, b.lastFloor) });
      w.entities.delete(from);
    }
  }
  for (const id of w.mergedEntities.keys()) w.mergedEntities.set(id, resolve(id));
  const deleted = new Set<EntityId>();
  for (const op of w.retractions.values()) {
    if (op.targetKind === 'entity') {
      deleted.add(resolve(op.id));
      w.entities.delete(resolve(op.id));
    }
  }
  const mapValue = (value: PropValue): PropValue => value.kind === 'entity' ? { kind: 'entity', id: resolve(value.id) } : value;
  for (const op of ops) {
    if (op.kind === 'upsert_span') {
      const s = op.span, p = s.perception;
      w.spans.set(s.id, { ...s, speaker: s.speaker && resolve(s.speaker), perception: { ...p,
        recipients: p.recipients?.map(resolve), excluded: p.excluded?.map(resolve) } });
    }
    if (op.kind !== 'upsert_claim') continue;
    const c = op.claim;
    const claim: Proposition = { ...c, predicate: normalizePredicateLabel(c.predicate), subject: resolve(c.subject),
      value: mapValue(c.value), actorIds: c.actorIds?.map(resolve), targetIds: c.targetIds?.map(resolve),
      qualifiers: c.qualifiers && Object.fromEntries(Object.entries(c.qualifiers).map(([k, v]) => [k, mapValue(v)])) };
    if (claim.predicate === 'holder' && claim.value.kind === 'entity') {
      const state = statePredicate('holder', w.entities.get(claim.subject)?.kind, w.entities.get(claim.value.id)?.kind);
      claim.predicate = state.predicate;
      if (state.reverse) [claim.subject, claim.value.id] = [claim.value.id, claim.subject];
    }
    if (getPredicateSpec(claim.predicate).cardinality === 'single') {
      claim.qualifiers ??= {};
      claim.qualifiers.scope ??= { kind: 'text', value: predicateScope(c.predicate) };
    }
    // 被删除的单值状态仍要截断上一状态，归约后再移除其内容。
    if (w.retractions.get(c.id)?.targetKind === 'claim' && !getPredicateSpec(claim.predicate).supersedesOnChange) continue;
    if (claim.predicate === 'event') {
      claim.actorIds = claim.actorIds?.filter(id => !deleted.has(id));
      claim.targetIds = claim.targetIds?.filter(id => !deleted.has(id));
      if (deleted.has(claim.subject)) claim.subject = claim.actorIds?.[0] ?? 'unknown';
    } else if (deleted.has(claim.subject)
      || (claim.value.kind === 'entity' && deleted.has(claim.value.id))
      || claim.actorIds?.some(id => deleted.has(id)) || claim.targetIds?.some(id => deleted.has(id))) continue;
    w.claims.set(c.id, claim);
  }

  const activeSpan = (id: SpanId) => w.spans.has(id) && !w.suppressedSpanIds.has(id);
  const usable = (ids: SpanId[]) => !ids.length || ids.every(activeSpan);
  const supported = new Set<ClaimId>();
  for (const op of ops) {
    // 删除观察者或持有者只能撤销授权，不能让片段退回无归属的公开描写。
    const record = supports(op);
    if (record && !('scope' in record && record.scope.kind === 'meta')) {
      for (const id of record.evidence) {
        let claims = evidenceClaimLinks.get(id);
        if (!claims) evidenceClaimLinks.set(id, claims = new Set());
        claims.add(record.claim);
      }
    }
    if (op.kind === 'record_mention') {
      const m = op.mention, entityId = resolve(m.entityId);
      if (activeSpan(m.spanId) && w.spans.get(m.spanId)?.sourceId === m.sourceId && !deleted.has(entityId)) {
        w.mentions.push({ ...m, entityId });
      }
    }
    if (op.kind !== 'record_observation') continue;
    const o = op.observation, observer = resolve(o.observer), informant = o.informant ? resolve(o.informant) : undefined;
    if (o.via === 'read' || o.via === 'overheard' || o.via === 'heard') {
      const groupKey = `${o.claim}::${o.via}::${informant ?? ''}`;
      for (const id of o.evidence) {
        let groups = transmissionEvidenceAudiences.get(id);
        if (!groups) transmissionEvidenceAudiences.set(id, groups = new Map());
        let allowed = groups.get(groupKey);
        if (!allowed) groups.set(groupKey, allowed = new Set());
        allowed.add(observer);
        if (o.via !== 'overheard' && informant) allowed.add(informant);
      }
    }
    if (!usable(o.evidence) || !w.claims.has(o.claim) || deleted.has(observer) || w.retractions.get(o.claim)?.targetKind === 'claim') continue;
    w.observations.set(o.id, { ...o, observer, informant });
    supported.add(o.claim);
  }
  for (const op of ops) {
    if (op.kind === 'resolve_loop') {
      const claim = w.claims.get(op.claimId);
      const lock = w.pins.get(op.claimId);
      if (lock && (!lock.sourceId || w.sources.has(lock.sourceId)) && op.at.floorOrder > (pinFloors.get(op.claimId) ?? -1)) continue;
      if (!claim || !isPendingLoop(claim.openLoop)) continue;
      const status = op.status === 'resolved' ? 'resolved' : 'broken';
      // 旧 broken 没有细分的结案原因，保留旧提示。
      claim.openLoop = { ...claim.openLoop, status, resolvedAtFloor: op.at.floorOrder,
        commitmentStatus: op.status === 'resolved' ? 'fulfilled' : op.status === 'broken' ? undefined : op.status,
        ...(op.status === 'superseded' && op.supersededByClaimId && { supersededByClaimId: op.supersededByClaimId }) };
      const resolvedSpans = op.evidence?.length
        ? op.evidence.filter(activeSpan)
        : [...w.spans.values()].filter(s => activeSpan(s.id) && s.sourceId === op.at.sourceId && s.sequence === op.at.sequence).map(s => s.id);
      if (resolvedSpans.length) w.commitmentResolutionEvidence.set(op.claimId, resolvedSpans);
    }
    if (op.kind !== 'assert') continue;
    const a = op.value, scope = a.scope;
    if (!w.claims.has(a.claim) || !usable(a.evidence) || (scope.kind !== 'world' && deleted.has(resolve(scope.holder)))) continue;
    if (scope.kind === 'meta') {
      const holder = resolve(scope.holder), subject = resolve(scope.subject);
      if (!a.evidence.length || deleted.has(subject) || subject === holder || a.evidence.some(id => {
        const s = w.spans.get(id)!, p = s.perception;
        return p.excluded?.includes(holder) || p.audience === 'unknown'
          || ((isRestrictedSpan(s) || p.audience === 'explicit' || p.recipients) && !p.recipients?.includes(holder));
      })) continue;
    }
    const removedClaim = w.retractions.get(a.claim);
    if (removedClaim?.targetKind === 'claim') {
      w.retractions.set(a.id, { ...removedClaim, id: a.id, targetKind: 'assertion' });
      w.retractedAt.set(a.id, w.retractedAt.get(a.claim)!);
    }
    const observations = a.observations.filter(id => w.observations.has(id));
    if (a.observations.length && !observations.length) continue;
    const canonical: AssertionScope = scope.kind === 'world' ? scope : scope.kind === 'belief'
      ? { ...scope, holder: resolve(scope.holder) }
      : { ...scope, holder: resolve(scope.holder), subject: resolve(scope.subject) };
    // 同一条人工修订边改变知情人或目标时，旧观察不能继续授予片段。
    for (const old of w.assertionHistory.get(a.id)?.observations ?? []) {
      if (!observations.includes(old)) w.observations.delete(old);
    }
    w.assertionHistory.set(a.id, { ...a, scope: canonical, observations });
    supported.add(a.claim);
  }
  for (const id of w.claims.keys()) if (!supported.has(id)) w.claims.delete(id);
  for (const [id, op] of w.retractions) {
    if (op.reason === 'amnesia' && w.assertionHistory.get(id)?.scope.kind !== 'belief') {
      w.retractions.delete(id);
      w.retractedAt.delete(id);
    }
  }
  reduceAssertions(w);
  for (const [id, op] of w.retractions) if (op.targetKind === 'claim') w.claims.delete(id);
  for (const [claimId, sourceFloor] of loopOrigins) {
    const claim = w.claims.get(claimId), loop = claim?.openLoop;
    if (!claim || !loop) continue;
    const { id, description, triggerCondition, resolvedAtFloor, supersededByClaimId } = loop;
    const status = isPendingLoop(loop) ? 'pending' : loop.status === 'resolved' ? 'fulfilled'
      : loop.commitmentStatus && loop.commitmentStatus !== 'pending' ? loop.commitmentStatus : 'cancelled';
    w.commitments.set(claimId, { id, claimId, description, triggerCondition, sourceFloor, status,
      actorIds: claim.actorIds ?? [claim.subject], targetIds: claim.targetIds ?? [],
      ...(resolvedAtFloor !== undefined && { resolvedAtFloor }), ...(supersededByClaimId && { supersededByClaimId }) });
  }
  for (const [id, a] of w.assertionHistory) if (!w.claims.has(a.claim)) w.assertionHistory.delete(id);
  for (const [key, slots] of w.stateSlotHistory) {
    const retained = slots.filter(slot => w.claims.has(slot.claim));
    if (retained.length) w.stateSlotHistory.set(key, retained);
    else w.stateSlotHistory.delete(key);
  }
  for (const [id, pin] of w.pins) {
    const span = pin.spanId && w.spans.get(pin.spanId);
    const assertion = w.assertions.get(id) ?? w.assertionHistory.get(id);
    const sourceId = pin.sourceId ?? (span ? span.sourceId : assertion?.acquiredAt.sourceId);
    const target = pin.targetKind === 'claim' ? w.claims.has(id) : pin.targetKind === 'entity'
      ? w.entities.has(resolve(id)) : !!assertion;
    const matches = (a: Assertion) => (!sourceId || a.acquiredAt.sourceId === sourceId)
      && (!pin.spanId || a.evidence.includes(pin.spanId));
    const related = pin.targetKind === 'claim' ? [...w.assertions.values()].some(a => a.claim === id && matches(a))
      : pin.targetKind === 'entity' ? (!pin.spanId && w.entitySources.get(resolve(id)) === sourceId) || w.mentions.some(m => m.entityId === resolve(id)
        && (!sourceId || m.sourceId === sourceId) && (!pin.spanId || m.spanId === pin.spanId))
        : assertion && matches(assertion);
    if (!target || (sourceId && (!w.sources.has(sourceId) || !related))
      || (pin.spanId && !activeSpan(pin.spanId))
      || (pin.expectedContentHash !== undefined && (!sourceId || w.sources.get(sourceId)?.contentHash !== pin.expectedContentHash))) {
      w.danglingPins.set(id, pin);
      w.pins.delete(id);
    }
  }
  replayFor.set(w, replay);
  return w;
}

function scopeKey(s: AssertionScope): string {
  return s.kind === 'world' ? 'world' : s.kind === 'belief' ? 'belief:' + s.holder : JSON.stringify([s.holder, s.subject]);
}

export function slotKey(scope: SlotScope, subject: EntityId, predicate: string, qualifierScope = 'default'): string {
  return JSON.stringify([scope, subject, normalizePredicateLabel(predicate), qualifierScope]);
}

export function claimScope(c: Proposition) {
  const scope = c.qualifiers?.scope;
  return scope?.kind === 'text' ? scope.value : 'default';
}

function reduceAssertions(w: WorldSnapshot) {
  const history = [...w.assertionHistory.values()].sort(ordered);
  const expire = (id: AssertionId, at: Position) => {
    const old = w.supersededAt.get(id);
    if (!old || comparePosition(at, old) < 0) w.supersededAt.set(id, at);
    w.assertions.delete(id);
  };
  for (const [id, op] of w.retractions) {
    const lost = w.assertionHistory.get(id);
    if (op.reason !== 'amnesia' || lost?.scope.kind !== 'belief') continue;
    const at = op.at ?? { ...lost.acquiredAt, floorOrder: w.retractedAt.get(id) ?? lost.acquiredAt.floorOrder, sequence: Infinity };
    const cutoff = w.amnesiaCutoffs.get(lost.scope.holder) ?? new Map<ClaimId, Position>();
    const prev = cutoff.get(lost.claim);
    if (!prev || comparePosition(prev, at) < 0) cutoff.set(lost.claim, at);
    w.amnesiaCutoffs.set(lost.scope.holder, cutoff);
  }
  for (const a of history) {
    for (const id of a.supersedes ?? []) {
      const old = w.assertionHistory.get(id);
      if (old && old.id !== a.id && comparePosition(old.acquiredAt, a.acquiredAt) <= 0
        && (a.scope.kind !== 'meta' || old.claim === a.claim)
        && scopeKey(old.scope) === scopeKey(a.scope)) expire(id, a.acquiredAt);
    }
  }
  const latest = new Map<string, Assertion>();
  for (const a of history) {
    const { scope: s, acquiredAt: at } = a;
    const claim = w.claims.get(a.claim)!;
    const cutoff = s.kind === 'belief' && w.amnesiaCutoffs.get(s.holder)?.get(a.claim);
    if (cutoff && comparePosition(at, cutoff) <= 0) expire(a.id, cutoff);
    // meta 单独按 (holder, subject, claim) 取代，仅保留同一判断的最新证据。
    if (s.kind !== 'world' && !w.supersededAt.has(a.id)) {
      const key = JSON.stringify([scopeKey(s), a.claim]);
      const prev = latest.get(key);
      if (prev) expire(prev.id, at);
      latest.set(key, a);
    }
    if (!w.retractions.has(a.id) && !w.supersededAt.has(a.id)) w.assertions.set(a.id, a);
    if (s.kind === 'meta' || !getPredicateSpec(claim.predicate).supersedesOnChange) continue;
    const { subject, predicate, value } = claim;
    const scope: SlotScope = s.kind === 'world' ? 'world' : `belief:${s.holder}`;
    const key = slotKey(scope, subject, predicate, claimScope(claim));
    const slots = w.stateSlotHistory.get(key) ?? [];
    if (s.kind === 'belief' && s.attitude !== 'accepts') {
      const old = slots.at(-1);
      if (old && propValuesEqual(old.value, value)) expire(old.assertionId, at);
      continue;
    }
    slots.push({ scope, subject, predicate, value, claim: a.claim, assertionId: a.id, at });
    w.stateSlotHistory.set(key, slots);
  }
  // 即使新值后来被撤回，它在生效时仍结束了上一组状态。显式纠偏不参与同位冲突。
  for (const [key, slots] of w.stateSlotHistory) {
    for (let start = 0; start < slots.length;) {
      let end = start + 1;
      while (end < slots.length && !comparePosition(slots[start].at, slots[end].at)) end++;
      const concurrent: StateSlot[] = [];
      for (const slot of slots.slice(start, end)) {
        const { assertionId: id, at } = slot;
        if (slots[end]) expire(id, slots[end].at);
        let until = w.supersededAt.get(id);
        const retracted = w.retractedAt.get(id);
        if (retracted !== undefined && (!until || retracted < until.floorOrder)) {
          until = w.retractions.get(id)?.at ?? { ...at, floorOrder: retracted, sequence: 0 };
        }
        if (until) slot.supersededAt = until;
        if (!w.retractions.has(id) && (!until || comparePosition(at, until) < 0)) concurrent.push(slot);
        if (w.assertions.has(id)) w.stateSlots.set(key, slot);
      }
      const first = concurrent[0];
      if (first && getPredicateSpec(first.predicate).detectSamePositionConflict
        && concurrent.some(slot => !propValuesEqual(slot.value, first.value))) {
        const { scope, subject, predicate, at } = first;
        w.slotConflicts.push({ scope, subject, predicate, at, assertionIds: concurrent.map(slot => slot.assertionId) });
      }
      start = end;
    }
  }
}

export interface KnownEntity {
  id: EntityId;
  knownName?: string;
  knownAliases: string[];
  knownTraits: PropValue[];
  knownIdentities: EntityId[];
}

// 角色输入刻意不含原始 sourceId、物理偏移、修订号和全知辅助字段。
type VisibleSpan = Pick<CognitiveSpan, 'floorId' | 'sequence' | 'kind' | 'text' | 'role' | 'speaker'>;
type VisibleClaim = Pick<Proposition, 'id' | 'subject' | 'predicate' | 'value'>;
type VisibleAssertion = { claim: ClaimId; scope: Exclude<AssertionScope, { kind: 'world' }> };
export interface ActorWorldView {
  actorIds: EntityId[];
  spans: VisibleSpan[];
  claims: Map<ClaimId, VisibleClaim>;
  beliefs: VisibleAssertion[];
  meta: VisibleAssertion[];
  observations: Pick<Observation, 'claim' | 'via' | 'informant' | 'observer'>[];
  stateSlots: Map<string, Pick<StateSlot, 'subject' | 'predicate' | 'value' | 'claim'>>;
  entities: Map<EntityId, KnownEntity>;
}
// 转述可授权结构化命题，但不会改变其原始证据。无世界断言时取最早一组信念。
export function originalClaimEvidence(world: WorldSnapshot) {
  const evidence = new Map<ClaimId, Set<SpanId>>();
  const add = (a: Assertion) => {
    let spans = evidence.get(a.claim);
    if (!spans) evidence.set(a.claim, spans = new Set());
    for (const id of a.evidence) spans.add(id);
  };
  for (const a of world.assertions.values()) if (a.scope.kind === 'world') add(a);
  const earliest = new Map<ClaimId, Position>();
  for (const a of world.assertionHistory.values()) {
    if (a.scope.kind !== 'belief' || world.retractions.has(a.claim) || world.retractions.has(a.id)) continue;
    const first = earliest.get(a.claim);
    if (!first && evidence.has(a.claim)) continue;
    const order = first ? comparePosition(a.acquiredAt, first) : -1;
    if (order > 0) continue;
    if (order < 0) {
      earliest.set(a.claim, a.acquiredAt);
      evidence.delete(a.claim);
    }
    add(a);
  }
  return evidence;
}

export const isKnowledgeQualifier = (key: string) => /^requiresKnowledge(?:_\d+)?$/.test(key);

export function requiredKnowledgeClaims(claim?: Proposition): ClaimId[] {
  if (!claim?.qualifiers) return [];
  return Object.entries(claim.qualifiers).flatMap(([key, value]) =>
    isKnowledgeQualifier(key) && value.kind === 'text' ? [value.value] : []);
}

export interface ActorViewOptions {
  excludedClaims?: ReadonlySet<ClaimId>;
  excludedSpans?: ReadonlySet<SpanId>;
  liveUserMessages?: boolean;
  perceivedSpanIds?: Set<string>;
  originalEvidence?: ReturnType<typeof originalClaimEvidence>;
  visibleSpanIds?: Set<string>;
  /** Internal timing evidence. ActorWorldView intentionally omits acquisition positions. */
  stateChangeFloors?: Set<number>;
  sceneActorIds?: readonly EntityId[];
}

export function projectActorView(world: WorldSnapshot, actorIds: readonly EntityId[], options: ActorViewOptions = {}): ActorWorldView {
  const actors = [...new Set(actorIds.map(id => world.mergedEntities.get(id) ?? id))];
  const view: ActorWorldView = { actorIds: actors, spans: [], claims: new Map(), beliefs: [], meta: [],
    observations: [], stateSlots: new Map(), entities: new Map() };
  if (!actors.length) return view;
  const grants = new Map(actors.map(id => [id, new Set<SpanId>()]));
  const forgottenSpans = new Map(actors.map(id => [id, new Set<SpanId>()]));
  if (world.amnesiaCutoffs.size) for (const a of world.assertionHistory.values()) {
    if (a.scope.kind !== 'belief' || !grants.has(a.scope.holder)) continue;
    const cutoff = world.amnesiaCutoffs.get(a.scope.holder)?.get(a.claim);
    if (cutoff && comparePosition(a.acquiredAt, cutoff) <= 0) {
      const forgotten = forgottenSpans.get(a.scope.holder)!;
      a.evidence.forEach(id => forgotten.add(id));
    }
  }
  const revoked = new Set<string>();
  for (const id of world.retractions.keys()) {
    for (const observation of world.assertionHistory.get(id)?.observations ?? []) revoked.add(observation);
  }
  const denied = new Map(actors.map(id => [id, new Set<ClaimId>()]));
  const claimedSpans = new Set(world.evidenceClaimLinks.keys());
  for (const ids of options.originalEvidence?.values() ?? []) for (const id of ids) claimedSpans.add(id);
  for (const { claim, scope, evidence } of world.assertions.values()) {
    if (scope.kind === 'meta') for (const id of evidence) claimedSpans.add(id);
    if (scope.kind === 'belief' && scope.attitude !== 'accepts' && world.claims.get(claim)?.modality !== 'BELIEF') {
      denied.get(scope.holder)?.add(claim);
    }
  }
  const observations: Observation[] = [];
  const overheard = new Set<SpanId>();
  for (const o of world.observations.values()) {
    // 偷听者不一定在场，原场景角色也不能据此察觉偷听。
    if (o.via === 'overheard') o.evidence.forEach(id => overheard.add(id));
    if (!grants.has(o.observer)) continue;
    const cutoff = world.amnesiaCutoffs.get(o.observer)?.get(o.claim);
    if (cutoff && comparePosition(o.at, cutoff) <= 0) {
      o.evidence.forEach(id => forgottenSpans.get(o.observer)!.add(id));
      continue;
    }
    if (revoked.has(o.id) || denied.get(o.observer)?.has(o.claim) || options.excludedClaims?.has(o.claim)) continue;
    observations.push(o);
    o.evidence.forEach(id => grants.get(o.observer)!.add(id));
  }
  const personal: Assertion[] = [];
  for (const a of world.assertions.values()) {
    const s = a.scope;
    if (s.kind === 'world' || !grants.has(s.holder) || options.excludedClaims?.has(a.claim)) continue;
    personal.push(a);
    // 二阶判断本身不能授权所引用的片段。
    if (s.kind === 'belief') a.evidence.forEach(id => grants.get(s.holder)!.add(id));
  }
  // 只由尚有效的公开证据推定同一来源内的在场资格。受限授权不可向外扩散。
  // 部分擦除也标记整个来源。幸存片段仍须原有独立授权，禁止以该来源推定在场。
  const publicScene = (s: CognitiveSpan) => !isRestrictedSpan(s) && s.perception.audience === 'scene'
    && s.perception.channel !== 'internal' && !s.perception.recipients && !world.erasedSourceIds.has(s.sourceId) && !overheard.has(s.id);
  const presentInPublicSource = new Map(actors.map(id => [id, new Set<SourceId>()]));
  for (const o of observations) {
    if (o.via !== 'witness') continue;
    for (const spanId of o.evidence) {
      const s = world.spans.get(spanId);
      if (!s || !publicScene(s)
        || s.perception.excluded?.length || world.suppressedSpanIds.has(spanId) || world.erasedSpanIds.has(spanId)
        || forgottenSpans.get(o.observer)!.has(spanId) || options.excludedSpans?.has(spanId)) continue;
      presentInPublicSource.get(o.observer)!.add(s.sourceId);
    }
  }
  // 先独立裁决感知与一阶知识。混合片段被拒绝时仍保留已经获准的结构化命题。
  const perceived = new Map(actors.map(id => [id, new Set<SpanId>()]));
  const known = new Map(actors.map(id => [id, new Set<ClaimId>()]));
  for (const s of world.spans.values()) {
    if (world.suppressedSpanIds.has(s.id) || world.erasedSpanIds.has(s.id)) continue;
    const erasedSource = world.erasedSourceIds.has(s.sourceId);
    if (erasedSource && !world.sources.get(s.sourceId)?.privacyErased) continue;
    const p = s.perception;
    const isPublic = publicScene(s);
    // 同源目击只补充未绑定命题或观察的公开描写，转述不授予原文。
    const publicDescription = isPublic && !p.excluded?.length && !claimedSpans.has(s.id);
    const publicQuestion = options.liveUserMessages && s.role === 'user';
    for (const id of actors) {
      if (p.excluded?.includes(id) || p.audience === 'unknown') continue;
      const granted = grants.get(id)!.has(s.id);
      if (!granted && (forgottenSpans.get(id)!.has(s.id) || erasedSource || overheard.has(s.id))) continue;
      const allowed = p.audience === 'self' ? p.recipients?.includes(id) ?? s.speaker === id
        : p.audience === 'explicit' || p.recipients ? p.recipients?.includes(id)
        : granted || publicDescription && (publicQuestion || options.sceneActorIds?.includes(id) || presentInPublicSource.get(id)!.has(s.sourceId));
      if (allowed) perceived.get(id)!.add(s.id);
    }
  }
  const seenBy = (id: EntityId, ids: SpanId[]) => ids.every(span => perceived.get(id)!.has(span));
  const observed = observations.filter(o => seenBy(o.observer, o.evidence));
  for (const o of observed) known.get(o.observer)!.add(o.claim);
  for (const a of personal) {
    if (a.scope.kind !== 'belief' || a.scope.attitude !== 'accepts' || !seenBy(a.scope.holder, a.evidence)) continue;
    known.get(a.scope.holder)!.add(a.claim);
  }
  // A leaked restatement is not an independent source of the prerequisite.
  const confirmed = new Map(actors.map(id => [id, new Set(known.get(id))]));
  for (const { claim, scope } of personal) {
    if (scope.kind === 'belief' && scope.attitude !== 'accepts') confirmed.get(scope.holder)!.delete(claim);
  }
  const checked = new Map(actors.map(id => [id, new Map<ClaimId, boolean>()]));
  const authorized = (holder: EntityId, claim: ClaimId): boolean => {
    const cache = checked.get(holder)!;
    if (cache.has(claim)) return cache.get(claim)!;
    cache.set(claim, false); // A cycle cannot supply its own evidence.
    const allowed = !options.excludedClaims?.has(claim) && requiredKnowledgeClaims(world.claims.get(claim))
      .every(id => confirmed.get(holder)!.has(id) && authorized(holder, id));
    cache.set(claim, allowed);
    return allowed;
  };
  const blocked = new Set<SpanId>(options.excludedSpans);
  // 共用证据仍可支持未遗忘的结构化事实，但不能再交付整段原文。
  for (const ids of forgottenSpans.values()) for (const id of ids) blocked.add(id);
  const sharedKnowledge = (claim: ClaimId) => actors.every(id => known.get(id)!.has(claim) && authorized(id, claim));
  for (const [claim, spans] of options.originalEvidence ?? []) {
    if (sharedKnowledge(claim)) continue;
    for (const span of spans) blocked.add(span);
  }
  for (const [span, claims] of world.evidenceClaimLinks) {
    for (const claim of claims) {
      if (sharedKnowledge(claim)) continue;
      blocked.add(span);
      break;
    }
  }
  for (const [span, groups] of world.transmissionEvidenceAudiences) {
    for (const allowed of groups.values()) {
      if (actors.every(id => allowed.has(id))) continue;
      blocked.add(span);
      break;
    }
  }
  const visibleIds = new Set<SpanId>();
  const sequences = new Map<number, number>();
  for (const s of [...world.spans.values()].sort((a, b) => comparePosition(spanPosition(a), spanPosition(b)))) {
    if (!actors.every(id => perceived.get(id)!.has(s.id))) continue;
    options.perceivedSpanIds?.add(s.id);
    if (blocked.has(s.id)) continue;
    visibleIds.add(s.id);
    options.visibleSpanIds?.add(s.id);
    const sequence = sequences.get(s.floorId) ?? 0;
    sequences.set(s.floorId, sequence + 1);
    view.spans.push({ floorId: s.floorId, sequence, role: s.role, kind: s.kind, text: s.text, speaker: s.speaker });
  }

  function entity(id: EntityId) {
    let known = view.entities.get(id);
    if (!known) {
      known = { id, knownAliases: [], knownTraits: [], knownIdentities: [] };
      view.entities.set(id, known);
    }
    return known;
  }
  const named = new Set<EntityId>();
  for (const m of world.mentions) {
    if (!visibleIds.has(m.spanId)) continue;
    const known = entity(m.entityId);
    if (m.mentionKind === 'canonical' && !named.has(m.entityId)) {
      if (known.knownName && known.knownName !== m.surface) known.knownAliases.push(known.knownName);
      known.knownAliases = known.knownAliases.filter(name => name !== m.surface);
      known.knownName = m.surface;
      named.add(m.entityId);
    } else if (!known.knownName) known.knownName = m.surface;
    else if (known.knownName !== m.surface && !known.knownAliases.includes(m.surface)) known.knownAliases.push(m.surface);
  }
  function expose(id: ClaimId, floor: number) {
    const { subject, predicate, value, actorIds, targetIds } = world.claims.get(id)!;
    if (predicate !== 'event') options.stateChangeFloors?.add(floor);
    if (predicate === 'event' && value.kind === 'text' && world.erasedSpanIds.size) {
      // 共享原文已移除，只能从仍可见的结构化事实中恢复参与者的称呼。
      for (const participant of [...actorIds ?? [], ...targetIds ?? []]) {
        const name = world.entities.get(participant)?.canonicalName;
        if (name && value.value.includes(name)) entity(participant).knownName ??= name;
      }
    }
    view.claims.set(id, { id, subject, predicate, value });
    entity(subject);
    if (value.kind === 'entity') entity(value.id);
    return { subject, predicate, value };
  }
  const common = (records: { holder: EntityId; key: string }[]) => {
    const groups = new Map<string, Set<EntityId>>();
    for (const { key, holder } of records) {
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key)!.add(holder);
    }
    return (key: string) => groups.get(key)?.size === actors.length;
  };
  const observationKey = (o: Observation) => JSON.stringify([o.claim, o.via, o.informant]);
  const sharedObservation = common(observed.map(o => ({ holder: o.observer, key: observationKey(o) })));
  for (const o of observed) {
    if (!sharedObservation(observationKey(o)) || !actors.every(id => authorized(id, o.claim))) continue;
    const { claim, observer, via, informant } = o;
    expose(claim, o.at.floorOrder);
    view.observations.push({ claim, observer, via, informant });
  }
  const visible: (VisibleAssertion & { key: string; holder: EntityId; floor: number })[] = [];
  const ungrounded = new Set<string>();
  for (const { claim, scope, evidence, acquiredAt } of personal) {
    if (scope.kind === 'world') continue;
    // 可观察反应仅证明二阶判断，不可借此暴露原命题或授予反应片段全文。
    if (scope.kind === 'meta' ? !known.get(scope.holder)!.has(claim) : !seenBy(scope.holder, evidence)) continue;
    const key = JSON.stringify(scope.kind === 'meta' ? [claim, scope.subject, scope.assumed] : [claim, scope.attitude]);
    if (scope.kind === 'belief' && scope.attitude !== 'accepts' && !evidence.length && !known.get(scope.holder)!.has(claim)) {
      ungrounded.add(key);
    }
    visible.push({ claim, scope, key, holder: scope.holder, floor: acquiredAt.floorOrder });
  }
  const shared = common(visible);
  for (const { key, claim, scope, floor } of visible) {
    if (!shared(key) || !actors.every(id => authorized(id, claim))) continue;
    if (scope.kind === 'meta') {
      view.meta.push({ claim, scope });
      continue;
    }
    view.beliefs.push({ claim, scope });
    // 无观察的纯猜测只携带命题引用，不能反向授权原文或实体。
    if (ungrounded.has(key) || denied.get(scope.holder)?.has(claim)) continue;
    const { subject, predicate, value } = expose(claim, floor);
    if (scope.attitude !== 'accepts') continue;
    const subjectView = entity(subject);
    if (predicate === 'trait' && !subjectView.knownTraits.some(v => propValuesEqual(v, value))) subjectView.knownTraits.push(value);
    if (predicate === 'same_identity' && value.kind === 'entity' && !subjectView.knownIdentities.includes(value.id)) {
      subjectView.knownIdentities.push(value.id);
      entity(value.id).knownIdentities.push(subject);
    }
    if (getPredicateSpec(predicate).cardinality === 'single') {
      view.stateSlots.set(JSON.stringify([subject, predicate, claimScope(world.claims.get(claim)!)]), { subject, predicate, value, claim });
    }
  }
  return structuredClone(view);
}

export interface BeliefDifference {
  kind: 'stale' | 'unaware' | 'false_belief';
  worldClaim: ClaimId;
  beliefClaim?: ClaimId;
}

/** 仅供作者与哨兵使用。 */
export function compareWorldVsActorBeliefs(world: WorldSnapshot, actorId: EntityId): BeliefDifference[] {
  const actor = world.mergedEntities.get(actorId) ?? actorId;
  const beliefs = new Map<ClaimId, Assertion>(), facts: Assertion[] = [];
  for (const a of world.assertions.values()) {
    if (a.scope.kind === 'world') facts.push(a);
    if (a.scope.kind === 'belief' && a.scope.holder === actor) beliefs.set(a.claim, a);
  }
  const differences: BeliefDifference[] = [];
  for (const fact of facts) {
    const c = world.claims.get(fact.claim)!;
    const slot = world.stateSlots.get(slotKey(`belief:${actor}`, c.subject, c.predicate, claimScope(c)));
    const belief = beliefs.get(c.id) ?? (slot && beliefs.get(slot.claim));
    if (!belief || belief.scope.kind !== 'belief') {
      differences.push({ kind: 'unaware', worldClaim: c.id });
      continue;
    }
    if (belief.scope.attitude === 'accepts' && (belief.claim === c.id || (slot && propValuesEqual(slot.value, c.value)))) continue;
    const stale = belief.scope.attitude === 'accepts' && comparePosition(belief.acquiredAt, fact.acquiredAt) < 0
      && [...world.assertionHistory.values()].some(a => a.scope.kind === 'world' && a.claim === belief.claim);
    differences.push({ kind: stale ? 'stale' : 'false_belief', worldClaim: c.id, beliefClaim: belief.claim });
  }
  return differences;
}

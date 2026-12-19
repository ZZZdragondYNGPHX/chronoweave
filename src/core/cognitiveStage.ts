import type {
  ActionableLoopStatus, CharacterEpistemicLane, CognitiveStageSnapshot, CovenantRecord, ProjectedCovenantState,
  ReconciledFactUpdate, RelationalTrajectory, StageDeliveryRecord,
} from '../types/covenant';
import { isPendingLoop, type EntityNode, type OpenLoopInfo, type ProjectedGraph } from '../types/graph';
import type { RecallIntent, RecallPerspective, RecallSnapshot } from '../types/recall';
import { isCovenantStageEnabledForChat, type CovenantStageSettings } from '../types/settings';
import { contradictedEvent, covenantBreakEvidence, independentlyLearned, isParticipantVisibleToAudience, isPlayerEntity, knowsCovenantMeaning,
  matchForegroundCovenant, offerExpired, replayCovenantHistory, witnessedOffer } from './covenantEngine';
import { containsSecretText, filterByPerspective, normalizeSecretText, type PerspectiveExclusions } from './epistemic';
import { requiresIsolatedGeneration, resolveAccessPolicy, type AccessPolicy, type AccessPolicyInput } from './epistemicPolicy';
import { projectActorView, requiredKnowledgeClaims, type ActorWorldView, type WorldSnapshot } from './cognitive';
import { sliceProjectedGraphAsOfFloor } from './temporal';
import { resolveSimulationStage } from './tensionEngine';
import { EntityTrie, normalizeForIndex, tokenizeText } from './tokenizer';
import { evaluateNarrativePacing, type NarrativeView, type NarrativeVisibleTurn, type NarrativeAuthorizedBeliefTension,
  type NarrativeAuthorizedMeta } from './narrativePacing';
import { estimateTokens } from './wireEncoder';

interface StageTurnEvidence {
  generationType?: NarrativeView['generationKind'];
  hasRerollAnchor?: boolean;
  recentVisibleTurns?: readonly NarrativeVisibleTurn[];
  erasedFloors?: ReadonlySet<number>;
  hiddenFloorIds?: readonly number[];
}

export interface TurnStageContextInput extends AccessPolicyInput, StageTurnEvidence {
  policy?: AccessPolicy;
  maskedSentExclusions?: PerspectiveExclusions;
  truncatedGraph?: ProjectedGraph;
  queryText: string;
  recentTexts: readonly string[];
  initialIntent?: RecallIntent;
  covenants?: ProjectedCovenantState | null;
  currentFloorDeliveries?: readonly StageDeliveryRecord[];
}

export interface TurnStageContext extends StageTurnEvidence {
  policy: AccessPolicy;
  effectiveMaxFloor: number;
  speakerEntityId?: string;
  speakerName?: string;
  draftedSpeakerName?: string;
  onstageEntityIds: string[];
  perspective: RecallPerspective;
  asOfFloor?: number;
  epistemicHiddenIds: ReadonlySet<string>;
  perspectiveView: StagePerspectiveView;
  playerEntityIds: ReadonlySet<string>;
  userName?: string;
  currentFloorDeliveries?: readonly StageDeliveryRecord[];
}

export interface CompileCognitiveStageInput extends StageTurnEvidence {
  sharedOnlyFallback?: boolean;
  suppressNarrativeBeat?: boolean;
  chatId: string;
  turnContext: TurnStageContext;
  authorityGraph: ProjectedGraph;
  recallSnapshot?: RecallSnapshot | null;
  covenants?: ProjectedCovenantState | null;
  covenantSettings: CovenantStageSettings;
  queryText: string;
  recentTexts: readonly string[];
  userName?: string;
  currentFloorDeliveries?: readonly StageDeliveryRecord[];
}

class StagePerspectiveView {
  readonly actorView?: ActorWorldView;
  readonly stateChangeFloors = new Set<number>();
  readonly excludedIds = new Set<string>();
  private readonly restrictedFacts: ReadonlySet<string>;
  readonly secretTerms: ReadonlySet<string>;
  readonly secretFloors: ReadonlySet<number>;
  readonly breakEvidence: ReadonlySet<string>;
  readonly sanitizedEntities: Map<string, EntityNode>;
  readonly events: ProjectedGraph['events'];
  readonly edges: ProjectedGraph['edges'];
  readonly timeline: ProjectedGraph['timeline'];

  constructor(graph: ProjectedGraph, perspective: RecallPerspective, floor?: number, erasedFloors?: ReadonlySet<number>,
    exclusions?: PerspectiveExclusions) {
    this.breakEvidence = covenantBreakEvidence(graph);
    if (perspective.mode === 'omniscient') {
      this.sanitizedEntities = graph.entities;
      this.events = graph.events;
      this.edges = graph.edges;
      this.timeline = graph.timeline;
      this.restrictedFacts = new Set();
      this.secretTerms = new Set();
      this.secretFloors = new Set();
      return;
    }
    const view = filterByPerspective(graph, perspective, {
      events: [...graph.events.values()], edges: [...graph.edges.values()], entities: [...graph.entities.values()], asOfFloor: floor, erasedFloors,
    }, { stateChangeFloors: this.stateChangeFloors, ...exclusions });
    this.actorView = view.actorView;
    this.sanitizedEntities = new Map(view.entities!.map(entity => [entity.id, entity]));
    this.events = new Map(view.events!.map(event => [event.id, event]));
    this.edges = new Map(view.edges!.map(edge => [edge.id, edge]));
    this.timeline = view.timeline;
    this.restrictedFacts = view.restrictedFacts;
    this.secretTerms = view.secretTerms;
    this.secretFloors = view.secretFloors;
    for (const item of view.excludedItems) this.excludedIds.add(item.id);
    for (const id of graph.world?.retractions.keys() ?? []) this.excludedIds.add(id);
    // Entities and loop IDs are independent dependency keys in the world channel.
    for (const id of graph.entities.keys()) if (!this.sanitizedEntities.has(id)) this.excludedIds.add(id);
    for (const event of graph.events.values()) {
      if (event.openLoop && !this.events.get(event.id)?.openLoop) this.excludedIds.add(event.openLoop.id);
    }
  }

  get containsSecretText() {
    return (text: string) => {
      if (containsSecretText(this.secretTerms, text)) return true;
      if (!this.restrictedFacts.size) return false;
      const normalized = normalizeSecretText(text);
      for (const fact of this.restrictedFacts) if (normalized.includes(fact)) return true;
      return false;
    };
  }
}

function graphAtFloor(graph: ProjectedGraph, floor?: number) {
  return floor !== undefined && floor >= 0 && graph.activeFloorSwipes.some(path => path.floorId > floor)
    ? sliceProjectedGraphAsOfFloor(graph, floor, { preserveDeletions: true }) : graph;
}

export function resolvePerspectiveView(graph: ProjectedGraph, perspective: RecallPerspective, floor?: number,
  historical = graphAtFloor(graph, floor), erasedFloors?: ReadonlySet<number>, exclusions?: PerspectiveExclusions) {
  const view = new StagePerspectiveView(historical, perspective, floor, erasedFloors, exclusions);
  if (perspective.mode === 'character' && historical !== graph) {
    for (const id of graph.entities.keys()) if (!historical.entities.has(id)) view.excludedIds.add(id);
    for (const id of graph.edges.keys()) if (!historical.edges.has(id)) view.excludedIds.add(id);
    for (const event of graph.events.values()) if (!historical.events.has(event.id)) {
      view.excludedIds.add(event.id);
      if (event.openLoop) view.excludedIds.add(event.openLoop.id);
    }
  }
  return view;
}

export function collectEpistemicHiddenIds(graph: ProjectedGraph, perspective: RecallPerspective, asOfFloor?: number): ReadonlySet<string> {
  return resolvePerspectiveView(graph, perspective, asOfFloor).excludedIds;
}

export function resolveTurnStageContext(input: TurnStageContextInput): TurnStageContext {
  const { authorityGraph, effectiveMaxFloor, initialIntent } = input;
  const bound = initialIntent?.timeConstraint?.asOfFloor ?? initialIntent?.timeConstraint?.toFloor;
  const asOfFloor = bound === undefined ? undefined : Math.min(effectiveMaxFloor, bound);
  const floor = asOfFloor ?? effectiveMaxFloor;
  const graph = graphAtFloor(authorityGraph, floor);
  const cast = [...graph.entities.values()].filter(entity => entity.kind === 'character' && entity.firstFloor <= floor);
  const playerEntityIds = new Set(cast.filter(entity => isPlayerEntity(entity, input.userName)).map(entity => entity.id));
  const policy = input.policy ?? resolveAccessPolicy(input);
  const { perspective, speakerEntityId } = policy;
  const perspectiveView = resolvePerspectiveView(authorityGraph, perspective, floor, graph, input.erasedFloors, input.maskedSentExclusions);
  const sceneGraph = perspective.mode === 'character' ? { ...graph, events: perspectiveView.events, floorActiveEntityIds: undefined } : authorityGraph;
  const { onstageEntityIds } = resolveSimulationStage(sceneGraph, effectiveMaxFloor);
  if (policy.mode === 'scene_partitioned') {
    for (const id of onstageEntityIds) if (!playerEntityIds.has(id)) onstageEntityIds.delete(id);
  }
  for (const id of policy.onstageNpcIds) onstageEntityIds.add(id);
  const speakerName = speakerEntityId && perspectiveView.sanitizedEntities.get(speakerEntityId)?.name;
  return {
    effectiveMaxFloor, policy, speakerEntityId, speakerName,
    ...(input.draftedSpeakerName?.trim() ? { draftedSpeakerName: speakerName ?? input.draftedSpeakerName.trim() } : {}),
    onstageEntityIds: [...onstageEntityIds].filter(id => perspectiveView.sanitizedEntities.has(id)), perspective,
    playerEntityIds, userName: input.userName, currentFloorDeliveries: input.currentFloorDeliveries,
    ...(asOfFloor !== undefined ? { asOfFloor } : {}),
    perspectiveView, epistemicHiddenIds: perspectiveView.excludedIds,
    generationType: input.generationType, recentVisibleTurns: input.recentVisibleTurns, hasRerollAnchor: input.hasRerollAnchor,
    erasedFloors: input.erasedFloors, hiddenFloorIds: input.hiddenFloorIds,
  };
}

const compact = (text: string, max = 48) => {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('');
};

// The classifier and the stage must see exactly the same pending offers, including at a historical cut.
export function projectVisibleCovenant(record: CovenantRecord,
  turn: Pick<TurnStageContext, 'perspective' | 'effectiveMaxFloor' | 'asOfFloor' | 'erasedFloors'> & {
    perspectiveView: Pick<StagePerspectiveView, 'events' | 'edges' | 'sanitizedEntities' | 'secretFloors' | 'breakEvidence'>;
  }, hiddenFloors: ReadonlySet<number>) {
  const { perspective, perspectiveView: view } = turn;
  const floor = turn.asOfFloor ?? turn.effectiveMaxFloor;
  const viewers = perspective.mode === 'character' ? perspective.entityIds ?? [] : undefined;
  const visibleFloor = (id: number) => id <= floor && !hiddenFloors.has(id) && !turn.erasedFloors?.has(id) && !view.secretFloors.has(id);
  const eventVisible = (id: string) => {
    const event = view.events.get(id);
    return !!event && visibleFloor(event.floorId);
  };
  const origin = record.source?.floorId ?? record.sourcePath?.at(-1)?.floorId ?? -1;
  const originVisible = visibleFloor(origin) && record.sourceEventIds.every(eventVisible);
  if (record.vetoed || origin > floor || turn.erasedFloors?.has(origin)
    || !originVisible && !viewers
    || record.requiredStateEdgeIds?.some(id => {
      const edge = view.edges.get(id);
      return !edge || !visibleFloor(edge.sourceFloor) || edge.invalidAtFloor !== undefined && visibleFloor(edge.invalidAtFloor);
    })) return;
  if (!viewers) {
    const offer = record.pendingOffer;
    if (record.lifecycle === 'broken' || record.lifecycle === 'retired' || offer && !visibleFloor(offer.offeredAtFloor)
      || record.history.some(entry => entry.outcome !== 'observed_signal' && entry.outcome !== 'learned' && !visibleFloor(entry.floorId))) return;
    return record;
  }
  const closed = record.lifecycle === 'broken' || record.lifecycle === 'retired';
  if (closed) {
    if (record.manualClosureFloor !== undefined) {
      if (visibleFloor(record.manualClosureFloor)) return;
    } else {
      const automatic = record.lifecycle === 'broken' && (record.sourceEventIds.some(id => view.breakEvidence.has(id))
        || record.requiredStateEdgeIds?.some(id => view.breakEvidence.has(id)));
      if (!automatic) return;
    }
  }
  // A contradiction only breaks the agreement for observers of both facts.
  if (record.lifecycle === 'broken') for (const edge of view.edges.values()) {
    if (!visibleFloor(edge.sourceFloor) || edge.validFromFloor > floor || edge.invalidAtFloor !== undefined && edge.invalidAtFloor <= floor) continue;
    const id = contradictedEvent(edge, view.events);
    if (id && record.sourceEventIds.includes(id) && eventVisible(edge.fromId) && eventVisible(edge.toId)) return;
  }
  const participants = record.participants.filter(person => view.sanitizedEntities.has(person.entityId)
    && (person.status !== 'originator' || originVisible && visibleFloor(person.acquiredAtFloor)
      && (!record.sourceEventIds.length || viewers.includes(person.entityId) || !!person.sourceEventId && eventVisible(person.sourceEventId)))
    && isParticipantVisibleToAudience(record, person, viewers, eventVisible, floor));
  if (!viewers.length || !viewers.every(id => participants.some(person => person.entityId === id
    && visibleFloor(person.acquiredAtFloor) && knowsCovenantMeaning(person.status)
    && (originVisible || independentlyLearned(record, person, eventVisible))
    && (!person.sourceEventId || eventVisible(person.sourceEventId))))) return;
  const known = new Set(participants.map(person => person.entityId));
  const included = (id: string) => known.has(id);
  const offer = record.pendingOffer;
  // 亲眼看见后来的发起不代表知道谁曾参与缔约。
  if (!originVisible && offer && view.sanitizedEntities.has(offer.offeredByEntityId)
    && witnessedOffer(record, eventVisible)) {
    known.add(offer.offeredByEntityId);
  }
  const hiddenOffer = !!offer && (!visibleFloor(offer.offeredAtFloor) || !included(offer.offeredByEntityId));
  const projected = replayCovenantHistory(record, floor, entry => {
    const actor = entry.actorId ?? (entry.outcome === 'initiated' ? record.initiatorIds[0] : undefined);
    return visibleFloor(entry.floorId) && (!actor || included(actor)) && (!entry.responderId || included(entry.responderId))
      && (entry.evidenceEventId ? eventVisible(entry.evidenceEventId)
        : viewers.every(id => id === actor || id === entry.responderId));
  }, closed || hiddenOffer, visibleFloor);
  if (!projected) return;
  if (!originVisible) {
    projected.sourceEventIds = [];
    delete projected.originQuote;
    projected.sceneCues = [];
    projected.triggerContext = '';
  }
  projected.initiatorIds = originVisible ? record.initiatorIds.filter(included) : [];
  projected.participants = participants.map(({ sourcePath, ...person }) => {
    if (!person.sourceEventId || !eventVisible(person.sourceEventId)) {
      delete person.sourceEventId;
      delete person.detail;
    }
    return person;
  });
  const awareness = record.originatorAwareness?.filter(row => visibleFloor(row.floorId) && row.awareness !== 'unaware'
    && viewers.every(id => id === row.originatorId) && included(row.thirdPartyId)
    && (!row.evidenceEventId || eventVisible(row.evidenceEventId)));
  if (awareness?.length) projected.originatorAwareness = awareness;
  else delete projected.originatorAwareness;
  return projected;
}

function visibleCovenants(input: CompileCognitiveStageInput, floor: number) {
  const { covenants, turnContext } = input;
  if (!covenants || covenants.chatId !== input.chatId) return;
  const hiddenFloors = new Set([...(turnContext.hiddenFloorIds ?? []), ...(input.recallSnapshot?.truncationPlan.hiddenFloorIds ?? [])]);
  const records = new Map<string, CovenantRecord>();
  for (const source of covenants.covenants.values()) {
    const record = projectVisibleCovenant(source, turnContext, hiddenFloors);
    if (!record) continue;
    // Offer expiry and delivery deduplication use the live turn, knowledge uses the requested cut.
    records.set(record.id, floor === input.turnContext.effectiveMaxFloor ? record
      : { ...record, participants: record.participants.filter(person => person.acquiredAtFloor <= floor) });
  }
  return { ...covenants, covenants: records };
}

interface Correction extends ReconciledFactUpdate {
  commitmentStatus?: OpenLoopInfo['commitmentStatus'];
  sourceFloorId: number;
  resolvedAtFloor: number;
}
function reconcileFacts(graph: ProjectedGraph, snapshot: RecallSnapshot | null | undefined, floor: number, turn: TurnStageContext) {
  const updates: Correction[] = [];
  if (!snapshot || snapshot.chatId !== graph.chatId) return updates;
  const sent = new Set(snapshot.truncationPlan.sentFloorIds);
  const truncated = new Set(snapshot.truncationPlan.truncatedFloorIds);
  const hiddenFloors = new Set(snapshot.truncationPlan.hiddenFloorIds);
  const knownFloors = turn.perspective.mode === 'character'
    ? new Set([...graph.events.values()].filter(event => event.modality === 'FACT').map(event => event.floorId)) : undefined;
  // Recall reopens only updates on sent floors. Correct exactly the records that reached the wire.
  const changed = (source: number, end: number | undefined): end is number =>
    end !== undefined && source < end && end <= floor && truncated.has(source) && sent.has(end) && !hiddenFloors.has(end)
    && (!knownFloors || (knownFloors.has(end) && !turn.perspectiveView.secretFloors.has(end)));
  for (const eventId of new Set([...snapshot.activatedEventIds, ...snapshot.bridgeEventIds])) {
    const event = graph.events.get(eventId), loop = event?.openLoop;
    if (!event || !loop || loop.status === 'open' || !changed(event.floorId, loop.resolvedAtFloor)) continue;
    updates.push({ kind: loop.status === 'resolved' ? 'resolved_loop' : 'broken_loop', eventId, summary: compact(loop.description),
      ...(loop.commitmentStatus && { commitmentStatus: loop.commitmentStatus }),
      floorId: loop.resolvedAtFloor, sourceFloorId: event.floorId, resolvedAtFloor: loop.resolvedAtFloor });
  }
  for (const edgeId of new Set(snapshot.activatedEdgeIds)) {
    const edge = graph.edges.get(edgeId);
    if (edge?.kind !== 'STATE' || !changed(edge.sourceFloor, edge.invalidAtFloor)) continue;
    updates.push({ kind: 'invalidated_state', edgeId, summary: compact(edge.label), floorId: edge.invalidAtFloor,
      sourceFloorId: edge.sourceFloor, resolvedAtFloor: edge.invalidAtFloor });
  }
  return updates;
}

function correctionText({ kind, sourceFloorId, summary, resolvedAtFloor, commitmentStatus }: Correction) {
  if (commitmentStatus === 'cancelled' || commitmentStatus === 'superseded' || commitmentStatus === 'expired') {
    const reason = { cancelled: '已取消', superseded: '已由新约定取代', expired: '已过期失效' }[commitmentStatus];
    return `已结案：f${sourceFloorId}「${summary}」于 f${resolvedAtFloor} ${reason}`;
  }
  const fact = `f${sourceFloorId}「${summary}」已于 f${resolvedAtFloor}`;
  if (kind === 'resolved_loop') return `已结案：${fact} 兑现，勿重复索要或重启`;
  if (kind === 'broken_loop') return `已破局：${fact} 违约/失效`;
  return `已变更：${fact} 结束，不再按旧状态演绎`;
}

function epistemicLanes(graph: ProjectedGraph, ids: string[], restricted: boolean, floor: number, authorized?: ActorWorldView) {
  const lanes: { lane: CharacterEpistemicLane; text: string; details: string }[] = [];
  const holders = new Set<string>();
  for (const a of graph.world?.assertions.values() ?? []) if (a.scope.kind === 'meta') holders.add(a.scope.holder);
  const targets = { MISBELIEVES: 'misbelievedEventIds', CONCEALS: 'concealedEventIds', KNOWS: 'knownEventIds' } as const;
  const evidence = [...graph.edges.values()].filter(edge => edge.kind in targets && edge.sourceFloor <= floor
    && edge.validFromFloor <= floor && (edge.invalidAtFloor === undefined || edge.invalidAtFloor > floor))
    .sort((a, b) => b.sourceFloor - a.sourceFloor);
  for (const entityId of ids) {
    const actor = graph.entities.get(entityId);
    if (actor?.kind !== 'character' || !actor.name || (actor.name === actor.id && /^E_[\da-f]{10}/i.test(actor.id))) continue;
    const name = actor.name;
    const lane: CharacterEpistemicLane = { entityId, name, knownEventIds: [], unawareEventIds: [],
      misbelievedEventIds: [], concealedEventIds: [], evidenceEdgeIds: [] };
    const mistaken: string[] = [], concealed: string[] = [];
    for (const edge of evidence) {
      if (edge.fromId !== entityId) continue;
      const target = graph.events.get(edge.toId);
      const key = targets[edge.kind as keyof typeof targets];
      if (lane[key].includes(edge.toId)) continue;
      lane[key].push(edge.toId);
      lane.evidenceEdgeIds.push(edge.id);
      if (edge.kind === 'KNOWS') continue;
      const label = edge.label === edge.kind ? '' : edge.label;
      const atom = target?.atom || graph.entities.get(edge.toId)?.name;
      // MISBELIEVES may point to objective truth. Only the belief itself describes the actor's mistake.
      const text = edge.kind === 'MISBELIEVES' && target?.modality !== 'BELIEF'
        ? edge.detail || label : atom || label;
      if (!text || text === edge.toId) continue;
      if (edge.kind === 'MISBELIEVES') mistaken.push(`相信「${compact(text)}」`);
      if (edge.kind === 'CONCEALS') concealed.push(`正隐瞒「${compact(text)}」`);
    }
    const parts = [...mistaken, ...concealed];
    if (graph.world && holders.has(entityId) && (!restricted || ids.length === 1)) {
      const view = authorized ?? projectActorView(graph.world, [entityId]);
      parts.push(...metaLines(view, positiveClaims(view, graph.world, graph)));
    }
    const text = restricted
      ? `当前视角（${name}）：仅依据该角色已亲历或明确获知的记忆与现场已公开言行行动${parts.length ? '；' + parts.join('｜') : ''}`
      : `${name}（当前可知范围）：仅依据该角色已亲历或明确获知的事实与互动推进演绎${parts.length ? '；' + parts.join('｜') : ''}`;
    lanes.push({ lane, text, details: [name, ...parts].join('｜') });
    if (lanes.length === 4) break;
  }
  return lanes;
}

interface StageLoop extends ActionableLoopStatus {
  status: 'ready' | 'overdue' | 'maturing';
  floorId: number;
  reason: string;
}
function actionableLoops(graph: ProjectedGraph, input: CompileCognitiveStageInput, floor: number, authority: ProjectedGraph) {
  const onstage = new Set(input.turnContext.onstageEntityIds);
  const scene = [...graph.events.values()].filter(event => event.floorId === floor).map(event => event.sceneTag);
  const text = normalizeForIndex([input.queryText, ...input.recentTexts.slice(-2), ...scene].join(' '));
  const terms = new Set(tokenizeText(text).tokens.filter(token => token.length > 1));
  const stageNames = new EntityTrie([...graph.entities.values()].filter(entity => onstage.has(entity.id)));
  const clocks = graph.timeline?.floorClocks;
  const now = clocks?.get(floor) ?? [...(clocks?.values() ?? [])].filter(clock => clock.floorId <= floor).sort((a, b) => b.floorId - a.floorId)[0];
  const loops: StageLoop[] = [];
  for (const event of graph.events.values()) {
    const loop = event.openLoop;
    if (!loop || input.turnContext.epistemicHiddenIds.has(loop.id)
      || !(input.turnContext.perspective.mode === 'character' ? isPendingLoop(loop)
        : isPendingLoop(authority.events.get(event.id)?.openLoop, authority.world?.commitments.get(event.id)))) continue;
    const condition = normalizeForIndex(loop.triggerCondition.trim());
    const start = clocks?.get(event.floorId);
    const absolute = condition.match(/(?:第|d)\s*(\d+)(?:天|日)?/);
    const relative = condition.match(/(\d+)\s*[天日]后/);
    const days = relative ? Number(relative[1]) : /明[天日]|次日/.test(condition) ? 1 : undefined;
    const day = absolute ? Number(absolute[1]) : days !== undefined && start ? start.day + days : undefined;
    let status: StageLoop['status'] = 'maturing', reason = '';
    if (day !== undefined && now && (!start || start.phase === now.phase) && now.day >= day) {
      status = now.day > day ? 'overdue' : 'ready';
      reason = status === 'overdue' ? `期限 D${day}，当前 ${now.label}` : `当前 ${now.label}`;
    } else if (!absolute && days === undefined) {
      const anchor = graph.timeline?.currentAnchorLabel;
      const named = stageNames.match(condition)[0];
      const keyword = tokenizeText(condition).tokens.find(token => terms.has(token));
      if (anchor && condition.includes(normalizeForIndex(anchor))) reason = `已到${anchor}`;
      else if (now?.slot && condition.includes(now.slot)) reason = `当前 ${now.label}`;
      else if (condition && text.includes(condition)) reason = compact(loop.triggerCondition);
      else if (named) reason = `${named.canonicalName}在场`;
      else if (keyword) reason = `场景提及「${keyword}」`;
      if (reason) status = 'ready';
    }
    if (status === 'maturing' && ![...event.actorIds, ...event.targetIds].some(id => onstage.has(id))) continue;
    const score = ({ ready: 3, overdue: 2, maturing: 1 })[status] + event.salience * 0.1;
    loops.push({ eventId: event.id, loopId: loop.id, floorId: event.floorId, description: loop.description,
      triggerCondition: loop.triggerCondition, status, reason, score });
  }
  let maturing = 0;
  return loops.sort((a, b) => b.score - a.score || b.floorId - a.floorId || a.eventId.localeCompare(b.eventId))
    .filter(loop => loop.status !== 'maturing' || ++maturing <= 2);
}

function loopText({ status, floorId, description, reason }: StageLoop) {
  const fact = `f${floorId}「${compact(description)}」`;
  if (status === 'ready') return `可自然兑现：${fact}（条件已触及：${reason}；保留玩家决定权）`;
  if (status === 'overdue') return `已逾期未履：${fact}（${reason}；可自然流露落空或催促感）`;
  return `临近铺垫：${fact}（仅可轻描淡写暗示，暂勿强行收束）`;
}

interface Milestone { floor: number; text: string; weight: number; eventId?: string; edgeId?: string }
function trajectories(graph: ProjectedGraph, actors: string[], covenants: ProjectedCovenantState | undefined,
  floor: number, restricted: boolean): RelationalTrajectory[] {
  const order = new Map(actors.map((id, index) => [id, index]));
  const pairs = new Map<string, { fromId: string; toId: string; points: Milestone[] }>();
  const add = (ids: string[], point: Milestone) => {
    const present = [...new Set(ids.filter(id => order.has(id)))].sort((a, b) => order.get(a)! - order.get(b)!);
    for (let i = 0; i < present.length; i++) for (let j = i + 1; j < present.length; j++) {
      const fromId = present[i], toId = present[j], key = JSON.stringify([fromId, toId]);
      const pair = pairs.get(key) ?? { fromId, toId, points: [] };
      pair.points.push(point);
      pairs.set(key, pair);
    }
  };
  for (const event of graph.events.values()) {
    if (event.salience < 0.5 && !event.locked && !event.openLoop) continue;
    add([...event.actorIds, ...event.targetIds], { floor: event.floorId, text: event.atom, weight: event.salience, eventId: event.id });
  }
  for (const edge of graph.edges.values()) {
    if (edge.kind === 'STATE') add([edge.fromId, edge.toId], { floor: edge.sourceFloor, text: edge.label, weight: 1, edgeId: edge.id });
  }
  const outcomes = { initiated: '发起', answered: '回应', intercepted: '截胡', missed: '错过', refused: '拒绝', modified: '变更', observed_signal: '看见信号', learned: '习得', revoked: '解除' };
  for (const record of covenants?.covenants.values() ?? []) for (const entry of record.history) {
    if (entry.floorId > floor || !entry.actorId || !entry.responderId) continue;
    if (restricted && (entry.outcome === 'observed_signal' || entry.outcome === 'learned')) continue;
    if (restricted && (!entry.evidenceEventId || !graph.events.has(entry.evidenceEventId))) continue;
    add([entry.actorId, entry.responderId], { floor: entry.floorId, text: `${outcomes[entry.outcome]}「${record.title}」`,
      weight: 1, eventId: entry.evidenceEventId });
  }
  const result: RelationalTrajectory[] = [];
  for (const { fromId, toId, points } of [...pairs.values()].sort((a, b) => order.get(a.fromId)! - order.get(b.fromId)!
    || order.get(a.toId)! - order.get(b.toId)!)) {
    const sorted = points.sort((a, b) => a.floor - b.floor || b.weight - a.weight)
      .filter((point, i, all) => !i || point.floor !== all[i - 1].floor);
    if (sorted.length < 2) continue;
    const nodes = sorted.length <= 3 ? sorted
      : [sorted[0], sorted.slice(1, -1).sort((a, b) => b.weight - a.weight)[0], sorted.at(-1)!];
    const names = `${graph.entities.get(fromId)!.name}→${graph.entities.get(toId)!.name}`;
    result.push({ fromId, toId, summary: `${names}：${nodes.map(p => `f${p.floor}${compact(p.text, 30)}`).join(' → ')}`,
      eventIds: nodes.flatMap(p => p.eventId ? [p.eventId] : []), edgeIds: nodes.flatMap(p => p.edgeId ? [p.edgeId] : []) });
    if (result.length === 3) break;
  }
  return result;
}

const HEADER = 'ChronoWeave Stage | 本轮叙事舞台与角色正向心智锚定（仅呈现各角色真实可知内容，禁止替玩家做决定）';

interface CompiledStage extends CognitiveStageSnapshot {
  actionableLoops: StageLoop[];
  reconciledFacts: Correction[];
}

function stageSources(input: CompileCognitiveStageInput, historical: ProjectedGraph, pacing: boolean) {
  const { turnContext: turn, covenantSettings: settings } = input;
  const { effectiveMaxFloor, perspective, speakerEntityId, onstageEntityIds } = turn;
  const restricted = perspective.mode === 'character';
  const floor = turn.asOfFloor ?? effectiveMaxFloor;
  const view = turn.perspectiveView;
  const graph = { ...historical, entities: view.sanitizedEntities, events: view.events, edges: view.edges, timeline: view.timeline };
  const userName = input.userName ?? turn.userName;
  const actors = [...new Set([speakerEntityId, ...onstageEntityIds])].filter((id): id is string =>
    !!id && graph.entities.get(id)?.kind === 'character');
  const covenants = visibleCovenants(input, floor);
  let opportunity = null;
  if (covenants?.covenants.size && (!turn.draftedSpeakerName || speakerEntityId)) {
    const soleSpeaker = actors.filter(id => !turn.playerEntityIds.has(id) && !isPlayerEntity(graph.entities.get(id)!, userName)).length === 1;
    opportunity = matchForegroundCovenant({
      graph, covenants, currentFloor: effectiveMaxFloor, perspective, onstageEntityIds: onstageEntityIds.filter(id => graph.entities.has(id)),
      userName, playerEntityIds: turn.playerEntityIds, currentFloorDeliveries: input.currentFloorDeliveries ?? turn.currentFloorDeliveries,
      epistemicHiddenIds: turn.epistemicHiddenIds,
      speakerEntityId: restricted || turn.draftedSpeakerName || soleSpeaker ? speakerEntityId : undefined,
      queryText: input.queryText, recentTexts: input.recentTexts, proactiveInitiation: settings.proactiveInitiation,
    });
  }
  const hidden = (id: number) => view.secretFloors.has(id) || turn.erasedFloors?.has(id) || input.erasedFloors?.has(id);
  const sceneFloor = pacing && hidden(floor)
    ? historical.activeFloorSwipes.filter(p => p.floorId <= floor && !hidden(p.floorId)).at(-1)?.floorId ?? -1 : floor;
  const loops = actionableLoops(graph, input, sceneFloor, historical);
  return { graph, actors, covenants, opportunity, loops };
}

// Project before applying any delivery budget. Neither accepted lines nor delivery receipts
// for unrelated world items are evidence of narrative progress.
export function buildAuthorizedNarrativeView(input: CompileCognitiveStageInput,
  sources = stageSources(input, graphAtFloor(input.authorityGraph, input.turnContext.asOfFloor ?? input.turnContext.effectiveMaxFloor), true)): NarrativeView {
  const { turnContext: turn } = input;
  const { perspectiveView: view } = turn;
  const { graph, covenants, opportunity, loops } = sources;
  const audienceIds = [...new Set(turn.perspective.entityIds)];
  const actor = audienceIds.length === 1 ? audienceIds[0] : undefined;
  const floor = turn.asOfFloor ?? turn.effectiveMaxFloor;
  const hidden = new Set([...(turn.hiddenFloorIds ?? []), ...(input.recallSnapshot?.truncationPlan.hiddenFloorIds ?? [])]);
  const visible = (id: number) => id <= floor && !hidden.has(id) && !view.secretFloors.has(id)
    && !turn.erasedFloors?.has(id) && !input.erasedFloors?.has(id);
  const turns = new Map<number, NarrativeVisibleTurn>();
  for (const t of input.recentVisibleTurns ?? turn.recentVisibleTurns ?? []) {
    if (!visible(t.floorId)) continue;
    turns.set(t.floorId, { floorId: t.floorId, role: t.role, text: t.text, extracted: t.extracted,
      ...(t.sceneTag && { sceneTag: t.sceneTag }), ...(t.changes && { changes: [...t.changes] }) });
  }
  let asOfFloor = -1, latestExtractedFloor = -1;
  const observeFloor = (floorId: number) => {
    if (!visible(floorId)) return;
    asOfFloor = Math.max(asOfFloor, floorId);
    if (graph.floorDeltaStatus.get(floorId) === 'ok') latestExtractedFloor = Math.max(latestExtractedFloor, floorId);
  };
  for (const id of turns.keys()) observeFloor(id);
  for (const span of view.actorView?.spans ?? []) observeFloor(span.floorId);
  for (const event of view.events.values()) observeFloor(event.floorId);
  const recentVisibleTurns = [...turns.values()].sort((a, b) => a.floorId - b.floorId);
  const latestAssistant = recentVisibleTurns.filter(t => t.role === 'assistant').at(-1);
  const extractionCurrent = !!latestAssistant?.extracted && latestExtractedFloor >= latestAssistant.floorId;
  const change = (id: number | undefined, kind: NonNullable<NarrativeVisibleTurn['changes']>[number]) => {
    const t = id === undefined ? undefined : turns.get(id);
    if (t && !t.changes?.includes(kind)) t.changes = [...t.changes ?? [], kind];
  };
  const related = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    if (view.events.has(a) && view.events.has(b)) related.set(a, [...related.get(a) ?? [], b]);
  };
  const uncertain = new Set<string>();
  for (const id of view.stateChangeFloors) if (visible(id)) change(id, 'state');
  for (const edge of view.edges.values()) {
    if (!visible(edge.sourceFloor)) continue;
    if (edge.kind === 'STATE') {
      change(edge.validFromFloor, 'state');
      change(edge.invalidAtFloor, 'state');
    } else if (edge.kind === 'FULFILLS') change(edge.sourceFloor, 'commitment');
    else if (edge.kind === 'MISBELIEVES' || edge.kind === 'CONTRADICTS' || edge.kind === 'KNOWS') {
      change(edge.sourceFloor, 'belief');
      change(edge.invalidAtFloor, 'belief');
      if (edge.kind !== 'KNOWS' && (edge.invalidAtFloor === undefined || edge.invalidAtFloor > floor)) {
        uncertain.add(edge.toId);
        if (edge.kind === 'CONTRADICTS') uncertain.add(edge.fromId);
      }
    }
    if (edge.kind === 'CONTRADICTS' || edge.kind === 'CAUSES' || edge.kind === 'ENABLES' || edge.kind === 'FULFILLS') {
      link(edge.fromId, edge.toId);
      link(edge.toId, edge.fromId);
    }
  }
  for (const event of view.events.values()) {
    if (!visible(event.floorId)) continue;
    const t = turns.get(event.floorId);
    if (t && event.sceneTag) t.sceneTag = event.sceneTag;
    if (event.openLoop) {
      change(event.floorId, 'commitment');
      change(event.openLoop.resolvedAtFloor, 'commitment');
    }
    if (event.modality === 'BELIEF') {
      change(event.floorId, 'belief');
      if (/怀疑|疑惑|不确定|猜测|存疑/.test(event.atom)) uncertain.add(event.id);
    }
  }
  // filterByPerspective has already projected and adjudicated this actor's observations,
  // including amnesia and denied claims. A bare second-order reference cannot grant a fact.
  const personal = actor ? view.actorView : undefined;
  const beliefTensions: NarrativeAuthorizedBeliefTension[] = [], secondOrderMeta: NarrativeAuthorizedMeta[] = [];
  if (personal) for (const { claim, scope } of personal.beliefs) {
    if (scope.kind === 'belief' && scope.holder === actor && scope.attitude !== 'accepts') uncertain.add(claim);
  }
  for (const claimId of uncertain) {
    const event = view.events.get(claimId);
    if (event && visible(event.floorId)) beliefTensions.push({ claimId, claim: event.atom, relatedEventIds: related.get(claimId) });
  }
  if (personal?.meta.length && graph.world) {
    const known = positiveClaims(personal, graph.world, graph);
    for (const { claim: claimId, scope } of personal.meta) {
      const claim = known.get(claimId);
      if (claim && scope.kind === 'meta' && scope.holder === actor && view.sanitizedEntities.has(scope.subject)
        && (!view.events.has(claimId) || visible(view.events.get(claimId)!.floorId))
        && (scope.assumed === 'suspects' || scope.assumed === 'rejects' || scope.assumed === 'unaware')) {
        secondOrderMeta.push({ claimId, claim, assumed: scope.assumed, relatedEventIds: related.get(claimId) });
      }
    }
  }
  const actions: Array<NarrativeView['covenants'][number]> = [];
  let hasHighPriorityCovenant = !!opportunity;
  for (const record of covenants?.covenants.values() ?? []) {
    const offer = record.pendingOffer;
    if (record.lifecycle === 'awaiting_response') hasHighPriorityCovenant = true;
    if (!actor) continue;
    const signal = offer?.signalText ?? record.signal;
    if (offer && offer.offeredByEntityId !== actor && !offerExpired(offer, floor)) {
      actions.push({ id: record.id, mode: 'respond', title: record.title, signal });
    } else if (!offer && record.initiatorIds.includes(actor) && ['dormant', 'armed', 'answered'].includes(record.lifecycle)
      && floor - (record.lastTriggeredFloor ?? -Infinity) >= record.cooldownFloors) {
      actions.push({ id: record.id, mode: 'initiate', title: record.title, signal });
    }
  }
  actions.sort((a, b) => a.mode === b.mode ? a.id.localeCompare(b.id) : a.mode === 'respond' ? -1 : 1);
  return {
    audienceIds, asOfFloor, latestExtractedFloor, extractionCurrent, recentVisibleTurns, queryText: input.queryText,
    generationKind: input.generationType ?? turn.generationType ?? 'normal', isHistoricalQuery: turn.asOfFloor !== undefined,
    hasRerollAnchor: !!(input.hasRerollAnchor || turn.hasRerollAnchor), hasHighPriorityCovenant,
    loops: loops.filter(loop => visible(loop.floorId)).map(({ eventId, loopId, description, status }) => ({ eventId, loopId, description, status })),
    secondOrderMeta, beliefTensions, covenants: actions,
  };
}

export function compileCognitiveStage(input: CompileCognitiveStageInput): CompiledStage {
  const { chatId, turnContext: turn, covenantSettings: settings } = input;
  const { effectiveMaxFloor, perspective, speakerEntityId, onstageEntityIds } = turn;
  const snapshot: CompiledStage = {
    chatId, floorId: effectiveMaxFloor, speakerEntityId, onstageEntityIds: [...onstageEntityIds], perspective,
    lanes: [], trajectories: [], actionableLoops: [], reconciledFacts: [], opportunity: null, promptText: '', estimatedTokens: 0,
  };
  const budget = settings.injectTokenBudget;
  if (!isCovenantStageEnabledForChat(settings, chatId) || !settings.stageBriefingEnabled || !(budget > estimateTokens(HEADER))) return snapshot;
  const floor = turn.asOfFloor ?? effectiveMaxFloor;
  const restricted = perspective.mode === 'character';
  if (restricted && !perspective.entityIds?.length) return snapshot;
  // An explicit workbench projection may narrow the live scene to a single observer.
  const isolated = turn.policy.dualPassEnabled && !input.sharedOnlyFallback;
  const performance = isolated ? ISOLATED_PERFORMANCE : PERFORMANCE;
  const sceneIds = turn.policy.onstageNpcIds;
  const partitioned = turn.policy.mode === 'scene_partitioned' && restricted && sceneIds.length >= 2
    && perspective.entityIds?.length === sceneIds.length && sceneIds.every(id => perspective.entityIds!.includes(id));
  const historical = graphAtFloor(input.authorityGraph, floor);
  if (partitioned) {
    if (!historical.world) return snapshot;
    const recall = input.recallSnapshot;
    const scene = buildSceneCompartments(historical.world, historical, sceneIds, undefined,
      recall?.chatId === chatId ? [...recall.activatedEventIds, ...recall.bridgeEventIds] : [], turn.perspectiveView.actorView);
    if (input.sharedOnlyFallback) {
      // 副模型失败时保留角色编排，主通道仍只使用交集中的称呼和事实。
      for (const [id, role] of scene.roles) {
        const name = turn.perspectiveView.sanitizedEntities.get(id)?.name ?? id;
        role.opening = `<role id="${escapeXml(id)}" name="${escapeXml(name)}">`;
        role.lines = [];
      }
    }
    const text = renderPartitionedStage(scene, budget, isolated);
    if (!text) return snapshot;
    snapshot.promptText = text;
    snapshot.estimatedTokens = estimateTokens(text);
  }
  const pacing = settings.narrativePacingEnabled === true && !input.suppressNarrativeBeat && restricted && perspective.entityIds?.length === 1
    && (turn.policy.mode === 'strict_speaker' || turn.policy.mode === 'scene_partitioned')
    && !partitioned && !requiresIsolatedGeneration(turn.policy) && turn.asOfFloor === undefined
    && !input.hasRerollAnchor && !turn.hasRerollAnchor && turn.perspectiveView.sanitizedEntities.get(perspective.entityIds[0])?.kind === 'character';
  const sources = stageSources(input, historical, pacing);
  const { graph, actors, covenants, opportunity, loops } = sources;
  // A snapshot is also a delivery receipt. Only admit records with their complete headings and lines.
  let section = '';
  const containsSecret = restricted ? turn.perspectiveView.containsSecretText : undefined;
  let budgetMiss = false, skipRelations = false;
  const add = (heading: string, text: string, details = text) => {
    // The native stage checks complete lines. In paced views guard the evidence
    // without letting private copies of fixed instructions suppress public lines.
    if (heading !== '@BEAT' && containsSecret?.(pacing ? details : text)) return false;
    const content = (section === heading ? '' : '\n' + heading) + '\n' + text;
    const candidate = partitioned
      ? snapshot.promptText.slice(0, -performance.length - 1) + content + '\n' + performance
      : (snapshot.promptText || HEADER) + content;
    const tokens = estimateTokens(candidate);
    if (tokens > budget) {
      budgetMiss = true;
      if (heading === '@TRUTH_SYNC' || heading === '@EPISTEMIC_LANES') skipRelations = true;
      return false;
    }
    section = heading;
    snapshot.promptText = candidate;
    snapshot.estimatedTokens = tokens;
    return true;
  };
  if (opportunity && add('@COVENANT_STAGE', opportunity.directiveText)) snapshot.opportunity = opportunity;
  for (const fact of reconcileFacts(graph, input.recallSnapshot, floor, turn)) {
    if (add('@TRUTH_SYNC', correctionText(fact))) snapshot.reconciledFacts.push(fact);
  }
  if (turn.policy.mode !== 'off' && !partitioned) {
    const audience = restricted ? [...new Set(perspective.entityIds)] : actors.filter(id => !turn.playerEntityIds.has(id));
    for (const { lane, text, details } of epistemicLanes(graph, audience, restricted, floor, turn.perspectiveView.actorView)) {
      if (add('@EPISTEMIC_LANES', text, details)) snapshot.lanes.push(lane);
    }
  }
  for (const loop of loops) {
    // The reason is generated from the projected clock, cast or matching turn text.
    // Only the free-form description needs an additional check in a paced view.
    if (add('@LOOPS_NOW', loopText(loop), loop.description)) snapshot.actionableLoops.push(loop);
  }
  if (pacing) {
    const { assessment, beat } = evaluateNarrativePacing(buildAuthorizedNarrativeView(input, sources));
    snapshot.narrativeAssessment = assessment;
    snapshot.narrativeBeat = beat && !budgetMiss && add('@BEAT', beat.promptText.slice('@BEAT\n'.length)) ? beat : null;
  }
  if (skipRelations) return snapshot;
  for (const path of trajectories(graph, actors, covenants, floor, restricted)) {
    if (add('@RELATIONS', path.summary)) snapshot.trajectories.push(path);
  }
  return snapshot;
}

const ISOLATED_PERFORMANCE = `<performance>
只依据 <shared_scene> 和分角色公开提议编排本轮互动。
</performance>`;

const PERFORMANCE = `<performance>
各角色只依据 <shared_scene> 与各自 <role> 仓中记录的亲历与已公开言行展开互动；未出现在某角色视野中的信息不参与该角色的台词、心理与行动判断。
</performance>`;

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface Compartment {
  opening: string;
  closing: string;
  lines: string[];
}

export function insertRoleAnchors(text: string, actorId: string, block: string) {
  const start = text.indexOf('<role id="' + escapeXml(actorId) + '" ');
  if (start < 0) return;
  const end = text.indexOf('>\n', start);
  if (end >= 0) return text.slice(0, end + 2) + block + '\n' + text.slice(end + 2);
}

export function renderCompartment(section: Compartment) {
  return [section.opening, ...section.lines, section.closing].join('\n');
}

// 只使用一阶知识提供的文本，二阶判断不能补齐命题或姓名。
function positiveClaims(view: ActorWorldView, world: WorldSnapshot, graph: ProjectedGraph) {
  const known = new Set(view.observations.map(o => o.claim));
  const beliefs = new Map(view.beliefs.map(b => [b.claim, b.scope]));
  for (const [id, scope] of beliefs) {
    if (scope.kind === 'belief' && scope.attitude === 'accepts') known.add(id);
    else known.delete(id);
  }
  for (const edge of graph.edges.values()) {
    if (edge.kind === 'UNAWARE_OF' && edge.invalidAtFloor === undefined && view.actorIds.includes(edge.fromId)) known.delete(edge.toId);
  }
  const name = (id: string) => view.entities.get(id)?.knownName ?? id;
  const lines = new Map<string, string>();
  const labels: Record<string, string> = { location: '位置', holder: '持有者', health: '健康', life: '生死', faction: '阵营', trait: '特征' };
  const slots = new Set([...view.stateSlots.values()].map(s => s.claim));
  for (const id of known) {
    const claim = view.claims.get(id);
    if (!claim) continue;
    if (requiredKnowledgeClaims(world.claims.get(id)).some(required => !known.has(required))) continue;
    const { subject, predicate, value } = claim;
    const text = value.kind === 'entity' ? name(value.id) : String(value.value);
    if (predicate === 'event') lines.set(id, text);
    else if (slots.has(id) || predicate === 'trait') lines.set(id, name(subject) + '的' + (labels[predicate] ?? predicate) + '：' + text);
  }
  return lines;
}

function metaLines(view: ActorWorldView, personal: ReadonlyMap<string, string>) {
  const lines: string[] = [];
  for (const { claim, scope } of view.meta) {
    if (scope.kind !== 'meta' || scope.holder !== view.actorIds[0]) continue;
    const subjectName = view.entities.get(scope.subject)?.knownName, claimText = personal.get(claim);
    if (!subjectName || !claimText) continue;
    switch (scope.assumed) {
      case 'accepts': lines.push(`以为${subjectName}已相信「${claimText}」`); break;
      case 'suspects': lines.push(`察觉${subjectName}对「${claimText}」心存疑虑`); break;
      case 'rejects': lines.push(`察觉${subjectName}已看破「${claimText}」`); break;
      case 'unaware': lines.push(`以为${subjectName}尚未得知「${claimText}」`); break;
    }
  }
  return lines;
}

export function buildSceneCompartments(world: WorldSnapshot, graph: ProjectedGraph, ids: readonly string[], withheld?: Set<string>,
  prioritizedEventIds: readonly string[] = [], sharedView?: ActorWorldView) {
  const shared = projectActorView(world, ids);
  const common = positiveClaims(shared, world, graph);
  // 公共输出使用本轮裁决。被遮蔽的共知命题仍属共知，不能再分发给每个私人仓。
  const publishable = sharedView ? positiveClaims(sharedView, world, graph) : common;
  // 排序只读取当前仓已获准的命题，召回结果本身不能授予可见性。
  const priority = new Set(prioritizedEventIds);
  const sharedLines: string[] = [];
  for (const id of priority) if (common.has(id) && publishable.has(id)) sharedLines.push(publishable.get(id)!);
  for (const [id, line] of [...publishable].reverse()) if (common.has(id) && !priority.has(id)) sharedLines.push(line);
  const section: Compartment = { opening: '<shared_scene>', closing: '</shared_scene>',
    lines: sharedLines.map(escapeXml) };
  const roles = new Map<string, Compartment>();
  for (const id of ids) {
    const view = projectActorView(world, [id]);
    const name = view.entities.get(id)?.knownName ?? id;
    const personal = positiveClaims(view, world, graph);
    const lines = new Set<string>();
    for (const key of priority) if (!common.has(key) && personal.has(key)) lines.add(personal.get(key)!);
    for (const line of metaLines(view, personal)) lines.add(line);
    for (const edge of graph.edges.values()) {
      if (edge.kind !== 'CONCEALS' || edge.fromId !== id || edge.invalidAtFloor !== undefined) continue;
      const target = personal.get(edge.toId);
      if (target) lines.add('正隐瞒「' + target + '」');
      if (withheld && !common.has(edge.toId)) {
        const value = world.claims.get(edge.toId)?.value;
        const text = graph.events.get(edge.toId)?.atom ?? (value?.kind === 'text' ? value.value : target);
        if (text) {
          withheld.add(text);
          withheld.add(escapeXml(text));
        }
      }
    }
    for (const [key, line] of [...personal].reverse()) if (!common.has(key)) lines.add(line);
    if (withheld) {
      // Validate both raw and XML-escaped rendered lines, including personal state values.
      for (const line of lines) {
        withheld.add(line);
        withheld.add(escapeXml(line));
      }
      for (const [key] of personal) {
        if (common.has(key)) continue;
        const claim = view.claims.get(key)!;
        if (claim.predicate === 'event') continue;
        const value = claim.value;
        const text = value.kind === 'entity' ? view.entities.get(value.id)?.knownName ?? value.id : String(value.value);
        if (text) {
          withheld.add(text);
          withheld.add(escapeXml(text));
        }
      }
    }
    roles.set(id, { opening: `<role id="${escapeXml(id)}" name="${escapeXml(name)}">`, closing: '</role>',
      lines: [...lines].map(escapeXml) });
  }
  return { shared: section, roles };
}

function renderPartitionedStage(scene: ReturnType<typeof buildSceneCompartments>, budget: number, isolated: boolean) {
  const sections = isolated ? [scene.shared] : [scene.shared, ...scene.roles.values()];
  const selected = sections.map(section => ({ ...section, lines: [] as string[] }));
  const render = () => [HEADER, ...selected.map(renderCompartment), isolated ? ISOLATED_PERFORMANCE : PERFORMANCE].join('\n');
  let remaining = budget - estimateTokens(render());
  if (remaining < 0) return '';
  // Keep tags balanced and divide the remaining space among roles, one full line at a time.
  for (let i = 0; remaining > 0 && sections.some(s => i < s.lines.length); i++) {
    sections.forEach((section, index) => {
      const line = section.lines[i];
      if (!line) return;
      const cost = estimateTokens(line) + 1;
      if (cost > remaining) return;
      selected[index].lines.push(line);
      remaining -= cost;
    });
  }
  return render();
}

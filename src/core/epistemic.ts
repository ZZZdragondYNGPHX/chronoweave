import { maxBy } from './maxBy';
import { hashJson } from './hash';
import type { WorldSnapshot } from './cognitive';
import { pendingLoopSnapshot } from '../types/graph';
import type { ChapterSummaryNode, EntityNode, EventNode, EvidenceSpan, FloorDelta, FloorTimeMark, GraphEdge, ProjectedGraph, ProjectedTimeline } from '../types/graph';
import type { RecallExcludedItem, RecallPerspective, RecallScope, WireEncodeInput } from '../types/recall';
import { getProjectionSource, isAlertKnowledgeId } from './ledger';
import { isRestrictedSpan, originalClaimEvidence, projectActorView, requiredKnowledgeClaims, type ActorViewOptions, type ActorWorldView } from './cognitive';
import { sliceProjectedGraphAsOfFloor } from './temporal';
import { formatClock, normalizeFloorTimeMark, replayTimeline } from './timeline';

export const EPISTEMIC_GAP_KINDS = new Set<GraphEdge['kind']>(['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS']);
export type KnowsEdgeSignal = 'high_signal' | 'routine_participant' | 'redundant_actor';

/** Pass the historical slice, including expired gaps that still explain later disclosures. */
export function collectEpistemicGapTargetIds(edges: Iterable<GraphEdge>): Set<string> {
  const targets = new Set<string>();
  for (const edge of edges) if (EPISTEMIC_GAP_KINDS.has(edge.kind)) targets.add(edge.toId);
  return targets;
}

/** Ranking only. A target still needs explicit knowledge for restricted perspectives. */
export function classifyKnowsEdge(
  edge: GraphEdge, events: ReadonlyMap<string, EventNode>, gapTargetIds: ReadonlySet<string>,
): KnowsEdgeSignal {
  if (edge.kind !== 'KNOWS' || edge.invalidAtFloor !== undefined || isAlertKnowledgeId(edge.id)
    || gapTargetIds.has(edge.toId)) return 'high_signal';
  const event = events.get(edge.toId);
  if (!event || event.modality !== 'FACT' || edge.validFromFloor > event.floorId
    || edge.sourceFloor > event.floorId) return 'high_signal';
  if (event.actorIds.includes(edge.fromId)) return 'redundant_actor';
  return event.targetIds.includes(edge.fromId) ? 'routine_participant' : 'high_signal';
}

export const isRoutineKnowsSignal = (signal: KnowsEdgeSignal): boolean => signal !== 'high_signal';

export type KnowledgeStatus = 'KNOWN' | 'BELIEVED' | 'MISBELIEVED' | 'UNAWARE' | 'UNKNOWN' | 'CONFLICTED';
export interface ActorKnowledge {
  status: KnowledgeStatus;
  evidenceEdgeIds: string[];
  evidenceEventIds: string[];
  acquiredAtFloor?: number;
  rationale: string;
}
const cognitiveKinds = new Set(['KNOWS', 'UNAWARE_OF', 'MISBELIEVES']);
export const normalizeSecretText = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  .toLowerCase().toUpperCase().toLowerCase().replace(/ς/g, 'σ');

// 短引文只服从事件、证据本身的权限，不作为跨文本的子串禁词。
const isSecretTerm = (term: string) => /^.{8}/su.test(term);

export function containsSecretText(terms: ReadonlySet<string>, text: string): boolean {
  const normalized = normalizeSecretText(text);
  for (const term of terms) if (isSecretTerm(term) && normalized.includes(term)) return true;
  return false;
}
const currentFloor = (graph: ProjectedGraph) => Math.max(0, maxBy(graph.activeFloorSwipes, path => path.floorId),
  maxBy(graph.events.values(), event => event.floorId), maxBy(graph.edges.values(), edge => edge.sourceFloor));
const active = (edge: GraphEdge, floor = Infinity) => edge.sourceFloor <= floor && edge.validFromFloor <= floor
  && (edge.invalidAtFloor === undefined || floor < edge.invalidAtFloor);

// Participation cannot restore forgotten knowledge or override ignorance at the time of the event.
function suppressesDirectFact(history: GraphEdge[], floor: number, event: EventNode | undefined): boolean {
  return history.some(edge => edge.sourceFloor <= floor && edge.validFromFloor <= floor && (
    (edge.kind === 'KNOWS' && edge.invalidAtFloor !== undefined && edge.invalidAtFloor <= floor)
    || (edge.kind === 'UNAWARE_OF' && edge.validFromFloor <= (event?.floorId ?? Infinity))
  ));
}

function indexKnowledge(view: ActorWorldView) {
  return {
    claims: view.claims,
    beliefs: new Map(view.beliefs.map(b => [b.claim, b.scope])),
    observations: new Set(view.observations.map(o => o.claim)),
    witnesses: new Set(view.observations.filter(o => o.via === 'witness').map(o => o.claim)),
    spoken: new Set(view.observations.filter(o => o.via === 'witness' && o.informant === o.observer).map(o => o.claim)),
  };
}

// The old graph only materialized selected gaps. Derive the others from first-hand evidence.
export function restrictedWorldFacts(graph: ProjectedGraph, actors: Iterable<string>) {
  const restricted = new Map<string, Set<string>>();
  const { world } = graph;
  if (!world) return restricted;
  const originalEvidence = originalClaimEvidence(world);
  // A legacy row with neither a revision nor spans has no perception record. Its explicit gaps still apply.
  const legacy = new Set(getProjectionSource(graph)?.deltas.filter(d => !d.revision).flatMap(d => d.upsertEvents.map(e => e.id)));
  const facts = [...graph.events.values()].flatMap(event => {
    const spans = [...originalEvidence.get(event.id) ?? []];
    const privateEvidence = spans.some(id => {
      const span = world.spans.get(id);
      return span && (isRestrictedSpan(span) || span.perception.audience === 'explicit' || span.perception.excluded?.length);
    });
    if (event.modality === 'FACT') {
      return !legacy.has(event.id) || spans.length ? [{ event, privateEvidence }] : [];
    }
    return privateEvidence ? [{ event, privateEvidence: true }] : [];
  });
  for (const actor of actors) {
    const view = projectActorView(world, [actor], { originalEvidence });
    for (const { event } of facts) {
      if (event.actorIds.includes(actor) || view.claims.has(event.id)) continue;
      const ids = restricted.get(event.id) ?? new Set<string>();
      ids.add(actor);
      restricted.set(event.id, ids);
    }
  }
  return restricted;
}

export function assessActorKnowledge(graph: ProjectedGraph, actorId: string, targetId: string, options: { asOfFloor?: number } = {}): ActorKnowledge {
  const floor = options.asOfFloor ?? currentFloor(graph);
  if (graph.world && floor < currentFloor(graph)) graph = sliceProjectedGraphAsOfFloor(graph, floor, { preserveDeletions: true });
  actorId = graph.world?.mergedEntities.get(actorId) ?? actorId;
  const history = [...graph.edges.values()].filter(edge => edge.fromId === actorId && edge.toId === targetId && cognitiveKinds.has(edge.kind));
  return actorKnowledge(graph, actorId, targetId, floor, history, graph.world && indexKnowledge(projectActorView(graph.world, [actorId])));
}

function actorKnowledge(graph: ProjectedGraph, actorId: string, targetId: string, floor: number, history: GraphEdge[], view?: ReturnType<typeof indexKnowledge>): ActorKnowledge {
  if ((graph.events.get(targetId)?.floorId ?? graph.entities.get(targetId)?.firstFloor ?? 0) > floor) {
    return { status: 'UNKNOWN', evidenceEdgeIds: [], evidenceEventIds: [], rationale: '目标尚未出现在该叙事切面' };
  }
  const evidence = history.filter(edge => active(edge, floor));
  const kinds = new Set(evidence.map(edge => edge.kind));
  const event = graph.events.get(targetId);
  const eligibleEvent = event && event.floorId <= floor ? event : undefined;
  const suppressedDirectFact = suppressesDirectFact(history, floor, eligibleEvent);
  const belief = view?.beliefs.get(targetId);
  const personal = view ? view.claims.has(targetId) && (belief?.kind === 'belief' || view.observations.has(targetId))
    : eligibleEvent?.actorIds.includes(actorId);
  const directFact = personal && (eligibleEvent?.modality === 'FACT' || eligibleEvent?.modality === 'PLAN'
    && belief?.kind === 'belief' && belief.attitude === 'accepts') && !suppressedDirectFact;
  let status: KnowledgeStatus = 'UNKNOWN';
  // Explicit negative or mistaken evidence suppresses implicit participation.
  if (kinds.size > 1) status = 'CONFLICTED';
  else if (kinds.has('UNAWARE_OF')) status = 'UNAWARE';
  else if (kinds.has('MISBELIEVES') || belief?.kind === 'belief' && belief.attitude === 'rejects') status = 'MISBELIEVED';
  else if (personal && belief?.kind === 'belief' && belief.attitude !== 'accepts') status = 'BELIEVED';
  else if (kinds.has('KNOWS') || directFact || personal && !event && belief?.kind === 'belief' && belief.attitude === 'accepts' || (eligibleEvent?.modality === 'CLAIM' && !suppressedDirectFact &&
    view?.spoken.has(targetId))) status = 'KNOWN';
  else if (eligibleEvent && eligibleEvent.modality === 'BELIEF' && personal) status = 'BELIEVED';
  const acquired = evidence.filter(edge => edge.kind === 'KNOWS').map(edge => edge.validFromFloor);
  if (!acquired.length && directFact && status === 'KNOWN') acquired.push(eligibleEvent!.floorId);
  const explanations: Record<KnowledgeStatus, string> = {
    KNOWN: '有效 KNOWS 证据或非秘密 FACT 的直接执行者',
    BELIEVED: '角色自身的 BELIEF 记录，不等同客观事实',
    MISBELIEVED: '存在有效 MISBELIEVES 证据',
    UNAWARE: '存在有效 UNAWARE_OF 证据',
    UNKNOWN: '缺少角色自身的有效认知证据；共现与他人隐瞒不证明知情或不知',
    CONFLICTED: '存在相互冲突的有效认知证据',
  };
  return { status, evidenceEdgeIds: evidence.map(edge => edge.id).sort(),
    evidenceEventIds: eligibleEvent && (evidence.length || status === 'KNOWN' || status === 'BELIEVED') ? [eligibleEvent.id] : [],
    ...(acquired.length ? { acquiredAtFloor: acquired.reduce((min, floor) => Math.min(min, floor)) } : {}), rationale: explanations[status] };
}

// Legacy event vectors included causal notes, which actor projections redact.
export function canUseActorEventVector(event: EventNode) {
  const scope = event.embeddingMetadata?.disclosureScope;
  return scope === 'claim' || scope === 'public' || (!scope && !event.causalNotes);
}

export function canUseActorChapterVector(chapter: ChapterSummaryNode) {
  const scope = chapter.embeddingMetadata?.disclosureScope;
  return scope === 'public' || scope === 'claim';
}

// 排除存储元数据、向量与提取时间。断言身份、证据、认知范围与命题值共同决定有效性。
export function chapterAssertionDigest(world: WorldSnapshot, ids: readonly string[], restricted = false) {
  return hashJson(ids.map(id => {
    const assertion = world.assertions.get(id);
    if (!assertion || world.retractions.has(id) || world.retractions.has(assertion.claim)
      || !restricted && world.erasedSourceIds.has(assertion.acquiredAt.sourceId)
      || assertion.evidence.some(s => world.erasedSpanIds.has(s) || world.suppressedSpanIds.has(s))) return null;
    const claim = world.claims.get(assertion.claim);
    if (!claim) return null;
    const { claim: claimId, scope, acquiredAt: { floorOrder, sequence }, validTime } = assertion;
    if (restricted) {
      const { subject, predicate, value, modality, actorIds, targetIds } = claim;
      return hashJson([claimId, scope, floorOrder, validTime, subject, predicate, value, modality, actorIds, targetIds]);
    }
    const evidence = assertion.evidence.map(id => {
      const span = world.spans.get(id);
      return span && [span.floorId, span.sequence, span.perception];
    });
    const { embedding, embeddingMetadata, ...proposition } = claim as typeof claim & { embedding?: unknown; embeddingMetadata?: unknown };
    return hashJson([claimId, scope, floorOrder, sequence, validTime, evidence, proposition,
      'edgeInfo' in assertion ? assertion.edgeInfo : undefined]);
  }).sort());
}

export function chapterAssertionsValid(world: WorldSnapshot, chapter: ChapterSummaryNode,
  shared?: ActorWorldView, visibleEvents?: ReadonlySet<string>) {
  const restricted = chapter.perspectiveScope === 'shared' || chapter.perspectiveScope === 'actor';
  const ids = chapter.sourceAssertionIds;
  if (!ids) return !chapter.sourceAssertionDigest && !shared;
  if (shared && !ids.length) return false;
  return ids.every(id => {
    const a = world.assertions.get(id);
    return a && world.claims.has(a.claim) && !world.retractions.has(id) && !world.retractions.has(a.claim)
      && (restricted || !world.erasedSourceIds.has(a.acquiredAt.sourceId))
      && !a.evidence.some(s => world.erasedSpanIds.has(s) || world.suppressedSpanIds.has(s))
      && (!shared || shared.claims.has(a.claim) || visibleEvents?.has(a.claim));
  }) && (!chapter.sourceAssertionDigest || chapterAssertionDigest(world, ids, restricted) === chapter.sourceAssertionDigest);
}

// 仅楼号不足以证明结案。若记录了结案证据片段则按片段感知裁决；否则要求该楼有可见事件且无未获准的变更。
function witnessedResolution(loop: { resolvedAtFloor?: number; supersededByClaimId?: string },
  currentFloor: number, witnessed: ReadonlySet<number>, unseen: ReadonlySet<number>, visibleClaims: ReadonlySet<string>,
  resolutionSpans?: readonly string[], perceivedSpans?: ReadonlySet<string>) {
  const floor = loop.resolvedAtFloor;
  if (floor === undefined || floor > currentFloor) return false;
  if (loop.supersededByClaimId && !visibleClaims.has(loop.supersededByClaimId)) return false;
  if (resolutionSpans?.length && perceivedSpans) return resolutionSpans.every(id => perceivedSpans.has(id));
  return witnessed.has(floor) && !unseen.has(floor);
}

export interface PerspectiveInput {
  events?: EventNode[];
  bridgeEvents?: EventNode[];
  recalledEvents?: EventNode[];
  edges?: GraphEdge[];
  spans?: EvidenceSpan[];
  verbatimQuotes?: WireEncodeInput['verbatimQuotes'];
  chapters?: ChapterSummaryNode[];
  entities?: EntityNode[];
  protectedEvents?: Set<string>;
  protectedEdges?: GraphEdge[];
  asOfFloor?: number;
  timeline?: ProjectedTimeline;
  erasedFloors?: ReadonlySet<number>;
}

export type PerspectiveExclusions = Pick<ActorViewOptions, 'excludedClaims' | 'excludedSpans'>;
type PerspectiveOptions = PerspectiveExclusions & Pick<ActorViewOptions, 'liveUserMessages' | 'stateChangeFloors'>;

export function exclusionDigest(options?: PerspectiveExclusions) {
  if (!options?.excludedClaims?.size && !options?.excludedSpans?.size) return;
  return hashJson([[...(options.excludedClaims ?? [])].sort(), [...(options.excludedSpans ?? [])].sort()]);
}

interface PerspectiveResult extends PerspectiveInput {
  excludedItems: RecallExcludedItem[];
  epistemicHighlights: NonNullable<WireEncodeInput['epistemicHighlights']>;
  actorView?: ActorWorldView;
  visibleSpanIds?: Set<string>;
  authorizedLoops?: Map<string, NonNullable<EventNode['openLoop']>>;
  restrictedFacts: Set<string>;
  secretTerms: Set<string>;
  secretFloors: Set<number>;
  eventKnownBy?: Map<string, string[]>;
  spanKnownBy?: Map<string, string[]>;
  entityKnownBy?: Map<string, string[]>;
  edgeKnownBy?: Map<string, string[]>;
  chapterKnownBy?: Map<string, string[]>;
}

function knownTraitTexts(view: ActorWorldView | undefined, id: string) {
  return view?.entities.get(id)?.knownTraits.flatMap(v => v.kind === 'entity'
    ? view.entities.get(v.id)?.knownName ?? [] : String(v.value)) ?? [];
}

/** 默认共享交集。仅单通道分仓召回显式合并各自独立裁决的视图。 */
export function filterByPerspective(graph: ProjectedGraph, perspective: RecallPerspective = { mode: 'omniscient' },
  input: PerspectiveInput, options: PerspectiveOptions & { combine?: RecallScope } = {}): PerspectiveResult {
  const latest = currentFloor(graph);
  const floor = input.asOfFloor ?? latest;
  if (floor < latest) {
    graph = sliceProjectedGraphAsOfFloor(graph, floor, { preserveDeletions: true });
    const historical = <T extends { id: string }>(items: T[] | undefined, index: Map<string, T>) =>
      items?.flatMap(item => index.get(item.id) ?? []);
    input = { ...input, timeline: graph.timeline,
      events: historical(input.events, graph.events), bridgeEvents: historical(input.bridgeEvents, graph.events),
      recalledEvents: historical(input.recalledEvents, graph.events), entities: historical(input.entities, graph.entities),
      edges: historical(input.edges, graph.edges), protectedEdges: historical(input.protectedEdges, graph.edges),
      spans: historical(input.spans, graph.spans),
      verbatimQuotes: input.verbatimQuotes?.filter(q => q.floorId <= floor && (q.spanId
        ? graph.spans.get(q.spanId)?.text.includes(q.text)
        : [...graph.events.values()].some(e => e.floorId === q.floorId && e.verbatimQuotes.includes(q.text)))) };
  }
  const actors = [...new Set((perspective.entityIds ?? []).map(id => graph.world?.mergedEntities.get(id) ?? id))];
  const evidence = graph.world && perspective.mode === 'character' ? originalClaimEvidence(graph.world) : undefined;
  const targets = new Set<string>(), cognitiveByPair = new Map<string, Map<string, GraphEdge[]>>();
  for (const edge of graph.edges.values()) {
    if (edge.sourceFloor > floor || edge.validFromFloor > floor) continue;
    if (cognitiveKinds.has(edge.kind)) {
      const byTarget = cognitiveByPair.get(edge.fromId) ?? new Map<string, GraphEdge[]>();
      const history = byTarget.get(edge.toId) ?? [];
      history.push(edge); byTarget.set(edge.toId, history); cognitiveByPair.set(edge.fromId, byTarget);
      if (active(edge, floor)) targets.add(edge.toId);
    } else if (edge.kind === 'CONCEALS' && active(edge, floor)) {
      targets.add(edge.toId);
    }
  }
  const index = { floor, targets, cognitiveByPair, evidence };
  if (perspective.mode === 'character' && options.combine === 'union' && actors.length >= 2) {
    return unionPerspectives(graph, actors, input, options, index);
  }
  return filterAudience(graph, perspective.mode, actors, input, options, index).result;
}

interface PerspectiveIndex {
  floor: number;
  targets: Set<string>;
  cognitiveByPair: Map<string, Map<string, GraphEdge[]>>;
  evidence?: ActorViewOptions['originalEvidence'];
}

function filterAudience(graph: ProjectedGraph, mode: RecallPerspective['mode'], actors: string[], input: PerspectiveInput,
  options: PerspectiveOptions, index: PerspectiveIndex, unionMember = false) {
  const { floor, targets, cognitiveByPair, evidence } = index;
  const visibleSpans = new Set<string>();
  const perceivedSpans = new Set<string>();
  let shared = graph.world && evidence
    ? projectActorView(graph.world, actors, { ...options, visibleSpanIds: visibleSpans, perceivedSpanIds: perceivedSpans, originalEvidence: evidence }) : undefined;
  const views = new Map<string, ReturnType<typeof indexKnowledge>>();
  if (shared && actors.length === 1) views.set(actors[0], indexKnowledge(shared));
  const epistemicHighlights: NonNullable<WireEncodeInput['epistemicHighlights']> = [];
  const knowledgeByPair = new Map<string, Map<string, ActorKnowledge>>();
  const knowledgeOf = (actor: string, target: string): ActorKnowledge => {
    const byTarget = knowledgeByPair.get(actor) ?? new Map<string, ActorKnowledge>();
    let knowledge = byTarget.get(target);
    if (!knowledge) {
      if (graph.world && !views.has(actor) && mode === 'character') views.set(actor, indexKnowledge(projectActorView(graph.world, [actor], {
        originalEvidence: evidence, excludedClaims: options.excludedClaims, excludedSpans: options.excludedSpans,
      })));
      knowledge = actorKnowledge(graph, actor, target, floor, cognitiveByPair.get(actor)?.get(target) ?? [], views.get(actor));
      byTarget.set(target, knowledge); knowledgeByPair.set(actor, byTarget);
    }
    return knowledge;
  };
  const audience = actors.length || mode === 'character' ? actors
    : [...graph.entities.values()].filter(entity => entity.kind === 'character').map(entity => entity.id);
  for (const targetId of targets) {
    for (const actorId of audience) {
      const knowledge = knowledgeOf(actorId, targetId);
      if (knowledge.status !== 'UNKNOWN') epistemicHighlights.push({ actorId, targetId, status: knowledge.status });
    }
  }
  const excludedItems: RecallExcludedItem[] = [];
  if (mode === 'omniscient') {
    const result: PerspectiveResult = { ...input, excludedItems, epistemicHighlights,
      actorView: undefined, visibleSpanIds: undefined, authorizedLoops: undefined,
      restrictedFacts: new Set<string>(), secretTerms: new Set<string>(), secretFloors: new Set<number>() };
    return { result, visibleEvents: new Set<string>(), floorsWithHiddenEvidence: new Set<number>() };
  }
  const secretTerms = new Set<string>(), secretFloors = new Set<number>(), visibleFloors = new Set<number>();
  const restrictedFacts = new Set<string>(), shortFacts = new Set<string>();
  const confirmed = getProjectionSource(graph)?.confirmedRestatements;
  const repeatsWithdrawnFact = (event: EventNode) => confirmed?.get(event.id)?.some(edge => {
    const actor = graph.world?.mergedEntities.get(edge.fromId) ?? edge.fromId;
    const source = graph.events.get(edge.toId);
    if (!source || !actors.includes(actor) || knowledgeOf(actor, edge.toId).status === 'KNOWN') return false;
    const fact = normalizeSecretText(source.atom);
    return isSecretTerm(fact) && normalizeSecretText(event.atom).includes(fact);
  });
  const unwitnessedUpdates = new Set<number>();
  const visibleEvents = new Set<string>(), visibleEntities = new Set<string>(actors);
  const quotes = new Map<number, Set<string>>();
  const terms = (...texts: (string | undefined)[]) => {
    for (const text of texts) {
      if (!text) continue;
      const term = normalizeSecretText(text);
      if (isSecretTerm(term)) secretTerms.add(term);
    }
  };
  // 去壳后的受限证据可能仍标为公开，也可能只有特征命题，没有对应事件。
  for (const id of options.excludedSpans ?? []) terms(graph.world?.spans.get(id)?.text);
  for (const id of options.excludedClaims ?? []) {
    const claim = graph.world?.claims.get(id);
    if (claim?.value.kind === 'text') terms(claim.value.value);
  }
  for (const event of graph.events.values()) {
    if (event.floorId > floor) continue;
    const dependencies = requiredKnowledgeClaims(graph.world?.claims.get(event.id));
    if (!options.excludedClaims?.has(event.id) && !repeatsWithdrawnFact(event) && actors.length && actors.every(actor => {
      if (dependencies.length && (!shared?.claims.has(event.id) || dependencies.some(id => knowledgeOf(actor, id).status !== 'KNOWN'))) return false;
      const status = knowledgeOf(actor, event.id).status;
      return status === 'KNOWN' || (status === 'BELIEVED' || status === 'MISBELIEVED' && event.actorIds.includes(actor)) && event.modality === 'BELIEF';
    })) {
      visibleEvents.add(event.id);
      if (event.causalNotes && !event.atom.includes(event.causalNotes)) terms(event.causalNotes);
      visibleFloors.add(event.floorId);
      for (const id of [...event.actorIds, ...event.targetIds]) visibleEntities.add(id);
    } else {
      unwitnessedUpdates.add(event.floorId);
      secretFloors.add(event.floorId);
      // 明确认知边指向的完整事实可能短于普通引文，仍须防止舞台原样转述。
      if (event.modality === 'FACT') {
        const fact = normalizeSecretText(event.atom);
        if (/^.{4,7}$/su.test(fact)) shortFacts.add(fact);
        if (targets.has(event.id) && /^.{6,7}$/su.test(fact)) restrictedFacts.add(fact);
      }
      terms(event.atom, event.causalNotes, ...event.verbatimQuotes, event.openLoop?.description, event.openLoop?.triggerCondition);
    }
  }
  // 先用一阶观察裁决事件，再按裁决重建名录、片段和状态，避免被否决的证据反向授权。
  if (graph.world && shared) {
    const excludedClaims = new Set(options.excludedClaims);
    for (const id of graph.events.keys()) if (!visibleEvents.has(id)) excludedClaims.add(id);
    for (const target of targets) if (!visibleEvents.has(target) && actors.some(actor =>
      ['UNAWARE', 'MISBELIEVED', 'CONFLICTED'].includes(knowledgeOf(actor, target).status))) excludedClaims.add(target);
    const excludedSpans = new Set(options.excludedSpans);
    for (const s of graph.spans.values()) if (s.eventIds.some(id => !visibleEvents.has(id))) excludedSpans.add(s.id);
    for (const a of graph.world.assertionHistory.values()) {
      if (excludedClaims.has(a.claim)) for (const id of a.evidence) excludedSpans.add(id);
    }
    for (const o of graph.world.observations.values()) {
      if (excludedClaims.has(o.claim)) for (const id of o.evidence) excludedSpans.add(id);
    }
    if (excludedClaims.size || excludedSpans.size) {
      visibleSpans.clear();
      perceivedSpans.clear();
      options.stateChangeFloors?.clear();
      shared = projectActorView(graph.world, actors, { ...options, originalEvidence: evidence, excludedClaims, excludedSpans,
        visibleSpanIds: visibleSpans, perceivedSpanIds: perceivedSpans });
    }
    for (const [id, claim] of graph.world.claims) {
      if (claim.predicate !== 'event' && claim.predicate !== 'intent_conceal' && !claim.qualifiers?.kind
        && !shared.claims.has(id) && claim.value.kind === 'text'
        && !graph.events.has(claim.value.value) && !graph.entities.has(claim.value.value)) {
        terms(claim.value.value);
      }
    }
  }
  const floorsWithHiddenEvidence = new Set(secretFloors);
  for (const span of graph.spans.values()) {
    if (span.floorId > floor) continue;
    if ((!shared ? span.eventIds.length > 0 : visibleSpans.has(span.id)) && span.eventIds.every(id => visibleEvents.has(id))) {
      visibleSpans.add(span.id);
      visibleFloors.add(span.floorId);
    } else {
      visibleSpans.delete(span.id);
      const original = graph.world?.spans.get(span.id);
      if (original && (isRestrictedSpan(original) || original.perception.audience !== 'scene'
        || !!original.perception.recipients?.length || !!original.perception.excluded?.length)) {
        terms(original.text);
        unwitnessedUpdates.add(original.floorId);
      }
      floorsWithHiddenEvidence.add(span.floorId);
      // A calendar-only narration has no event to grant a verbatim quote. Its
      // numeric time movement is still public unless the floor has private evidence.
      if (span.eventIds.length || original?.kind !== 'narration' || unwitnessedUpdates.has(span.floorId)
        || !graph.timeline?.floorClocks.get(span.floorId)?.mark) secretFloors.add(span.floorId);
    }
  }
  for (const original of graph.world?.spans.values() ?? []) {
    if (original.floorId > floor || visibleSpans.has(original.id) || perceivedSpans.has(original.id)) continue;
    if (isRestrictedSpan(original) || original.perception.audience !== 'scene'
      || !!original.perception.recipients?.length || !!original.perception.excluded?.length) {
      terms(original.text);
      unwitnessedUpdates.add(original.floorId);
      floorsWithHiddenEvidence.add(original.floorId);
      secretFloors.add(original.floorId);
    }
  }
  for (const floorId of visibleFloors) secretFloors.delete(floorId);
  for (const id of shared?.entities.keys() ?? []) visibleEntities.add(id);
  const excluded = new Set<string>();
  const exclude = (id: string, nodeType: RecallExcludedItem['nodeType'], reason: string) => {
    if (!excluded.has(id)) excludedItems.push({ id, nodeType, reason });
    excluded.add(id);
    return false;
  };
  const eventAllowed = (event: EventNode) => visibleEvents.has(event.id) || exclude(event.id, 'event',
    actors.map(id => knowledgeOf(id, event.id).status).join(', ') || 'character perspective has no audience');
  // 短命题只检查整栏照抄，长命题同时检查嵌入其他文字的情况。
  const revealsSecret = (text: string) => shortFacts.has(normalizeSecretText(text)) || containsSecretText(secretTerms, text);
  const edgeAllowed = (edge: GraphEdge) => {
    const assertion = graph.world?.assertionHistory.get(edge.id);
    const visible = (id: string) => visibleEntities.has(id) || visibleEvents.has(id);
    const personal = cognitiveKinds.has(edge.kind) || edge.kind === 'CONCEALS';
    const needsClaim = edge.kind === 'STATE' || edge.kind === 'SYNONYM'
      || assertion && graph.world?.claims.get(assertion.claim)?.predicate === 'same_identity';
    const supported = !shared || !assertion || (!options.excludedClaims?.has(assertion.claim)
      && assertion.evidence.every(id => !options.excludedSpans?.has(id) && (visibleSpans.has(id) || perceivedSpans.has(id))));
    const allowed = actors.length && visible(edge.fromId) && visible(edge.toId) && supported
      && (!personal || actors.every(actor => actor === edge.fromId))
      && ![edge.label, edge.detail ?? ''].some(revealsSecret)
      && (!shared || !needsClaim || assertion && shared.claims.has(assertion.claim));
    return !!allowed || exclude(edge.id, 'edge', 'missing personal evidence');
  };
  const entities = input.entities?.filter(e => visibleEntities.has(e.id)).map(e => {
    const known = shared?.entities.get(e.id);
    const summary = unionMember ? '' : knownTraitTexts(shared, e.id).join('、');
    const { embedding, embeddingMetadata, ...identity } = e;
    // 旧图没有角色名录证据，合并时只可使用实体 ID。
    return { ...identity, name: known?.knownName ?? (shared || unionMember ? e.id : e.name),
      aliases: known?.knownAliases ?? [], summary };
  });
  const chapterAllowed = (chapter: ChapterSummaryNode) => {
    const ids = chapter.audienceEntityIds;
    const allowed = (chapter.perspectiveScope === 'shared' || chapter.perspectiveScope === 'actor' && !!ids?.length)
      && chapter.status === 'ok' && chapter.floorEnd <= floor && actors.length > 0
      && (!ids?.length || actors.every(id => ids.includes(id)))
      && chapter.milestoneEventIds.every(id => visibleEvents.has(id))
      && chapter.keyEntityIds.every(id => visibleEntities.has(id))
      && (!graph.world || !!shared && chapterAssertionsValid(graph.world, chapter, shared, visibleEvents))
      && ![chapter.title, chapter.summary, chapter.storyTimeSpan ?? '', ...chapter.netStateChanges].some(revealsSecret);
    return allowed || exclude(chapter.id, 'chapter', !chapter.perspectiveScope || chapter.perspectiveScope === 'omniscient'
      ? 'omniscient chapter excluded in restricted view' : 'chapter outside authorized perspective');
  };
  // 仅有楼号的回收或失效无法证明由哪一事件触发，不能用无关公开事件授权。
  const redactEdge = (edge: GraphEdge) => edge.kind === 'STATE' && edge.invalidAtFloor !== undefined && unwitnessedUpdates.has(edge.invalidAtFloor)
    ? { ...edge, invalidAtFloor: undefined } : edge;
  const witnessedFloors = new Set([...visibleEvents].map(id => graph.events.get(id)!.floorId));
  for (const edge of graph.edges.values()) {
    if (edge.kind === 'KNOWS' && active(edge, floor) && actors.every(id => edge.fromId === id)
      && visibleEvents.has(edge.toId)) witnessedFloors.add(edge.sourceFloor);
  }
  // 知道命题不等于读过原文。只从最终可见的原始证据授权引文，转述片段不替代原证据。
  const direct = new Map<string, Set<string>>();
  for (const a of graph.world?.assertions.values() ?? []) {
    if (!visibleEvents.has(a.claim)) continue;
    if (a.scope.kind === 'belief') {
      const event = graph.events.get(a.claim)!;
      if (a.acquiredAt.floorOrder !== event.floorId) continue;
      const actor = a.scope.holder;
      if (!event.actorIds.includes(actor) && !a.observations.some(id => {
        const o = graph.world?.observations.get(id);
        return o?.via === 'witness' && o.observer === actor && o.at.floorOrder === event.floorId;
      })) continue;
      if (!direct.has(a.claim)) direct.set(a.claim, new Set());
      direct.get(a.claim)!.add(actor);
    }
  }
  const sanitizeVisibleEvent = (event: EventNode): EventNode => {
    const { causalNotes, mvuDiffNotes, mvuDiscrepancy, ...visible } = event;
    if (!canUseActorEventVector(event)) delete visible.embedding;
    const ids = evidence?.get(event.id);
    const support = [...ids ?? []].filter(id => visibleSpans.has(id));
    const witnessed = ids?.size ? support.length > 0 : actors.every(actor =>
      graph.world ? direct.get(event.id)?.has(actor) : event.actorIds.includes(actor));
    visible.verbatimQuotes = !witnessed ? [] : (ids?.size ? event.verbatimQuotes.filter(q =>
      support.some(id => graph.world?.spans.get(id)?.text.includes(q))) : event.verbatimQuotes)
      .filter(q => !containsSecretText(secretTerms, q));
    // 同片段还记录了未授权事件时，整段原文不可引用，亲历的事件本身仍有观察依据。
    if (!witnessed) {
      delete visible.sceneTag;
      const witnessedLoop = ids?.size
        ? [...ids].some(id => perceivedSpans.has(id)) && actors.every(actor => direct.get(event.id)?.has(actor))
        : actors.every(actor => views.get(actor)?.witnesses.has(event.id));
      if (!witnessedLoop) delete visible.openLoop;
    }
    if (visible.openLoop && [visible.openLoop.description, visible.openLoop.triggerCondition].some(revealsSecret)) {
      delete visible.openLoop;
    }
    if (visible.openLoop?.resolvedAtFloor !== undefined
      && !witnessedResolution(visible.openLoop, floor, witnessedFloors, unwitnessedUpdates, visibleEvents,
        graph.world?.commitmentResolutionEvidence.get(event.id), perceivedSpans)) {
      visible.openLoop = pendingLoopSnapshot(visible.openLoop);
    }
    return visible;
  };
  const authorizedLoops = new Map<string, NonNullable<EventNode['openLoop']>>();
  for (const id of visibleEvents) {
    const source = graph.events.get(id)!;
    if (!source.openLoop && !(input.verbatimQuotes?.length && source.verbatimQuotes.length)) continue;
    const event = sanitizeVisibleEvent(source);
    if (event.openLoop) authorizedLoops.set(id, event.openLoop);
    if (!input.verbatimQuotes?.length) continue;
    if (!quotes.has(event.floorId)) quotes.set(event.floorId, new Set());
    for (const quote of event.verbatimQuotes) quotes.get(event.floorId)!.add(quote);
  }
  const visibleText = input.verbatimQuotes?.length || !unionMember && (input.timeline ?? graph.timeline)?.active
    ? visibleFloorText(graph, visibleSpans) : new Map<number, string[]>();
  const timeline = !unionMember && actors.length
    ? visibleTimeline(graph, input, floor, secretFloors, secretTerms, floorsWithHiddenEvidence, visibleText) : undefined;
  const result: PerspectiveResult = { ...input, timeline, restrictedFacts, secretTerms, secretFloors, entities, actorView: shared, visibleSpanIds: visibleSpans, authorizedLoops,
    events: input.events?.filter(eventAllowed).map(sanitizeVisibleEvent),
    bridgeEvents: input.bridgeEvents?.filter(eventAllowed).map(sanitizeVisibleEvent),
    recalledEvents: input.recalledEvents?.filter(eventAllowed).map(sanitizeVisibleEvent),
    edges: input.edges?.filter(edgeAllowed).map(redactEdge),
    spans: input.spans?.filter(span => visibleSpans.has(span.id) || exclude(span.id, 'span', 'missing span evidence'))
      .map(span => {
        const speaker = graph.world?.spans.get(span.id)?.speaker;
        return { ...span, entityIds: span.entityIds.filter(id => visibleEntities.has(id)),
          speaker: shared || unionMember ? (speaker && shared?.entities.get(speaker)?.knownName) || '' : span.speaker };
      }),
    chapters: input.chapters?.filter(chapterAllowed),
    verbatimQuotes: input.verbatimQuotes?.filter((q, index) =>
      (q.spanId ? visibleSpans.has(q.spanId) : quotes.get(q.floorId)?.has(q.text)
        || visibleText.get(q.floorId)?.some(text => text.includes(q.text))) ||
        exclude('quote:' + q.floorId + ':' + index, 'span', 'missing quote evidence')),
    protectedEvents: input.protectedEvents && new Set([...input.protectedEvents].filter(id => visibleEvents.has(id))),
    protectedEdges: input.protectedEdges?.filter(edgeAllowed).map(redactEdge), excludedItems,
    epistemicHighlights: epistemicHighlights.filter(item => visibleEvents.has(item.targetId) && actors.includes(item.actorId)),
  };
  return { result, visibleEvents, floorsWithHiddenEvidence };
}

// 同一事件只输出一次。原话、场景和结案必须对所有知情者安全。
function commonLoop(a?: EventNode['openLoop'], b?: EventNode['openLoop']) {
  if (!a || !b) return;
  return a.status === b.status && a.resolvedAtFloor === b.resolvedAtFloor ? a : pendingLoopSnapshot(a);
}

function unionPerspectives(graph: ProjectedGraph, actors: string[], input: PerspectiveInput,
  options: PerspectiveOptions, index: PerspectiveIndex): PerspectiveResult {
  const eventKnownBy = new Map<string, string[]>(), spanKnownBy = new Map<string, string[]>();
  const entityKnownBy = new Map<string, string[]>(), edgeKnownBy = new Map<string, string[]>(), chapterKnownBy = new Map<string, string[]>();
  const commonNames = new Map<string, Set<string>>(), commonTraits = new Map<string, Set<string>>();
  const authorizedLoops = new Map<string, NonNullable<EventNode['openLoop']>>();
  const entities = new Map<string, EntityNode>(), events = new Map<string, EventNode>();
  const edges = new Map<string, GraphEdge>(), spans = new Map<string, EvidenceSpan>();
  const quotes = new Set<WireEncodeInput['verbatimQuotes'][number]>();
  const epistemicHighlights: PerspectiveResult['epistemicHighlights'] = [];
  const floorsWithHiddenEvidence = new Set<number>();
  let secretFloors = new Set<number>(), secretTerms = new Set<string>(), restrictedFacts = new Set<string>();
  let excludedItems: RecallExcludedItem[] = [];
  const intersect = <T>(current: Set<T>, next: Set<T>) => {
    for (const value of current) if (!next.has(value)) current.delete(value);
  };
  // 逐人合并，复用同一历史切面、证据和认知边索引，不保留多份世界视图。
  for (const actor of actors) {
    const recordOwner = (map: Map<string, string[]>, id: string) => {
      const owners = map.get(id);
      if (!owners) map.set(id, [actor]);
      else if (owners.at(-1) !== actor) owners.push(actor); // 普通边和保护边可引用同一条记录。
    };
    const stateChangeFloors = options.stateChangeFloors && new Set<number>();
    const { result: view, visibleEvents, floorsWithHiddenEvidence: hidden } = filterAudience(
      graph, 'character', [actor], input, { ...options, stateChangeFloors }, index, true);
    for (const floor of stateChangeFloors ?? []) options.stateChangeFloors!.add(floor);
    for (const floor of hidden) floorsWithHiddenEvidence.add(floor);
    if (actor === actors[0]) {
      ({ secretFloors, secretTerms, restrictedFacts, excludedItems } = view);
    } else {
      intersect(secretFloors, view.secretFloors);
      intersect(secretTerms, view.secretTerms);
      intersect(restrictedFacts, view.restrictedFacts);
      const excluded = new Set(view.excludedItems.map(item => item.id));
      excludedItems = excludedItems.filter(item => excluded.has(item.id));
    }
    for (const id of visibleEvents) {
      const owners = eventKnownBy.get(id);
      const loop = view.authorizedLoops?.get(id);
      const allowed = owners ? commonLoop(authorizedLoops.get(id), loop) : loop;
      if (allowed) authorizedLoops.set(id, allowed);
      else authorizedLoops.delete(id);
      recordOwner(eventKnownBy, id);
    }
    for (const id of view.visibleSpanIds!) recordOwner(spanKnownBy, id);
    for (const rows of [view.events, view.bridgeEvents, view.recalledEvents]) for (const event of rows ?? []) {
      const prior = events.get(event.id);
      if (!prior) events.set(event.id, event);
      else {
        prior.verbatimQuotes = prior.verbatimQuotes.filter(text => event.verbatimQuotes.includes(text));
        if (!event.sceneTag) delete prior.sceneTag;
        prior.openLoop = commonLoop(prior.openLoop, event.openLoop);
      }
    }
    for (const entity of view.entities ?? []) {
      const { id } = entity;
      recordOwner(entityKnownBy, id);
      const names = new Set([entity.name, ...entity.aliases]);
      names.delete(id);
      const traits = new Set(knownTraitTexts(view.actorView, id));
      const prior = entities.get(id);
      if (!prior) {
        entities.set(id, entity);
        commonNames.set(id, names);
        commonTraits.set(id, traits);
      } else {
        intersect(commonNames.get(id)!, names);
        intersect(commonTraits.get(id)!, traits);
      }
    }
    for (const rows of [view.edges, view.protectedEdges]) for (const edge of rows ?? []) {
      recordOwner(edgeKnownBy, edge.id);
      if (!edges.has(edge.id) || edge.invalidAtFloor === undefined) edges.set(edge.id, edge);
    }
    for (const span of view.spans ?? []) {
      const prior = spans.get(span.id);
      if (!prior) spans.set(span.id, span);
      else {
        prior.speaker ||= span.speaker;
        prior.entityIds = [...new Set([...prior.entityIds, ...span.entityIds])];
      }
    }
    for (const chapter of view.chapters ?? []) recordOwner(chapterKnownBy, chapter.id);
    for (const quote of view.verbatimQuotes ?? []) quotes.add(quote);
    for (const item of view.epistemicHighlights) epistemicHighlights.push(item);
  }
  // 仅在知情者之间求交。无共同称呼时回退实体 ID，避免泄露任一角色的个人称呼。
  for (const [id, entity] of entities) {
    const names = commonNames.get(id)!;
    const canonical = graph.entities.get(id)?.name;
    entity.name = canonical && names.has(canonical) ? canonical : names.values().next().value ?? id;
    names.delete(entity.name);
    entity.aliases = [...names];
    entity.summary = [...commonTraits.get(id)!].join('、');
  }
  const visibleSpanIds = new Set(spanKnownBy.keys());
  const timeline = visibleTimeline(graph, input, index.floor, secretFloors, secretTerms, floorsWithHiddenEvidence,
    visibleFloorText(graph, visibleSpanIds));
  // 保留输入的检索顺序，不按首次授权角色重新排序。
  const ordered = <T extends { id: string }>(rows: T[] | undefined, allowed: Map<string, T>) =>
    rows?.flatMap(row => allowed.get(row.id) ?? []);
  return { ...input, timeline, secretFloors, secretTerms, restrictedFacts, excludedItems, epistemicHighlights,
    eventKnownBy, spanKnownBy, entityKnownBy, edgeKnownBy, chapterKnownBy, visibleSpanIds, authorizedLoops,
    entities: ordered(input.entities, entities), events: ordered(input.events, events),
    bridgeEvents: ordered(input.bridgeEvents, events), recalledEvents: ordered(input.recalledEvents, events),
    edges: ordered(input.edges, edges), protectedEdges: ordered(input.protectedEdges, edges),
    spans: ordered(input.spans, spans), chapters: input.chapters?.filter(chapter => chapterKnownBy.has(chapter.id)),
    verbatimQuotes: input.verbatimQuotes?.filter(quote => quotes.has(quote)),
    protectedEvents: input.protectedEvents && new Set([...input.protectedEvents].filter(id => eventKnownBy.has(id))),
  };
}

function visibleFloorText(graph: ProjectedGraph, visibleSpans: Iterable<string>) {
  const visibleText = new Map<number, string[]>();
  for (const id of visibleSpans) {
    const span = graph.world?.spans.get(id) ?? graph.spans.get(id);
    if (!span) continue;
    if (!visibleText.has(span.floorId)) visibleText.set(span.floorId, []);
    visibleText.get(span.floorId)!.push(span.text);
  }
  return visibleText;
}

function visibleTimeline(graph: ProjectedGraph, input: PerspectiveInput, floor: number, secretFloors: Set<number>,
  secretTerms: Set<string>, floorsWithHiddenEvidence: Set<number>, visibleText: Map<number, string[]>) {
  let timeline = input.timeline ?? graph.timeline;
  if (timeline?.active) {
    const clocks = new Map<string, Pick<FloorDelta, 'status' | 'proseHash' | 'timeMark'>>();
    const overrides: Record<string, FloorTimeMark | null> = {};
    const blocked = new Set(secretFloors);
    const hiddenAnchors = new Set<string>();
    for (const id of secretFloors) {
      const anchor = timeline.floorClocks.get(id)?.mark?.anchor;
      if (anchor) hiddenAnchors.add(normalizeSecretText(anchor));
    }
    for (const id of input.erasedFloors ?? []) blocked.add(id);
    for (const id of graph.world?.erasedSourceIds ?? []) {
      const source = graph.world?.sources.get(id);
      if (source) blocked.add(source.floorId);
    }
    for (const { floorId, swipeId } of graph.activeFloorSwipes) {
      if (floorId > floor || blocked.has(floorId)) continue;
      const clock = timeline.floorClocks.get(floorId);
      if (!clock) continue;
      const mark = { ...clock.mark };
      const witnessed = (value: string) => visibleText.get(floorId)?.some(text => text.includes(value));
      // Restore only witnessed repeats lost to omniscient deduplication. Explicit
      // day prefixes must still be valid at the original mark's destination.
      const raw = !clock.overridden && !mark.anchor && graph.world?.timeMarks.get(floorId);
      if (raw && raw.anchor) {
        const original = graph.timeline?.floorClocks.get(floorId) ?? clock;
        const label = normalizeFloorTimeMark(raw, { targetDayKey: formatClock(original.phase, original.day) })?.anchor;
        if (label && witnessed(label)) mark.anchor = label;
      }
      if (mark.anchor && (floorsWithHiddenEvidence.has(floorId) || hiddenAnchors.has(normalizeSecretText(mark.anchor)) || secretTerms.has(normalizeSecretText(mark.anchor)))
        && !witnessed(mark.anchor)) delete mark.anchor;
      if (mark.jump && !witnessed(mark.jump)) delete mark.jump;
      const key = floorId + ':' + swipeId;
      clocks.set(key, { status: 'ok', proseHash: graph.floorProseHashes?.get(floorId) ?? 'visible', timeMark: mark });
      if (clock.overridden) overrides[key] = mark;
    }
    timeline = replayTimeline(graph.activeFloorSwipes, clocks, blocked, undefined, overrides);
  }
  return timeline;
}

export function buildAdjudicatedActorView(graph: ProjectedGraph, audienceEntityIds: readonly string[], asOfFloor?: number) {
  const { actorView } = filterByPerspective(graph, { mode: 'character', entityIds: [...audienceEntityIds] }, { asOfFloor });
  if (!actorView) throw new Error('缺少认知快照');
  return actorView;
}

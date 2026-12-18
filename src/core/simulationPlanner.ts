import type { GraphEdge, ProjectedGraph } from '../types/graph';
import { selectEligibleDirectorSeeds, type DirectorSeed, type NpcAgendaRecord, type SimulationItem } from '../types/simulation';
import { getPredicateSpec, projectActorView } from './cognitive';
import { filterByPerspective } from './epistemic';
import { canonicalJson } from './hash';
import { getProjectionSource } from './ledger';
import type { LlmMessage } from './llmClient';
import { commitValidatedSimulationItem, createObjectiveSimulationRules, reconcileSimulationItem } from './simulationLedger';
import type { SimulationPromptInput } from './simulationRunner';
import { sliceProjectedGraphAsOfFloor } from './temporal';
import { resolveSimulationStage, type SimulationStageSnapshot } from './tensionEngine';

const NPC_SYSTEM_PROMPT = `你是 ChronoWeave 离场角色隔离规划器。你只代表本批次中拥有完全相同已知视野的离场角色，严格依据提供的受限视图（该角色真实亲历、已知事实、个人信念与未结案意图）构思镜头外的下一步意图与行动提议。

规则：
1. 严禁虚构或引用未出现在当前授权视图中的他人秘密、场外事件或他方内心。
2. 仅输出本批次角色的离场意图提议（offstage 固定为 true），不要擅自决定镜头前场景或越权改变其他无关角色的客观状态。
3. 直接输出单个合法 JSON 对象：{"thought":"简明核对本角色已知信息与合理动机","npcAgendas":[{"id":"string","entityId":"character ID","goal":"内部目标","summary":"幕后行动提议","observableSummary":"若浮现时外部可见迹象（可选）","visibility":"latent|rumor|surfaced","status":"active|resolved|diverged","offstage":true,"involvedEntityIds":["entity ID"],"sourceEventIds":["event ID"],"preconditions":[{"subject":"entity ID","predicate":"holder|location|life|faction|health","expectedValue":"前提取值或实体ID（preconditions 可选）"}]}]}。`;

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const activeAt = (edge: GraphEdge, floor: number) => edge.sourceFloor <= floor && edge.validFromFloor <= floor
  && (edge.invalidAtFloor === undefined || floor < edge.invalidAtFloor);
const graphAt = (graph: ProjectedGraph, floor: number) => graph.activeFloorSwipes.some(p => p.floorId > floor)
  ? sliceProjectedGraphAsOfFloor(graph, floor, { preserveDeletions: true }) : graph;

// A manual cast correction leaves the original implicit observations in the source revision.
// Remove those grants before filtering so they cannot authorize an event, a name or a span.
// Later reports have independent evidence and remain available.
function withoutRemovedWitnesses(graph: ProjectedGraph): ProjectedGraph {
  const world = graph.world;
  if (!world || !graph.manualOverrides.revisions.length) return graph;
  const removed = new Map<string, Set<string>>();
  for (const delta of getProjectionSource(graph)?.deltas ?? []) for (const event of delta.upsertEvents) {
    const current = graph.events.get(event.id);
    if (!current || current.floorId !== delta.floorId || current.swipeId !== delta.swipeId) continue;
    const missing = event.actorIds.map(id => world.mergedEntities.get(id) ?? id).filter(id => !current.actorIds.includes(id));
    if (missing.length) removed.set(event.id, new Set(missing));
  }
  if (!removed.size) return graph;
  const observations = new Map(world.observations), assertions = new Map(world.assertions), edges = new Map(graph.edges);
  for (const [id, o] of observations) {
    if (o.via === 'witness' && !o.informant && removed.get(o.claim)?.has(o.observer)
      && o.at.floorOrder === graph.events.get(o.claim)?.floorId) observations.delete(id);
  }
  for (const [id, a] of assertions) {
    if (a.scope.kind === 'belief' && removed.get(a.claim)?.has(a.scope.holder)
      && a.observations.length && !a.observations.some(o => observations.has(o))) {
      assertions.delete(id);
      edges.delete(id);
    }
  }
  return { ...graph, edges, world: { ...world, observations, assertions } };
}

function actorView(graph: ProjectedGraph, floorId: number, actorId: string) {
  const view = filterByPerspective(graph, { mode: 'character', entityIds: [actorId] }, {
    entities: [...graph.entities.values()], events: [...graph.events.values()], edges: [...graph.edges.values()],
    spans: [...graph.spans.values()], asOfFloor: floorId,
  });
  const personal = graph.world && projectActorView(graph.world, [actorId]);
  const events = view.events!.sort((a, b) => b.floorId - a.floorId || byId(a, b));
  const eventIds = new Set(events.map(e => e.id));
  const participants = new Set(events.flatMap(e => [...e.actorIds, ...e.targetIds]));
  const entities = view.entities!.map(({ id, name, kind, summary, aliases }) => ({ id, name, kind, summary, aliases })).sort(byId);
  const edges = view.edges!.filter(edge => activeAt(edge, floorId)).sort(byId);
  // The world graph drops superseded edges. Resolve the original ID by claim, never by the current objective value.
  const slots = [...personal?.stateSlots.values() ?? []];
  const slotIds = new Map<string, string>(slots.map(s => [s.claim, s.claim]));
  for (const a of graph.world?.assertionHistory.values() ?? []) {
    if (a.scope.kind === 'world' && slotIds.has(a.claim)) slotIds.set(a.claim, a.id);
  }
  const stateEdges = slots.map(({ subject, predicate, value, claim }) => ({
    id: slotIds.get(claim)!, fromId: subject, toId: value.kind === 'entity' ? value.id : String(value.value), label: predicate,
  }));
  for (const edge of edges) {
    if (edge.kind !== 'STATE') continue;
    const assertion = graph.world?.assertionHistory.get(edge.id);
    const claim = assertion && graph.world?.claims.get(assertion.claim);
    if (claim && getPredicateSpec(claim.predicate).cardinality === 'single') continue;
    const { id, fromId, toId, label } = edge;
    stateEdges.push({ id, fromId, toId, label });
  }
  stateEdges.sort(byId);
  // Holder and observer identify the viewer. The content, source and attitude must still match exactly.
  const assertions = [...personal?.beliefs ?? [], ...personal?.meta ?? []].map(({ claim, scope }) => {
    const { holder, ...judgment } = scope;
    return { claim, ...judgment };
  });
  const observations = personal?.observations.map(({ observer, ...o }) => o);
  const knownIdentities = [...personal?.entities.values() ?? []].filter(e => e.knownIdentities.length)
    .map(e => ({ id: e.id, knownIdentities: [...e.knownIdentities].sort() })).sort(byId);
  const fingerprint = canonicalJson({
    knownIdentities,
    entities: entities.filter(e => e.id !== actorId || participants.has(e.id) || personal?.entities.has(e.id)),
    events: events.map(({ id, openLoop, verbatimQuotes }) => ({ id, openLoop, verbatimQuotes })),
    edges: edges.filter(e => e.kind !== 'STATE').map(e => ['KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'].includes(e.kind)
      ? [e.kind, e.toId, e.label, e.detail] : e.id),
    spans: view.spans!.map(s => s.id).sort(), stateEdges,
    claims: [...personal?.claims.keys() ?? []].sort(), assertions: assertions.map(canonicalJson).sort(),
    observations: observations?.map(canonicalJson).sort(), slots: Object.fromEntries(personal?.stateSlots ?? []),
    perceived: personal?.spans,
  });
  const allowedClaims = new Set([...eventIds, ...slotIds.keys()]);
  const beliefs = assertions.filter(a => allowedClaims.has(a.claim)
    && (a.kind !== 'meta' || personal?.entities.has(a.subject)));
  return { fingerprint, entities, events, eventIds, stateEdges, beliefs, knownIdentities };
}

function* actorViews(graph: ProjectedGraph, floorId: number, actorIds: readonly string[]) {
  graph = withoutRemovedWitnesses(graphAt(graph, floorId));
  const ids = new Set(actorIds.map(id => graph.world?.mergedEntities.get(id) ?? id));
  for (const id of [...ids].sort()) {
    const entity = graph.entities.get(id);
    if (entity?.kind !== 'character' || entity.firstFloor > floorId) continue;
    yield { id, view: actorView(graph, floorId, id) };
  }
}

export function groupOffstageActorsByView(graph: ProjectedGraph, floorId: number, offstageCharacterIds: readonly string[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const { id, view } of actorViews(graph, floorId, offstageCharacterIds)) {
    groups.set(view.fingerprint, [...groups.get(view.fingerprint) ?? [], id]);
  }
  return [...groups.values()];
}

export function plannerSeeds({ simulation, mode, triggeredSeedIds }: SimulationPromptInput) {
  // Manual runs may have no floor delta and therefore no tension evaluation.
  return selectEligibleDirectorSeeds(simulation, mode,
    triggeredSeedIds.length ? triggeredSeedIds : simulation.directorSeeds.map(seed => seed.id));
}

function personalPlan(input: SimulationPromptInput, stage: SimulationStageSnapshot, id: string,
  view: ReturnType<typeof actorView>, eligible: DirectorSeed[]) {
  const entities = new Map(view.entities.map(({ id, name, kind, summary }) => [id, { id, name, kind, summary }]));
  const self = entities.get(id);
  const name = self && self.name !== id ? self.name : input.graph.entities.get(id)?.name ?? id;
  entities.set(id, { id, name, kind: 'character', summary: self?.summary ?? '' });
  const witnessed = new Set(input.activeEntityIds ?? view.events.filter(e => e.floorId === input.floorId)
    .flatMap(e => [...e.actorIds, ...e.targetIds]));
  const onstage = new Set([...stage.onstageEntityIds].filter(other => witnessed.has(other) && other !== id && entities.has(other)));
  const stateIds = new Set(view.stateEdges.map(edge => edge.id));
  const npcAgendas = [...input.simulation.npcAgendas.values()]
    .filter(item => item.entityId === id && item.status === 'active').sort(byId)
    .map(item => ({ id: item.id, entityId: item.entityId, goal: item.goal, summary: item.summary,
      visibility: item.visibility, status: item.status, offstage: true, locked: item.locked,
      involvedEntityIds: item.involvedEntityIds.filter(id => entities.has(id)),
      sourceEventIds: item.sourceEventIds?.filter(id => view.eventIds.has(id)),
      requiredStateEdgeIds: item.requiredStateEdgeIds?.filter(id => stateIds.has(id)) }));
  const seeds = eligible.filter(seed => seed.involvedEntityIds.includes(id)
    && seed.involvedEntityIds.every(other => other === id || entities.has(other) && !stage.offstageCharacterIds.includes(other)));
  const payload = {
    mode: input.mode, floorId: input.floorId, knownIdentities: view.knownIdentities, onstageEntityIds: [...onstage].sort(),
    entities: [...entities.values()].sort(byId).map(e => ({ ...e, onstage: onstage.has(e.id) })),
    recentEvents: view.events.slice(0, input.mode === 'epoch' ? 50 : 16)
      .map(({ id, modality, atom, actorIds, targetIds }) => ({ id, modality, atom, actorIds, targetIds })),
    stateEdges: view.stateEdges, beliefs: view.beliefs, npcAgendas,
    directorSeeds: seeds.map(({ id, instruction, visibility, involvedEntityIds }) => ({ id, instruction, visibility, involvedEntityIds })),
  };
  return { payload, seeds };
}

function collectGroups(input: SimulationPromptInput, stage: SimulationStageSnapshot, eligible: DirectorSeed[], ids: readonly string[]) {
  const groups = new Map<string, ReturnType<typeof personalPlan> & { actorIds: string[] }>();
  for (const { id, view } of actorViews(input.graph, input.floorId, ids)) {
    const plan = personalPlan(input, stage, id, view, eligible);
    // Only the roster may differ. Never perform a second, group-wide private lookup.
    const key = canonicalJson([view.fingerprint, plan.payload]);
    const group = groups.get(key);
    if (group) group.actorIds.push(id);
    else groups.set(key, { ...plan, actorIds: [id] });
  }
  return [...groups.values()].map(({ actorIds, payload, seeds }) => {
    const messages: LlmMessage[] = [{ role: 'system', content: NPC_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify({ ...payload, offstageEntityIds: actorIds }) }];
    return { actorIds, messages, seeds };
  });
}

export function buildIsolatedNpcPlannerPrompt(input: SimulationPromptInput, groupActorIds: readonly string[]): LlmMessage[] {
  const stage = resolveSimulationStage(input.graph, input.floorId, input.activeEntityIds, input.delta);
  const groups = collectGroups(input, stage, plannerSeeds(input), groupActorIds);
  if (groups.length !== 1 || groupActorIds.some(id => !stage.offstageCharacterIds.includes(id))) {
    throw new Error('离场规划批次必须具有相同的授权视野');
  }
  return groups[0].messages;
}

export function buildNpcPlannerBatches(input: SimulationPromptInput, stage: SimulationStageSnapshot, eligible: DirectorSeed[]) {
  return collectGroups(input, stage, eligible, stage.offstageCharacterIds);
}

export function planWorldSimulation(input: SimulationPromptInput, stage: SimulationStageSnapshot, eligible: DirectorSeed[],
  batches: ReturnType<typeof buildNpcPlannerBatches>): SimulationPromptInput | undefined {
  const { graph, simulation, floorId, mode, settings: { modules } } = input;
  const assigned = new Set(batches.flatMap(batch => batch.seeds.map(seed => seed.id)));
  const worldSeeds = eligible.filter(seed => !assigned.has(seed.id));
  const active = (item: SimulationItem) => item.status === 'active';
  const worldItems = modules.causalRipple || modules.dynamicEvents || modules.factionDynamics;
  const recentFacts = worldItems
    ? [...graph.events.values()].filter(event => event.modality === 'FACT' && event.floorId <= floorId
      && event.floorId > (simulation.tension.lastLlmFloorId ?? -1) && !graph.world?.retractions.has(event.id))
      .sort((a, b) => b.floorId - a.floorId || a.id.localeCompare(b.id)).slice(0, 16) : [];
  const needsWorld = mode === 'epoch' || !!input.timeAdvance || worldSeeds.length > 0
    || modules.factionDynamics && ([...simulation.factionStates.values()].some(active)
      || [...graph.entities.values()].some(entity => entity.kind === 'faction' && entity.firstFloor <= floorId))
    || modules.dynamicEvents && [...simulation.eventClocks.values()].some(active)
    || modules.causalRipple && [...simulation.causalBeats.values()].some(active)
    || (modules.causalRipple || modules.dynamicEvents) && !stage.offstageCharacterIds.length
    || worldItems && (recentFacts.length > 0 || input.shockEntityIds.length > 0);

  if (!needsWorld) return;
  return { ...input, groupActorIds: undefined, triggeredSeedIds: worldSeeds.map(seed => seed.id),
    shockEntityIds: [...new Set([...input.shockEntityIds, ...recentFacts.map(event => event.id)])],
    simulation: { ...simulation, directorSeeds: worldSeeds } };
}

export function validateProposedNpcAgendas(proposed: NpcAgendaRecord[], context: SimulationPromptInput): NpcAgendaRecord[] {
  if (!proposed.length) return [];
  const graph = graphAt(context.graph, context.floorId);
  const stage = resolveSimulationStage(graph, context.floorId, context.activeEntityIds, context.delta);
  const offstage = new Set(stage.offstageCharacterIds);
  const owners = new Set(context.groupActorIds ?? stage.offstageCharacterIds);
  const rules = createObjectiveSimulationRules(graph, context.floorId);
  const results: NpcAgendaRecord[] = [];
  for (const { recipientStates: _untrusted, ...proposal } of proposed) {
    const previous = context.simulation.npcAgendas.get(proposal.id);
    if (proposal.status === 'vetoed' || !proposal.offstage || !offstage.has(proposal.entityId) || !owners.has(proposal.entityId)
      || previous && (previous.locked || previous.status === 'vetoed' || previous.entityId !== proposal.entityId)) continue;
    const required = proposal.requiredStateEdgeIds ?? previous?.requiredStateEdgeIds;
    const merged = { ...previous, ...proposal, ...(required ? { requiredStateEdgeIds: required } : {}) };
    const checked = reconcileSimulationItem(merged, graph, context.floorId, rules);
    const validated: NpcAgendaRecord = { ...proposal, status: checked.status, propagationStage: 'validated' };
    results.push(commitValidatedSimulationItem(validated, previous));
  }
  return results;
}

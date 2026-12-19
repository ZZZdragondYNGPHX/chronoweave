import { maxBy } from './maxBy';
import type { EntityNode, FloorClockInfo, FloorDelta, FloorTimeMark, GraphEdge, ProjectedGraph } from '../types/graph';
import type { Observation, RevisionId, RevisionOp, SourceId } from '../types/cognitive';
import {
  nextSimulationCreatedAt, type ManualSimulationOverrides, type NpcAgendaRecord, type ProjectedSimulation, type SimulationDelta,
  type SimulationItem, type SimulationItemGroup, type SimulationOverrideAction, type SimulationRecipientState,
  type SimulationSettings, type SimulationSource, type SimulationTickRecord, type SimulationTimeOffset,
} from '../types/simulation';
import { compileDeltaToRevision, getPredicateSpec, isRestrictedSpan, slotKey, statePredicate } from './cognitive';
import { hashJson } from './hash';
import { buildStateSlotIndex } from './temporal';
import { tokenizeText } from './tokenizer';
import { evaluateWorldTension } from './tensionEngine';
import { formatClock, parseFloorTimeMark } from './timeline';

export const SIMULATION_GROUPS: readonly SimulationItemGroup[] = ['npcAgendas', 'factionStates', 'eventClocks', 'causalBeats'];
export function isSimulationSuppressed(item: SimulationItem): boolean {
  return item.visibility === 'latent' || item.propagationStage === 'proposed'
    || item.propagationStage === 'validated' || item.propagationStage === 'committed';
}

/** Older ticks have no propagation stage. Their visibility and evidence still apply. */
export function observableSimulationSummary(item: SimulationItem): string | undefined {
  if ((item.visibility !== 'rumor' && item.visibility !== 'surfaced')
    || isSimulationSuppressed(item) || item.status === 'diverged' || item.status === 'vetoed') return;
  return item.observableSummary?.trim() || undefined;
}

export function commitValidatedSimulationItem<T extends SimulationItem>(item: T, _previous?: SimulationItem): T {
  if (item.propagationStage !== 'validated' || item.status === 'diverged' || item.status === 'vetoed') return item;
  const summary = item.observableSummary?.trim();
  const { recipientStates: _derived, ...base } = item;
  if (item.visibility === 'latent' || !summary) return { ...base, propagationStage: 'committed' } as T;
  return { ...base, propagationStage: 'observable' } as T;
}

/** Only an explicit delivery can start a recipient's own sequence. Replays are no-ops. */
export function recordSimulationReception<T extends SimulationItem>(item: T, state: SimulationRecipientState): T {
  if (!observableSimulationSummary(item) || !state.entityId.trim() || !Number.isSafeInteger(state.floorId)
    || state.floorId < (item.source?.floorId ?? 0)
    || (state.swipeId !== undefined && (!Number.isSafeInteger(state.swipeId) || state.swipeId < 0))) return item;
  const recipients = item.recipientStates ?? [];
  const prior = recipients.find(row => row.entityId === state.entityId);
  if (state.stage === 'received') {
    if (prior) return item;
  } else if (prior?.stage !== 'received' || state.floorId < prior.floorId
    || !['accepted', 'doubted', 'rejected'].includes(state.stage)) return item;
  if (state.swipeId !== undefined && [item.source, prior].some(row => row?.floorId === state.floorId
    && row.swipeId !== undefined && row.swipeId !== state.swipeId)) return item;
  return { ...item, propagationStage: state.stage,
    recipientStates: [...recipients.filter(row => row !== prior), { ...state }] };
}

const receptionIds = (claim: string) => {
  const key = claim.slice('cl_sim_'.length);
  return { observation: 'obs_sim_' + key, assertion: 'as_sim_' + key };
};
const receptionAttitudes = { accepted: 'accepts', doubted: 'suspects', rejected: 'rejects' } as const;

/** Compute the operations against the same pre-transition item as recordSimulationReception.
 * The caller supplies the delivery/decision revision. Nothing is written by a tick or by injection. */
export function buildSimulationReceptionOps(item: SimulationItem, state: SimulationRecipientState, context: {
  revisionId: RevisionId; sourceId: SourceId; sequence?: number; via?: Observation['via'];
}): RevisionOp[] {
  if (recordSimulationReception(item, state) === item) return [];
  const observer = state.entityId, summary = observableSimulationSummary(item)!;
  const delivery = state.stage === 'received' ? state : item.recipientStates!.find(row => row.entityId === observer)!;
  const key = hashJson([item.id, summary, observer, delivery.floorId, delivery.swipeId, delivery.evidenceEventId]);
  const claim = 'cl_sim_' + key;
  const { observation, assertion } = receptionIds(claim);
  const at = { sourceId: context.sourceId, floorOrder: state.floorId, sequence: context.sequence ?? 0 };
  if (state.stage === 'received') return [
    { kind: 'upsert_claim', claim: { id: claim, subject: observer, predicate: 'event', modality: 'BELIEF',
      value: { kind: 'text', value: summary }, actorIds: [observer] } },
    { kind: 'record_observation', observation: { id: observation, observer, claim, at, evidence: [],
      via: context.via ?? (item.visibility === 'rumor' ? 'heard' : 'witness') } },
  ];
  return [{ kind: 'assert', value: { id: assertion, claim, acquiredAt: at, recordedIn: context.revisionId,
    scope: { kind: 'belief', holder: observer, attitude: receptionAttitudes[state.stage] }, observations: [observation], evidence: [] } }];
}

export interface ReceptionRequest { group: SimulationItemGroup; id: string; state: SimulationRecipientState }

/** Apply receipts and their evidence to drafts for one manifest commit. Never called by prompt delivery. */
export function applySimulationReceptions(delta: FloorDelta, simulation: ProjectedSimulation, overrides: ManualSimulationOverrides,
  path: SimulationSource[], requests: ReceptionRequest[]) {
  const revision = delta.revision ?? compileDeltaToRevision(delta);
  if (!revision.sourceId) return false;
  const items = new Map<string, SimulationItem>();
  for (const { group, id, state } of requests) {
    const key = group + ':' + id;
    const item = items.get(key) ?? simulation[group].get(id);
    if (!item || item.status !== 'active' || state.floorId !== delta.floorId
      || state.swipeId !== undefined && state.swipeId !== delta.swipeId) continue;
    const receipt = { ...state, swipeId: delta.swipeId, sourcePath: path };
    const event = delta.upsertEvents.find(e => e.id === receipt.evidenceEventId);
    if (receipt.evidenceEventId && !event) continue;
    const sequence = event?.sequence ?? delta.evidenceSpans.length;
    const ops = buildSimulationReceptionOps(item, receipt, { revisionId: revision.id, sourceId: revision.sourceId, sequence });
    const first = ops[0];
    if (!first || first.kind !== 'upsert_claim' && first.kind !== 'assert') continue;
    const claimId = first.kind === 'assert' ? first.value.claim : first.claim.id;
    // A concurrent explicit delivery may have been committed since the caller read the graph.
    const existing = revision.operations.some(op => (op.kind === 'upsert_claim' && first.kind === 'upsert_claim'
      && op.claim.id === claimId || op.kind === 'assert' && first.kind === 'assert' && op.value.id === first.value.id)
      && hashJson(op.sourcePath) === hashJson(path));
    if (existing) continue;
    for (const op of ops) if (op.kind === 'upsert_claim' || op.kind === 'assert' || op.kind === 'record_observation') {
      op.sourcePath = path;
      revision.operations.push(op);
    }
    items.set(key, recordSimulationReception(item, receipt));
    const entries = overrides.receptions ??= [];
    const createdAt = nextSimulationCreatedAt(simulation, undefined, overrides);
    const entry = { id, group, state: receipt, claimId, summaryHash: hashJson(observableSimulationSummary(item)), createdAt };
    const prior = entries.findIndex(r => r.group === group && r.id === id && r.claimId === claimId
      && (r.state.stage === 'received') === (receipt.stage === 'received') && hashJson(r.state.sourcePath) === hashJson(path));
    if (prior >= 0) entries[prior] = entry;
    else entries.push(entry);
  }
  if (!items.size) return false;
  delta.revision = revision;
  return true;
}

const signalText = (text: string) => text.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
const receptionAction = /听见|听到|听说|听闻|看见|看到|注意到|察觉|发现|目睹|获悉|得知|收到|读到|接到|拒绝|不信|不相信|否认|驳斥|怀疑|质疑|起疑|存疑|半信半疑|接受|确信|相信|认同|深信|信以为真/;
function reaction(text: string): SimulationRecipientState['stage'] | undefined {
  if (/拒绝|不信|不相信|否认|驳斥/.test(text)) return 'rejected';
  if (/怀疑|质疑|起疑|存疑|半信半疑/.test(text)) return 'doubted';
  if (/接受|确信|相信|认同|深信|信以为真/.test(text)) return 'accepted';
}

const noReception = /(?:没(?:有)?|未(?:曾)?|不曾)(?:听|看|收到|察觉|得知|获悉|发现|注意|相信)|心中|暗自|心里|假如|如果|[?？]|是否|会不会|真的吗|是不是|打听/;

function characterNames(entities: Iterable<EntityNode>) {
  return [...entities].filter(e => e.kind === 'character')
    .flatMap(actor => [actor.name, ...actor.aliases].filter(Boolean).map(name => ({ id: actor.id, name })))
    .sort((a, b) => b.name.length - a.name.length);
}

// Keep the subject, signal and reaction in the same evidence. A later
// question or another character's reaction cannot decide the whole event.
function receptionClauses(text: string, actorId: string, characters: ReturnType<typeof characterNames>, actors: ReadonlySet<string>) {
  return text.split(/[，,。；;！!\n]|(?<=[?？])|(?=追问)/u).filter(clause => {
    const match = receptionAction.exec(clause);
    if (!match || noReception.test(clause)) return false;
    const prefix = clause.slice(0, match.index).trim();
    if (/问/.test(prefix)) return false;
    const subjects = characters.filter(n => prefix.includes(n.name))
      .sort((a, b) => prefix.lastIndexOf(b.name) - prefix.lastIndexOf(a.name));
    if (!subjects.length) return actors.size === 1;
    const subject = subjects[0];
    if (subjects.some(n => n.name === subject.name && n.id !== subject.id)) return false;
    if (subject.id === actorId) return true;
    // Joint subjects such as “林和小满都听见…”.
    if (!actors.has(subject.id)) return false;
    let end = prefix.lastIndexOf(subject.name);
    for (const other of subjects.slice(1)) {
      const start = prefix.lastIndexOf(other.name);
      if (!actors.has(other.id) || !/^[和与、及跟]+$/.test(prefix.slice(start + other.name.length, end).trim())) return false;
      if (other.id === actorId) return true;
      end = start;
    }
    return false;
  }).map(signalText);
}

const normalizeReport = (text: string) => text
  .replace(/城([东南西北])的?(?:大|城)?门/g, '$1门')
  .replace(/(?:已(?:经)?)?(?:解除|撤销|取消|结束|打破|冲破)(?:了)?(?:的)?封(?:锁|闭|住)/g, '解封')
  .replace(/(?:已(?:经)?)?(?:解除|撤销|取消|结束)(?:了)?(?:的)?(?:关闭|戒严)/g, '开放')
  .replace(/(?:已(?:经)?)?(?:取消|中止|放弃|停止)(?:了)?(?:的)?(?:撤离|离开|撤退)/g, '滞留')
  .replace(/(?:已(?:经)?)?(?:被?封(?:锁|闭|住|了)|被封$)/g, '封锁')
  .replace(/离开|撤走|撤退/g, '撤离')
  .replace(/到达/g, '抵达')
  .replace(/阵亡/g, '死亡')
  .replace(/生还/g, '存活');
const reportTerms = (text: string) => new Set(tokenizeText(text).tokens.filter(token => token.length > 1));

// 同义词归一后仍需命中原动作。未识别的谓词只接受完整转述，避免凭地点和助词推断信念。
const opposingPredicates = [
  [['撤离'], ['抵达', '进驻', '滞留']],
  [['封锁', '关闭'], ['解封', '开放', '打开']],
  [['死亡'], ['存活']],
  [['失败'], ['成功']],
  [['背叛'], ['效忠']],
  [['上涨'], ['下降']],
  [['占领'], ['失守']],
] as const;
const reportPredicates = [...opposingPredicates.flat(2), '增援', '支援', '集结', '投降'];
const polarityNegation = /解除|撤销|取消|并非|不再|并未|没|未|不|无/;

function deliveredReportMatcher(signal: string, item: SimulationItem, entities: ReadonlyMap<string, EntityNode>, targeted: boolean) {
  const report = normalizeReport(signal);
  const anchors = item.involvedEntityIds.flatMap(id => {
    const entity = entities.get(id);
    if (!entity) return [];
    const names = [entity.name, ...entity.aliases].map(name => normalizeReport(signalText(name))).filter(Boolean);
    const anchor = names.find(name => report.includes(name));
    return anchor ? [{ anchor, names }] : [];
  });
  const gate = report.match(/[东南西北]门/)?.[0];
  const terms = reportTerms(report);
  const predicates = reportPredicates.filter(word => report.includes(word));
  const conflicts = opposingPredicates.flatMap(([left, right]) => [
    ...(left.some(word => report.includes(word)) ? right : []),
    ...(right.some(word => report.includes(word)) ? left : []),
  ]);
  return (clause: string) => {
    let text = normalizeReport(clause);
    if (conflicts.some(word => text.includes(word))) return false;
    // 显式指向条目可补足“相信了这条消息”一类省略句，不能覆盖明确的相反动作。
    if (targeted && !reportPredicates.some(word => text.includes(word))) return true;
    for (const { anchor, names } of anchors) {
      const alias = names.find(name => text.includes(name));
      if (!alias) return false;
      text = text.replace(alias, () => anchor);
    }
    if (polarityNegation.test(report) !== polarityNegation.test(text)) return false;
    if (text.includes(report)) return true;
    if (!predicates.length || !predicates.every(word => text.includes(word))) return false;
    if (gate && !text.includes(gate)) return false;
    // A location alone, or two overlapping bigrams from one name, is insufficient.
    const words = reportTerms(text);
    const shared = [...terms].filter(term => words.has(term));
    if (shared.length < 2 || shared.length * 2 < terms.size) return false;
    if (shared.every(term => anchors.some(({ anchor }) => anchor.includes(term)))) return false;
    const first = shared[0], last = shared.at(-1)!;
    return report.indexOf(first) + first.length <= report.lastIndexOf(last);
  };
}

/** Require an attributed action in non-private evidence. A delivery only narrows an explicit reference. */
export function detectSimulationReceptions(delta: FloorDelta, graph: ProjectedGraph, simulation: ProjectedSimulation,
  delivered: ReadonlySet<string>) {
  const requests: ReceptionRequest[] = [];
  const spans = new Map((delta.revision ?? compileDeltaToRevision(delta)).operations.flatMap(op =>
    op.kind === 'upsert_span' ? [[op.span.id, op.span] as const] : []));
  const entities = new Map(graph.entities);
  for (const e of delta.upsertEntities) entities.set(e.id, e);
  const allCharacters = characterNames(entities.values());
  const events = delta.upsertEvents.map((event, i) => ({ event, sequence: event.sequence ?? i })).sort((a,b) => a.sequence - b.sequence);
  for (const { event } of events) {
    if (event.modality !== 'FACT' || !event.actorIds.length) continue;
    const evidence = delta.evidenceSpans.filter(s => s.eventIds.includes(event.id)).map(s => spans.get(s.id));
    if (!evidence.length || evidence.some(s => !s || s.floorId !== delta.floorId || isRestrictedSpan(s)
      || s.perception.audience !== 'scene' || s.perception.channel === 'internal')) continue;
    const jointActors = new Set(event.actorIds);
    const source = evidence.map(s => s!.text).join('。');
    for (const entityId of event.actorIds) {
      if (entities.get(entityId)?.kind !== 'character' || evidence.some(s => s!.perception.excluded?.includes(entityId))) continue;
      const action = receptionClauses(event.atom, entityId, allCharacters, jointActors);
      const prose = receptionClauses(source, entityId, allCharacters, jointActors);
      if (!action.length || !prose.length) continue;
      for (const group of SIMULATION_GROUPS) for (const item of simulation[group].values()) {
        const summary = observableSimulationSummary(item);
        if (!summary || item.status !== 'active') continue;
        const signal = signalText(summary);
        if (!signal) continue;
        const matches = delivered.has(item.id)
          ? deliveredReportMatcher(signal, item, entities, event.targetIds.includes(item.id))
          : (text: string) => text.includes(signal);
        const related = action.filter(matches);
        if (!related.length || !prose.some(matches)) continue;
        // 听说甲、相信乙时，乙的态度不能写入甲的信念。
        const decision = reaction(related.join('。'));
        const state = { entityId, floorId: delta.floorId, swipeId: delta.swipeId, evidenceEventId: event.id };
        requests.push({ id: item.id, group, state: { ...state, stage: 'received' } });
        if (decision) requests.push({ id: item.id, group, state: { ...state, stage: decision } });
      }
    }
  }
  return requests;
}

const moduleForGroup = { npcAgendas: 'npcAutonomy', factionStates: 'factionDynamics', eventClocks: 'dynamicEvents', causalBeats: 'causalRipple' } as const;
function matchesPath(path: SimulationSource[] | undefined, active: ReadonlyMap<number, number>): boolean {
  return !path || path.every(source => active.get(source.floorId) === source.swipeId);
}
const activeEdgeAt = (edge: GraphEdge, floor: number) => edge.sourceFloor <= floor && edge.validFromFloor <= floor
  && (edge.invalidAtFloor === undefined || floor < edge.invalidAtFloor);
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 提案、投影与 Pulse 共用的客观可行性校验器。 */
export function createObjectiveSimulationRules(graph: ProjectedGraph, floorId = Infinity) {
  const effectiveFloor = Number.isFinite(floorId) ? floorId : maxBy(graph.activeFloorSwipes, p => p.floorId, 0);
  const characters = characterNames(graph.entities.values());
  const dead = new Set<string>();
  const isDeadText = (value?: string) => !!value && /^(?:死亡|已死|dead)$/i.test(value.trim());
  const deadValue = (value: string) => isDeadText(value) || isDeadText(graph.entities.get(value)?.name);
  for (const slot of graph.world?.stateSlots.values() ?? []) {
    if (slot.scope !== 'world' || slot.predicate !== 'life' || slot.at.floorOrder > effectiveFloor) continue;
    const value = slot.value.kind === 'entity' ? slot.value.id : String(slot.value.value);
    if (deadValue(value)) dead.add(slot.subject);
  }
  const index = buildStateSlotIndex({ ...graph, world: undefined });
  const activeSlots = new Map<string, Set<string>>();
  function valueOf(subject: string, predicate: string) {
    const slot = graph.world?.stateSlots.get(slotKey('world', subject, predicate));
    if (slot && slot.at.floorOrder <= effectiveFloor) return slot.value.kind === 'entity' ? slot.value.id : String(slot.value.value);
    if (graph.world && !slot) {
      // 历史切面若晚于 effectiveFloor 才被覆盖，仍回退到历史状态槽检查
      const history = graph.world.stateSlotHistory.get(slotKey('world', subject, predicate));
      const historical = history?.filter(item => item.at.floorOrder <= effectiveFloor).at(-1);
      if (historical) return historical.value.kind === 'entity' ? historical.value.id : String(historical.value.value);
      return;
    }
    return index.getStatesAtFloor(subject, effectiveFloor, predicate).find(state => activeEdgeAt(state.edge, effectiveFloor))?.valueId;
  }
  function slotsOf(subject: string) {
    let ids = activeSlots.get(subject);
    if (ids) return ids;
    ids = new Set<string>();
    for (const { edge, slotPredicate, valueId } of index.getStatesAtFloor(subject, effectiveFloor)) {
      if (!activeEdgeAt(edge, effectiveFloor) || graph.world?.retractions.has(edge.id) || graph.world?.supersededAt.has(edge.id)) continue;
      ids.add(edge.id);
      if (slotPredicate === 'life' && (deadValue(valueId) || isDeadText(edge.label) || isDeadText(edge.detail)
        || isDeadText(edge.label.split(/[:：]/)[1]))) dead.add(subject);
    }
    activeSlots.set(subject, ids);
    return ids;
  }
  function validState(id: string) {
    const edge = graph.edges.get(id);
    if (edge?.kind !== 'STATE' || !activeEdgeAt(edge, effectiveFloor) || graph.world?.retractions.has(id)
      || graph.world?.supersededAt.has(id)) return false;
    const assertion = graph.world?.assertions.get(id);
    const claim = assertion && graph.world?.claims.get(assertion.claim);
    if (claim && getPredicateSpec(claim.predicate).cardinality === 'single') {
      return assertion?.scope.kind === 'world' && [...graph.world!.stateSlots.values()].some(slot =>
        slot.scope === 'world' && slot.assertionId === id && slot.claim === claim.id);
    }
    const { predicate, reverse } = statePredicate(edge.label, graph.entities.get(edge.fromId)?.kind, graph.entities.get(edge.toId)?.kind);
    return !getPredicateSpec(predicate).supersedesOnChange || slotsOf(reverse ? edge.toId : edge.fromId).has(id);
  }
  const isDead = (id: string) => { slotsOf(id); return dead.has(id); };
  function feasible(item: SimulationItem) {
    for (const { subject, predicate, expectedValue } of item.preconditions ?? []) {
      const actual = valueOf(subject, predicate);
      if (!actual || actual !== expectedValue && graph.entities.get(actual)?.name !== expectedValue) return false;
    }
    if (!('entityId' in item) || !('offstage' in item)) return true;
    const agenda = item as NpcAgendaRecord;
    if (agenda.status === 'active' && isDead(agenda.entityId)) return false;
    const items = agenda.involvedEntityIds.filter(id => graph.entities.get(id)?.kind === 'item');
    if (!items.length) return true;
    const clauses = agenda.summary.split(/[，,；;。！!\n]|(?<=[?？])/u);
    for (const id of items) {
      const holder = valueOf(id, 'holder');
      if (!holder || holder === agenda.entityId || graph.entities.get(agenda.entityId)?.name === holder) continue;
      const entity = graph.entities.get(id)!;
      const names = [entity.name, ...entity.aliases].filter(Boolean).map(escapeRegex);
      if (!names.length) continue;
      // Only match the direct object. “带着地图去寻找钥匙” says nothing about possessing the key.
      const use = new RegExp(`(?:使用|携带|出示|拿着|带着|手持|持有|拿出|取出|掏出|(?<![备常专租借])用)\\s*了?(?:这|那|一)?(?:把|枚|件|张|个)?\\s*(?:${names.join('|')})(?!的|不在|下落|线索|所在)`, 'gu');
      for (const clause of clauses) for (const match of clause.matchAll(use)) {
        const prefix = clause.slice(0, match.index).trim();
        if (/[?？]|吗$/.test(clause) || /没|未|不|无|失去|丢失|寻找|搜寻|打听|是否|假如|如果|想要|试图|要求|让|请|看见|发现|听说|询问/.test(prefix)) continue;
        if (characters.some(n => n.id !== agenda.entityId && prefix.includes(n.name))) continue;
        return false;
      }
    }
    return true;
  }
  return { validState, feasible, isDead };
}

/** Memory facts always win, including over manual locks and edits. */
export function reconcileSimulationItem<T extends SimulationItem>(item: T, graph: ProjectedGraph, floorId = Infinity,
  rules?: ReturnType<typeof createObjectiveSimulationRules>): T {
  if (item.status === 'vetoed') return item;
  if (item.sourceEventIds?.some(id => {
    const event = graph.events.get(id);
    return !event || event.floorId > floorId || graph.world?.retractions.has(id);
  })) return { ...item, status: 'diverged' };
  const loopEvent = item.linkedOpenLoopId ? [...graph.events.values()].find(event => event.openLoop?.id === item.linkedOpenLoopId || event.id === item.linkedOpenLoopId) : undefined;
  if (loopEvent?.openLoop?.status === 'resolved') return { ...item, status: 'resolved' };
  const related = new Set([item.id, ...(item.sourceEventIds ?? []), ...('causeEventIds' in item ? (item.causeEventIds as string[] | undefined) ?? [] : [])]);
  const contradictory = [...graph.edges.values()].some(edge => {
    if (edge.kind !== 'CONTRADICTS' || edge.invalidAtFloor !== undefined) return false;
    return [edge.fromId, edge.toId].some(refId => {
      const otherId = refId === edge.fromId ? edge.toId : edge.fromId;
      if (!related.has(refId) || otherId === refId || related.has(otherId)) return false;
      const ref = graph.events.get(refId), other = graph.events.get(otherId);
      if (other?.modality !== 'FACT') return false;
      return ref?.modality !== 'FACT' || (ref.floorId <= other.floorId
        && ((edge.fromId === otherId && edge.toId === refId) || other.floorId > ref.floorId));
    });
  });
  const objective = rules ?? createObjectiveSimulationRules(graph, floorId);
  const invalidState = item.requiredStateEdgeIds?.some(id => !objective.validState(id));
  const infeasible = item.status === 'active' && !objective.feasible(item);
  return contradictory || invalidState || infeasible || loopEvent?.openLoop?.status === 'broken' ? { ...item, status: 'diverged' } : item;
}
function normalizePropagation(item: SimulationItem, active: ReadonlyMap<number, number>, original?: string, published = false, invalidated = false) {
  const summary = item.observableSummary?.trim();
  // A pre-existing committed tick isn't a publication. Only an edit can release it.
  const visible = item.visibility !== 'latent' && !!summary && (item.propagationStage !== 'committed' || published);
  const pending = item.propagationStage === 'proposed' || item.propagationStage === 'validated';
  const recipients = visible && !pending && !invalidated && original?.trim() === summary
    ? item.recipientStates?.filter(r => matchesPath(r.sourcePath, active) && active.has(r.floorId)
      && r.swipeId === active.get(r.floorId)) : undefined;
  if (recipients?.length) item.recipientStates = recipients;
  else delete item.recipientStates;
  if (!pending) item.propagationStage = recipients?.at(-1)?.stage ?? (visible ? 'observable' : 'committed');
}

function advanceClock(clock: FloorClockInfo, advance: FloorTimeMark, floorId: number): FloorClockInfo {
  const phase = clock.phase + (advance.jump ? 1 : 0), day = advance.jump ? 1 : clock.day + (advance.days ?? 0);
  const slot = advance.slot ?? (advance.days || advance.jump ? undefined : clock.slot);
  return { floorId, phase, day, ...(slot ? { slot } : {}), label: formatClock(phase, day, slot), ...(advance.anchor ? { anchor: advance.anchor } : {}), mark: advance, overridden: true };
}
export function projectSimulation(chatId: string, activeFloorSwipes: SimulationSource[], simDeltas: SimulationDelta[], overrides: ManualSimulationOverrides, graph: ProjectedGraph, settings: SimulationSettings): ProjectedSimulation {
  const paths = [...activeFloorSwipes].sort((a, b) => a.floorId - b.floorId);
  const active = new Map(paths.map(source => [source.floorId, source.swipeId]));
  const result: ProjectedSimulation = { chatId, activeFloorSwipes: paths, npcAgendas: new Map(), factionStates: new Map(), eventClocks: new Map(), causalBeats: new Map(), directorSeeds: [], tension: { value: 0, reasons: [] }, ticks: [], manualOverrides: structuredClone(overrides) };
  const deltas = new Map(simDeltas.filter(delta => delta.chatId === chatId && delta.key === `${chatId}::${delta.floorId}::${delta.swipeId}`).map(delta => [delta.key, delta]));
  const offsets: SimulationTimeOffset[] = [];
  const deletedAtByKey = new Map<string, number>();
  for (const op of overrides.deletions ?? []) {
    if (!matchesPath(op.sourcePath, active)) continue;
    const key = `${op.group}:${op.id}`;
    deletedAtByKey.set(key, Math.max(deletedAtByKey.get(key) ?? -1, op.createdAt));
  }
  for (const source of paths) {
    const delta = deltas.get(`${chatId}::${source.floorId}::${source.swipeId}`);
    if (!delta) continue;
    for (const tick of [...delta.ticks].sort((a, b) => a.createdAt - b.createdAt)) {
      if (tick.status !== 'ok' || !matchesPath(tick.sourcePath ?? delta.sourcePath, active)) continue;
      const projectedTick = structuredClone(tick);
      for (const group of SIMULATION_GROUPS) {
        projectedTick[group] = (projectedTick[group] as SimulationItem[]).filter(item => {
          normalizePropagation(item, active, item.observableSummary);
          const deletedAt = deletedAtByKey.get(`${group}:${item.id}`) ?? -1;
          return !(deletedAt >= 0 && tick.createdAt <= deletedAt);
        }) as never;
      }
      result.ticks.push(projectedTick);
      result.tension = structuredClone(tick.tension);
      for (const group of SIMULATION_GROUPS) {
        if (!settings.modules[moduleForGroup[group]]) continue;
        const target = result[group] as Map<string, SimulationItem>;
        for (const item of tick[group]) {
          if (!matchesPath(item.sourcePath, active) || (item.source && active.get(item.source.floorId) !== item.source.swipeId)) continue;
          const deletedAt = deletedAtByKey.get(`${group}:${item.id}`) ?? -1;
          if (deletedAt >= 0 && tick.createdAt <= deletedAt) continue;
          const previous = target.get(item.id) as (SimulationItem & { causeEventIds?: string[] }) | undefined;
          const merged: SimulationItem & { causeEventIds?: string[] } = { ...item, source: item.source ?? source, sourcePath: item.sourcePath ?? tick.sourcePath ?? delta.sourcePath ?? [source] };
          for (const field of ['requiredStateEdgeIds', 'preconditions', 'sourceEventIds', 'linkedOpenLoopId', 'causeEventIds'] as const) {
            if (merged[field] === undefined) {
              if (previous?.[field] !== undefined) Object.assign(merged, { [field]: previous[field] });
              else delete merged[field];
            }
          }
          target.set(item.id, structuredClone(merged));
        }
      }
      if (tick.timeAdvance && settings.modules.timeProgression) offsets.push({ ...tick.timeAdvance, source, sourcePath: tick.sourcePath ?? delta.sourcePath ?? [source], createdAt: tick.createdAt });
    }
  }
  const objectiveRules = createObjectiveSimulationRules(graph, paths.at(-1)?.floorId);
  const invalidatedReceptionAt = new Map<string, number>();
  for (const group of SIMULATION_GROUPS) {
    const target = result[group] as Map<string, SimulationItem>;
    for (const [id, item] of target) {
      const key = `${group}:${id}`;
      const deletedAt = deletedAtByKey.get(key) ?? -1;
      const operations = [...overrides.patches, ...overrides.lockedSnapshots, ...overrides.vetoes, ...overrides.visibilityOverrides]
        .filter(op => op.id === id && op.group === group && matchesPath(op.sourcePath, active) && (deletedAt < 0 || op.createdAt > deletedAt)).sort((a, b) => a.createdAt - b.createdAt);
      let snapshot: SimulationItem | undefined, patch: Record<string, unknown> = {}, vetoed: boolean | undefined, visibility: SimulationItem['visibility'] | undefined;
      let curVis = item.visibility, curSummary = item.observableSummary?.trim() ?? '', invalidatedAt = -1;
      for (const op of operations) {
        if ('patch' in op) {
          patch = { ...patch, ...op.patch };
          const nextVis = op.patch.visibility ?? curVis;
          const nextSummary = op.patch.observableSummary !== undefined ? op.patch.observableSummary.trim() : curSummary;
          if (nextVis === 'latent' || (op.patch.observableSummary !== undefined && nextSummary !== curSummary)) {
            invalidatedAt = Math.max(invalidatedAt, op.createdAt);
          }
          curVis = nextVis;
          curSummary = nextSummary;
        } else if ('locked' in op) {
          if (op.locked && op.item) {
            const { recipientStates: _stale, ...cleanSnapshot } = op.item;
            snapshot = cleanSnapshot;
            if (snapshot.propagationStage && !['proposed', 'validated', 'committed', 'observable'].includes(snapshot.propagationStage)) {
              snapshot = { ...snapshot, propagationStage: snapshot.visibility !== 'latent' && snapshot.observableSummary?.trim() ? 'observable' : 'committed' };
            }
          } else {
            snapshot = undefined;
          }
        } else if ('vetoed' in op) {
          vetoed = op.vetoed;
        } else {
          visibility = op.visibility;
          if (op.visibility === 'latent') invalidatedAt = Math.max(invalidatedAt, op.createdAt);
          curVis = op.visibility;
        }
      }
      if (invalidatedAt >= 0) invalidatedReceptionAt.set(key, invalidatedAt);
      const base = snapshot ?? item;
      const status = vetoed === true
        ? 'vetoed' as const
        : vetoed === false && base.status === 'vetoed'
          ? (item.status === 'vetoed' ? 'active' as const : item.status)
          : base.status;
      const patched = { ...base, ...patch, status, locked: !!snapshot, ...(visibility ? { visibility } : {}) };
      normalizePropagation(patched, active, base.observableSummary, !!visibility || 'visibility' in patch || 'observableSummary' in patch, invalidatedAt >= 0);
      target.set(id, reconcileSimulationItem(patched, graph, paths.at(-1)?.floorId, objectiveRules));
    }
  }
  // Only replay receipts whose corresponding branch-local cognitive revision survived and post-dates any hide/summary reset.
  for (const { group, id, state, claimId, summaryHash, createdAt } of overrides.receptions ?? []) {
    if (!matchesPath(state.sourcePath, active) || !active.has(state.floorId) || active.get(state.floorId) !== state.swipeId) continue;
    const invalidatedAt = invalidatedReceptionAt.get(`${group}:${id}`) ?? -1;
    if (invalidatedAt >= 0 && (createdAt === undefined || createdAt <= invalidatedAt)) continue;
    const ids = receptionIds(claimId);
    const observation = graph.world?.observations.get(ids.observation);
    if (!observation || observation.claim !== claimId || observation.observer !== state.entityId) continue;
    if (state.stage !== 'received') {
      const belief = graph.world?.assertions.get(ids.assertion);
      if (!belief || belief.claim !== claimId || belief.scope.kind !== 'belief' || belief.scope.holder !== state.entityId
        || belief.scope.attitude !== receptionAttitudes[state.stage] || belief.acquiredAt.floorOrder !== state.floorId) continue;
    } else if (observation.at.floorOrder !== state.floorId) continue;
    const target = result[group] as Map<string, SimulationItem>;
    const item = target.get(id);
    if (!item || hashJson(observableSimulationSummary(item)) !== summaryHash) continue;
    target.set(id, recordSimulationReception(item, state));
  }
  const triggered = new Set(result.ticks.flatMap(tick => tick.triggeredSeedIds));
  result.directorSeeds = overrides.directorSeeds.filter(seed => matchesPath(seed.sourcePath, active) && (!seed.source || active.get(seed.source.floorId) === seed.source.swipeId))
    .map(seed => ({ ...structuredClone(seed), status: overrides.seedCancellations.some(op => op.id === seed.id && matchesPath(op.sourcePath, active))
      ? 'cancelled' : seed.status === 'pending' && triggered.has(seed.id) ? 'triggered' : seed.status }));
  // A later explicit prose time mark supersedes earlier offsets. Unmarked floors do not reset them.
  const bodyClocks = [...(graph.timeline?.floorClocks.values() ?? [])].filter(clock => active.has(clock.floorId)).sort((a, b) => a.floorId - b.floorId);
  const latestBody = bodyClocks.at(-1);
  const lastAdvance = bodyClocks.filter(clock => clock.mark).at(-1)?.floorId ?? -1;
  let clock = latestBody ? structuredClone(latestBody) : undefined;
  if (settings.modules.timeProgression) {
    offsets.push(...overrides.timeOffsets.filter(offset => matchesPath(offset.sourcePath, active) && active.get(offset.source.floorId) === offset.source.swipeId));
    for (const offset of offsets.sort((a, b) => a.source.floorId - b.source.floorId || a.createdAt - b.createdAt)) {
      if (offset.source.floorId < lastAdvance) continue;
      clock = advanceClock(clock ?? { floorId: offset.source.floorId, phase: 1, day: 1, label: 'D1' }, offset, offset.source.floorId);
    }
  }
  if (clock) result.effectiveClock = clock;
  return result;
}
export interface LocalPulseInput { delta: FloorDelta; graph: ProjectedGraph; simulation: ProjectedSimulation; settings: SimulationSettings; now?: number; retryTickId?: string }
export function buildLocalPulseTick(input: LocalPulseInput): SimulationTickRecord {
  const { delta, graph, simulation, settings } = input;
  const tension = evaluateWorldTension(input);
  const createdAt = nextSimulationCreatedAt(simulation, input.now);
  const tick: SimulationTickRecord = { id: input.retryTickId ?? `pulse_${delta.floorId}_${delta.swipeId}_${createdAt}`, mode: 'pulse', status: 'ok', createdAt, tension: tension.nextTension,
    sourcePath: simulation.activeFloorSwipes.filter(path => path.floorId <= delta.floorId).map(path => ({ ...path })),
    npcAgendas: [], factionStates: [], eventClocks: [], causalBeats: [], triggeredSeedIds: [] };
  if (!tick.sourcePath!.some(path => path.floorId === delta.floorId)) tick.sourcePath!.push({ floorId: delta.floorId, swipeId: delta.swipeId });
  const pulseRules = createObjectiveSimulationRules(graph, delta.floorId);
  for (const group of SIMULATION_GROUPS) {
    if (!settings.modules[moduleForGroup[group]]) continue;
    const changes = [...simulation[group].values()].flatMap(item => {
      const checked = reconcileSimulationItem(item, graph, delta.floorId, pulseRules);
      return checked.status !== item.status ? [checked] : [];
    });
    (tick[group] as SimulationItem[]).push(...changes);
  }
  return tick;
}
export function applySimulationOverrideAction(overrides: ManualSimulationOverrides, action: SimulationOverrideAction, projectedSim: ProjectedSimulation): ManualSimulationOverrides {
  const next = structuredClone(overrides);
  const path = projectedSim.activeFloorSwipes.map(source => ({ ...source }));
  const source = path.at(-1);
  const operation = { sourcePath: path, createdAt: nextSimulationCreatedAt(projectedSim, undefined, next) };
  if (action.type === 'addSeed') {
    if (next.directorSeeds.some(seed => seed.id === action.seed.id)) throw new Error('天命种子 ID 重复');
    const { source: _source, sourcePath: _path, createdAt: _createdAt, ...seedFields } = action.seed;
    const seed = Object.fromEntries(Object.entries(structuredClone(seedFields)).filter(([, value]) => value !== undefined)) as typeof seedFields;
    next.directorSeeds.push({ ...seed, ...(source ? { source } : {}), ...operation });
  } else if (action.type === 'cancelSeed') {
    next.seedCancellations.push({ id: action.id, ...operation });
  } else if (action.type === 'timeAdvance') {
    if (!source) throw new Error('没有可绑定的剧情楼层');
    const advance = parseFloorTimeMark(action.advance);
    if (!advance || !(advance.jump || advance.days || advance.slot)) throw new Error('时光跃迁缺少有效时间');
    next.timeOffsets.push({ ...advance, source, ...operation });
  } else {
    const item = projectedSim[action.group].get(action.id);
    if (!item) throw new Error('推演条目不存在');
    const target = { id: action.id, group: action.group, ...operation };
    if (action.type === 'edit') {
      // An editor patch cannot substitute for a delivery or change provenance.
      const { id: _id, source: _source, sourcePath: _path, locked: _locked,
        propagationStage: _stage, recipientStates: _recipients, ...patch } = action.patch;
      next.patches.push({ ...target, patch: Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) });
    } else if (action.type === 'lock') {
      const { recipientStates: _derived, ...cleanItem } = structuredClone(item);
      if (cleanItem.propagationStage && !['proposed', 'validated', 'committed', 'observable'].includes(cleanItem.propagationStage)) {
        cleanItem.propagationStage = cleanItem.visibility !== 'latent' && cleanItem.observableSummary?.trim() ? 'observable' : 'committed';
      }
      const snapshot = Object.fromEntries(Object.entries(cleanItem).filter(([, value]) => value !== undefined)) as unknown as SimulationItem;
      next.lockedSnapshots.push({ ...target, locked: action.locked, ...(action.locked ? { item: { ...snapshot, locked: true } } : {}) });
    } else if (action.type === 'delete') (next.deletions ??= []).push({ ...target });
    else if (action.type === 'veto') next.vetoes.push({ ...target, vetoed: action.vetoed });
    else next.visibilityOverrides.push({ ...target, visibility: action.visibility });
  }
  return next;
}

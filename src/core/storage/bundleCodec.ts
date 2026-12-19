import { chapterSummaryId } from '../chapterCompactor';
import { simulationPredicates, type SimulationDelta, type SimulationExportSlice } from '../../types/simulation';
import { createEmptyManualCovenantOverrides, isValidAlertRecommendation, type ManualCovenantOverrides } from '../../types/covenant';
import type { ChapterSummaryNode, FloorDelta, GraphExportBundle, ManualGraphOverrides } from '../../types/graph';
import type { Revision, RevisionOp } from '../../types/cognitive';
import { hasValidAlertGuessId, hasValidAlertKnowledgeId } from '../ledger';
import { redactText } from '../devLogger';
import { canonicalJson } from '../hash';

export function parseDeltaKey(key: string): { chatId: string; floorId: number; swipeId: number } | null {
  const match = /^([\s\S]*)::(\d+)::(\d+)$/.exec(key);
  if (!match) return null;
  const chatId = match[1];
  const floorId = Number(match[2]);
  const swipeId = Number(match[3]);
  if (!chatId || !Number.isSafeInteger(floorId) || !Number.isSafeInteger(swipeId)) return null;
  return { chatId, floorId, swipeId };
}

type Validator = (value: unknown) => boolean;
export const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text: Validator = value => typeof value === 'string';
const id: Validator = value => typeof value === 'string' && !!value.trim() && !['__proto__', 'constructor', 'prototype'].includes(value);
const finite: Validator = value => typeof value === 'number' && Number.isFinite(value);
const floor: Validator = value => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const bool: Validator = value => typeof value === 'boolean';
const strings: Validator = value => Array.isArray(value) && value.every(text);
const vector: Validator = value => Array.isArray(value) && value.every(finite);
const oneOf = (...values: string[]): Validator => value => typeof value === 'string' && values.includes(value);
function fields(value: unknown, schema: Record<string, Validator>, required: string[], label: string): void {
  if (!object(value)) throw new Error(`备份 ${label} 必须是对象`);
  for (const key of required) if (!Object.hasOwn(value, key)) throw new Error(`备份 ${label} 缺少 ${key}`);
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(schema, key) || !schema[key](entry)) throw new Error(`备份 ${label}.${key} 格式无效`);
  }
}
const loopResolution = oneOf('resolved', 'broken', 'cancelled', 'superseded', 'expired');
const loopSchema = { id: text, description: text, triggerCondition: text, status: oneOf('open', 'resolved', 'broken'), resolvedAtFloor: floor,
  commitmentStatus: oneOf('pending', 'fulfilled', 'cancelled', 'superseded', 'expired'), supersededByClaimId: id };
const openLoop: Validator = value => { fields(value, loopSchema, ['id', 'description', 'triggerCondition', 'status'], 'openLoop'); return true; };
const retrievalCuesSchema = {
  version: (value: unknown) => value === 1,
  concepts: strings,
  searchAliases: strings,
  implicitCues: strings,
  contextHint: text,
};
const retrievalCues: Validator = value => { fields(value, retrievalCuesSchema, ['version'], 'retrievalCues'); return true; };
const timeMark: Validator = value => {
  fields(value, { days: value => typeof value === 'number' && Number.isInteger(value) && value >= 1, slot: oneOf('晨', '午', '暮', '夜'), jump: text, anchor: text }, [], 'timeMark');
  return true;
};
const vectorMetadata = checkedObject('VectorMetadata', {}, {
  disclosureScope: oneOf('world', 'public', 'span', 'claim'),
  modelFingerprint: text,
  representationVersion: value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1,
});
const common = { id: text, locked: bool };
const entitySchema = { ...common, name: text, kind: oneOf('character', 'item', 'location', 'faction', 'concept'), aliases: strings, summary: text, firstFloor: floor, lastFloor: floor, embedding: vector, embeddingMetadata: vectorMetadata };
const eventSchema = { sequence: floor, ...common, floorId: floor, swipeId: floor, modality: oneOf('FACT', 'CLAIM', 'BELIEF', 'PLAN'), actorIds: strings, targetIds: strings, atom: text, causalNotes: text, sceneTag: text, verbatimQuotes: strings, openLoop, mvuDiffNotes: strings, mvuDiscrepancy: text, retrievalCues, salience: finite, embedding: vector, embeddingMetadata: vectorMetadata };
const edgeSchema = { sequence: floor, scope: text, ...common, kind: oneOf('STATE', 'CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS', 'KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS', 'SYNONYM'), fromId: text, toId: text, label: text, detail: text, validFromFloor: floor, invalidAtFloor: floor, sourceFloor: floor, sourceSwipeId: floor, weight: finite };
const spanSchema = { sequence: floor, id: text, floorId: floor, swipeId: floor, role: oneOf('user', 'assistant'), speaker: text, text, entityIds: strings, eventIds: strings, embedding: vector, embeddingMetadata: vectorMetadata };
const requiredEdgeFields = ['id', 'kind', 'fromId', 'toId', 'label', 'validFromFloor', 'sourceFloor', 'sourceSwipeId', 'weight'];
export function parseExportBundle(json: string): GraphExportBundle {
  let bundle: unknown;
  try { bundle = JSON.parse(json); }
  catch { throw new Error('备份 JSON 格式无效'); }
  if (!object(bundle) || bundle.version !== 2) throw new Error('仅支持 ChronoWeave Next v2 备份格式，旧版存档已不再兼容');
  if (!text(bundle.chatId) || !finite(bundle.exportedAt) || !Array.isArray(bundle.deltas)) throw new Error('无效的 ChronoWeave v2 备份');
  const array: Validator = Array.isArray;
  const nextTurnHooks: Validator = value => { fields(value, { activeEntityIds: strings, cues: strings }, ['activeEntityIds', 'cues'], 'nextTurnHooks'); return true; };
  const deltaSchema = { revision: object, timeMark, nextTurnHooks, pairedUserProseHash: text, key: text, chatId: text, floorId: floor, swipeId: floor, inputHash: text, proseHash: text, mvuHash: text, extractedAt: finite, status: oneOf('ok', 'pending', 'error', 'stale_mvu', 'stale_edit'), errorMessage: text, upsertEntities: array, upsertEvents: array, upsertEdges: array, evidenceSpans: array, invalidateEdgeIds: array, resolveLoopIds: array,
    upsertCovenants: rows(covenantDraft), covenantUpdates: rows(covenantUpdate), continuityAlerts: rows(continuityAlert) };
  const requiredDeltaFields = Object.keys(deltaSchema).filter(key => !['revision', 'errorMessage', 'nextTurnHooks', 'pairedUserProseHash', 'timeMark',
    'upsertCovenants', 'covenantUpdates', 'continuityAlerts'].includes(key));
  const seenKeys = new Set<string>();
  for (const value of bundle.deltas) {
    fields(value, deltaSchema, requiredDeltaFields, 'Delta');
    const delta = value as FloorDelta;
    if (delta.chatId !== bundle.chatId || delta.key !== `${bundle.chatId}::${delta.floorId}::${delta.swipeId}`) throw new Error('备份含无效楼层 Delta 标识');
    if (seenKeys.has(delta.key)) throw new Error(`备份含重复楼层 Delta: ${delta.floorId}/${delta.swipeId}`);
    seenKeys.add(delta.key);
    validateDeltaRevision(delta);
    for (const entity of delta.upsertEntities) fields(entity, entitySchema, ['id', 'name', 'kind', 'aliases', 'summary', 'firstFloor', 'lastFloor'], 'EntityNode');
    for (const event of delta.upsertEvents) {
      fields(event, eventSchema, ['id', 'floorId', 'swipeId', 'modality', 'actorIds', 'targetIds', 'atom', 'verbatimQuotes', 'salience'], 'EventNode');
      if (event.floorId !== delta.floorId || event.swipeId !== delta.swipeId) throw new Error('备份 EventNode 楼层不匹配');
    }
    for (const edge of delta.upsertEdges) {
      fields(edge, edgeSchema, requiredEdgeFields, 'GraphEdge');
      if (edge.sourceFloor !== delta.floorId || edge.sourceSwipeId !== delta.swipeId) throw new Error('备份 GraphEdge 楼层不匹配');
    }
    for (const span of delta.evidenceSpans) {
      fields(span, spanSchema, Object.keys(spanSchema).filter(key => !['embedding', 'embeddingMetadata', 'sequence'].includes(key)), 'EvidenceSpan');
      // 配对证据引用用户楼自己的 Swipe，旧版 span_u 则沿用助手楼坐标。
      const paired = span.role === 'user' && span.floorId === delta.floorId - 1
        && (delta.revision?.operations.some(op => op.kind === 'upsert_span' && op.span.id === span.id
          && op.span.role === 'user' && op.span.floorId === span.floorId && op.span.swipeId === span.swipeId)
          || span.swipeId === delta.swipeId && span.id.startsWith(['span_u',delta.floorId,delta.swipeId,''].join('_'))
            && /^span_u_\d+_\d+_\d+$/.test(span.id));
      if (!paired && (span.floorId !== delta.floorId || span.swipeId !== delta.swipeId)) throw new Error('备份 EvidenceSpan 楼层不匹配');
    }
    for (const alert of delta.continuityAlerts ?? []) {
      const review = alert.auditReview;
      if (review && !isValidAlertRecommendation(alert.kind, review.verdict, review.recommendedAction)) {
        throw new Error('备份 ContinuityAlert 审计建议与告警类型或结论不符');
      }
      if (alert.floorId !== delta.floorId || alert.swipeId !== delta.swipeId) throw new Error('备份 ContinuityAlert 楼层不匹配');
    }
    for (const patch of delta.invalidateEdgeIds) fields(patch, { edgeId: text, invalidAtFloor: floor }, ['edgeId', 'invalidAtFloor'], '状态失效记录');
    for (const patch of delta.resolveLoopIds) fields(patch, { eventId: text, status: loopResolution, resolvedAtFloor: floor,
      supersededByClaimId: id }, ['eventId', 'status', 'resolvedAtFloor'], '伏笔记录');
  }
  if (bundle.chapters !== undefined) {
    if (!Array.isArray(bundle.chapters)) throw new Error('备份 chapters 必须是数组');
    const schema = { id: text, chatId: text, floorStart: floor, floorEnd: floor, swipeSignature: text, sourceDeltaHash: text, title: text, storyTimeSpan: text, summary: text, keyEntityIds: strings, milestoneEventIds: strings, netStateChanges: strings, status: oneOf('ok', 'stale'), createdAt: finite, embedding: vector, embeddingMetadata: vectorMetadata };
    const uniqueIds: Validator = v => Array.isArray(v) && v.every(id) && new Set(v).size === v.length;
    const optional = {
      perspectiveScope: oneOf('omniscient', 'actor', 'shared'), audienceEntityIds: uniqueIds,
      sourceAssertionIds: (v: unknown) => uniqueIds(v) && (v as string[]).every((id, i, ids) => !i || ids[i - 1] < id),
      sourceAssertionDigest: (v: unknown) => typeof v === 'string' && /^[a-f0-9]{16}$/.test(v),
      sourceFloorSwipes: (v: unknown) => rows(checkedObject('ChapterFloorSwipe', { floorId: floor, swipeId: floor }))(v)
        && (v as Array<{ floorId: number }>).every((p, i, list) => !i || list[i - 1].floorId < p.floorId),
      boundaryReason: oneOf('scene_change', 'time_jump', 'commitment_resolved', 'narrative_turn', 'floor_cap', 'manual'),
    };
    const ids = new Set<string>();
    for (const raw of bundle.chapters) {
      fields(raw, { ...schema, ...optional }, Object.keys(schema).filter(key => !['embedding', 'embeddingMetadata', 'storyTimeSpan'].includes(key)), 'ChapterSummaryNode');
      const chapter = raw as ChapterSummaryNode;
      if (chapter.chatId !== bundle.chatId || chapter.floorStart > chapter.floorEnd || chapter.sourceAssertionDigest && !chapter.sourceAssertionIds
        || chapter.id !== chapterSummaryId(chapter.floorStart, chapter.floorEnd, chapter.perspectiveScope, chapter.audienceEntityIds) || ids.has(chapter.id)) throw new Error('备份章节标识或楼层范围无效');
      ids.add(chapter.id);
    }
  }
  validateManualOverrides(bundle.manualOverrides, bundle.chatId as string);
  if (bundle.revisions !== undefined) validateRevisionRows(bundle.revisions, bundle.chatId as string);
  const separate = (bundle.revisions ?? []) as Revision[];
  const embedded = (bundle.deltas as FloorDelta[]).flatMap(d => d.revision ?? []);
  const copies = new Map(separate.map(row => [row.id, row]));
  for (const row of embedded) {
    const prior = copies.get(row.id);
    if (prior && canonicalJson(prior) !== canonicalJson(row)) throw new Error('Delta 与 Revision 副本不一致');
  }
  validateRevisionDag([...separate, ...embedded.filter(row => !copies.has(row.id))]);
  if (bundle.simulation !== undefined) validateSimulationSlice(bundle.simulation, bundle.chatId as string);
  if (bundle.covenants !== undefined) {
    fields(bundle.covenants, { overrides: object }, ['overrides'], 'covenants');
    bundle.covenants = { overrides: validateCovenantOverrides((bundle.covenants as Record<string, unknown>).overrides) };
  }
  return bundle as unknown as GraphExportBundle;
}

const simPath: Validator = value => {
  fields(value, { floorId: floor, swipeId: floor, proseHash: v => v === undefined || text(v) }, ['floorId', 'swipeId'], 'simulation.source'); return true;
};
const simPaths: Validator = value => Array.isArray(value) && value.every(simPath) && new Set(value.map(path => path.floorId)).size === value.length;
const simVisibility = oneOf('latent', 'rumor', 'surfaced');
const simId = id;
const recipientStages = ['received', 'accepted', 'doubted', 'rejected'];
const simRecipient = checkedObject('simulation.recipient', {
  entityId: id, stage: oneOf(...recipientStages), floorId: floor,
}, { swipeId: floor, sourcePath: simPaths, evidenceEventId: id, note: text });
const simPrecondition = checkedObject('simulation.precondition', {
  subject: id, predicate: oneOf(...simulationPredicates), expectedValue: id,
});
const simItemSchema = {
  id: simId, summary: text, visibility: simVisibility, status: oneOf('active', 'resolved', 'diverged', 'vetoed'),
  involvedEntityIds: strings, sourceEventIds: strings, linkedOpenLoopId: text, requiredStateEdgeIds: strings,
  source: simPath, sourcePath: simPaths, locked: bool, observableSummary: text,
  propagationStage: oneOf('proposed', 'validated', 'committed', 'observable', ...recipientStages),
  preconditions: (value: unknown) => Array.isArray(value) && value.every(simPrecondition),
  recipientStates: (value: unknown) => Array.isArray(value) && value.every(simRecipient),
};
export const simGroups = {
  npcAgendas: { ...simItemSchema, entityId: text, goal: text, offstage: bool },
  factionStates: { ...simItemSchema, entityId: text, stance: text },
  eventClocks: { ...simItemSchema, title: text, progress: (value: unknown) => finite(value) && (value as number) >= 0 && (value as number) <= 100, triggerCondition: text },
  causalBeats: { ...simItemSchema, causeEventIds: strings },
};
const simItemRequired = ['id', 'summary', 'visibility', 'status', 'involvedEntityIds'];
const simGroupRequired = { npcAgendas: ['entityId', 'goal', 'offstage'], factionStates: ['entityId', 'stance'], eventClocks: ['title', 'progress'], causalBeats: [] };
const simReason: Validator = value => {
  fields(value, { kind: oneOf('causal', 'time', 'resonance', 'seed', 'cooldown', 'routine'), delta: finite, description: text, entityIds: strings }, ['kind', 'delta', 'description'], 'simulation.reason'); return true;
};
const simTension: Validator = value => {
  fields(value, { value: v => finite(v) && (v as number) >= 0 && (v as number) <= 100, lastLlmFloorId: floor, reasons: v => Array.isArray(v) && v.every(simReason) }, ['value', 'reasons'], 'simulation.tension'); return true;
};
const simSeed: Validator = value => {
  fields(value, { id: simId, instruction: text, status: oneOf('pending', 'triggered', 'cancelled'), involvedEntityIds: strings, visibility: simVisibility, source: simPath, sourcePath: simPaths, createdAt: finite }, ['id', 'instruction', 'status', 'involvedEntityIds', 'visibility'], 'simulation.directorSeed'); return true;
};
const simTimeOffset: Validator = value => {
  fields(value, { days: v => floor(v) && (v as number) > 0, slot: oneOf('晨', '午', '暮', '夜'), jump: text, anchor: text, source: simPath, sourcePath: simPaths, createdAt: finite }, ['source', 'sourcePath', 'createdAt'], 'simulation.timeOffset'); return true;
};
export function validateSimDelta(value: unknown, chatId: string): asserts value is SimulationDelta {
  fields(value, { key: text, chatId: text, floorId: floor, swipeId: floor, sourcePath: simPaths, ticks: Array.isArray }, ['key', 'chatId', 'floorId', 'swipeId', 'ticks'], 'simulation.delta');
  const delta = value as SimulationDelta;
  if (!chatId || delta.chatId !== chatId || delta.key !== `${chatId}::${delta.floorId}::${delta.swipeId}` || !parseDeltaKey(delta.key)) throw new Error('推演 Delta 归属无效');
  const validPath = (path: SimulationDelta['sourcePath']) => !path || path.every(source => source.floorId <= delta.floorId && (source.floorId !== delta.floorId || source.swipeId === delta.swipeId));
  if (!validPath(delta.sourcePath)) throw new Error('推演 Delta 来源路径无效');
  const groupValidators = Object.fromEntries(Object.entries(simGroups).map(([group, schema]) => [group, (rows: unknown) => {
    if (!Array.isArray(rows)) return false;
    for (const row of rows) fields(row, schema, [...simItemRequired, ...simGroupRequired[group as keyof typeof simGroups]], `simulation.${group}`);
    return true;
  }]));
  const ids = new Set<string>();
  for (const tick of delta.ticks) {
    fields(tick, { id: text, mode: oneOf('pulse', 'ripple', 'epoch'), createdAt: finite, status: oneOf('ok', 'error', 'skipped'), errorMessage: text, sourcePath: simPaths, tension: simTension,
      ...groupValidators, triggeredSeedIds: strings, timeAdvance: timeMark, chronicle: text },
    ['id', 'mode', 'createdAt', 'status', 'tension', ...Object.keys(simGroups), 'triggeredSeedIds'], 'simulation.tick');
    if (!validPath(tick.sourcePath)) throw new Error('推演 tick 来源路径无效');
    if (ids.has(tick.id)) throw new Error('推演 tick ID 重复');
    ids.add(tick.id);
  }
}
export function validateSimulationSlice(value: unknown, chatId: string): asserts value is SimulationExportSlice {
  fields(value, { deltas: Array.isArray, overrides: object, injectionSnapshot: v => v === null || object(v) }, ['deltas', 'overrides', 'injectionSnapshot'], 'simulation');
  const slice = value as SimulationExportSlice;
  const seen = new Set<string>();
  for (const delta of slice.deltas) {
    validateSimDelta(delta, chatId);
    if (seen.has(delta.key)) throw new Error('推演 Delta 重复');
    seen.add(delta.key);
  }
  const patchSchema = Object.assign({}, ...Object.values(simGroups));
  const scope = { sourcePath: simPaths, createdAt: finite };
  const target = { ...scope, id: simId, group: oneOf(...Object.keys(simGroups)) };
  const operations = (schema: Record<string, Validator>, required = Object.keys(schema)): Validator => value => {
    if (!Array.isArray(value)) return false;
    for (const op of value) fields(op, schema, required, 'simulation.operation');
    return true;
  };
  const snapshot: Validator = value => {
    fields(value, { ...target, locked: bool, item: object }, [...Object.keys(target), 'locked'], 'simulation.lockedSnapshot');
    const snap = value as { id: string; group: keyof typeof simGroups; locked: boolean; item?: { id: string } };
    if (snap.locked || snap.item !== undefined) {
      fields(snap.item, simGroups[snap.group], [...simItemRequired, ...simGroupRequired[snap.group]], 'simulation.lockedItem');
      if (snap.item?.id !== snap.id) throw new Error('推演锁定快照归属无效');
    }
    return true;
  };
  fields(slice.overrides, {
    receptions: rows(checkedObject('simulation.reception', { id: simId, group: target.group, state: simRecipient, claimId: id, summaryHash: id }, { createdAt: finite })),
    deletions: operations(target),
    patches: operations({ ...target, patch: v => { fields(v, patchSchema, [], 'simulation.patch'); return true; } }),
    lockedSnapshots: v => Array.isArray(v) && v.every(snapshot), vetoes: operations({ ...target, vetoed: bool }),
    visibilityOverrides: operations({ ...target, visibility: simVisibility }), seedCancellations: operations({ ...scope, id: simId }),
    directorSeeds: v => Array.isArray(v) && v.every(simSeed), timeOffsets: v => Array.isArray(v) && v.every(simTimeOffset),
  }, ['patches', 'lockedSnapshots', 'vetoes', 'visibilityOverrides', 'directorSeeds', 'seedCancellations', 'timeOffsets'], 'simulation.overrides');
  if (slice.injectionSnapshot !== null) {
    fields(slice.injectionSnapshot, { chatId: v => v === chatId, promptText: text, estimatedTokens: floor, injectedItemIds: strings, suppressedLatentCount: floor }, ['chatId', 'promptText', 'estimatedTokens', 'injectedItemIds', 'suppressedLatentCount'], 'simulation.injectionSnapshot');
  }
}

const rows = (validate: Validator): Validator => value => {
  if (!Array.isArray(value)) return false;
  for (const item of value) if (!validate(item)) return false;
  return true;
};
function checkedObject(label: string, required: Record<string, Validator>, optional: Record<string, Validator> = {}): Validator {
  const schema = { ...required };
  // In-memory records may carry optional properties that JSON omits.
  for (const [key, validate] of Object.entries(optional)) schema[key] = value => value === undefined || validate(value);
  const keys = Object.keys(required);
  return value => { fields(value, schema, keys, label); return true; };
}
const covenantObject = (label: string, required: Record<string, Validator>, optional?: Record<string, Validator>) =>
  checkedObject(`covenants.${label}`, required, optional);
const covenantIds = rows(simId);
const covenantOutcome = oneOf('initiated', 'answered', 'intercepted', 'missed', 'refused', 'modified', 'observed_signal', 'learned', 'revoked');
const alertResolution = oneOf('open', 'confirmed_retcon', 'marked_guess', 'dismissed', 'resolved');
const covenantBase = {
  id: simId, title: text, kind: oneOf('secret_signal', 'shared_ritual', 'private_pact', 'taboo_boundary', 'code_phrase'),
  signal: text, meaning: text, expectedResponse: text, triggerContext: text, initiatorIds: covenantIds,
};
const covenantOptions = { sceneCues: strings, cooldownFloors: floor, allowProactiveInitiation: bool };
const covenantEvidence = { requiredStateEdgeIds: covenantIds, originQuote: text };
const covenantDraft = covenantObject('draft', { ...covenantBase, participantIds: covenantIds },
  { ...covenantOptions, ...covenantEvidence, sourceEventId: simId });
const outcomeActors = { actorId: simId, responderId: simId, evidenceEventId: simId };
const covenantUpdate = covenantObject('update', { covenantId: simId, outcome: covenantOutcome }, {
  ...outcomeActors, detail: text, signalText: text, newKnowledgeStatus: oneOf('observed_signal', 'learned', 'suspected', 'misunderstood', 'revoked'),
});
const nonBlank: Validator = value => typeof value === 'string' && !!value.trim();
const auditReview = covenantObject('alert.auditReview', {
  verdict: oneOf('confirmed', 'false_positive', 'uncertain'),
  recommendedAction: oneOf('dismiss', 'reroll_or_fix', 'marked_guess', 'confirmed_retcon', 'keep_open'),
  headline: nonBlank, analysis: nonBlank, reviewedAt: finite,
}, { actionReason: nonBlank, presetName: text, model: text });
const continuityAlert = covenantObject('alert', {
  id: simId, kind: oneOf('epistemic_leak', 'canon_contradiction', 'covenant_breach', 'covenant_missed', 'timeline_paradox'),
  severity: oneOf('high', 'medium', 'low'), floorId: floor, swipeId: floor, title: text, summary: text, evidence: text,
  involvedEntityIds: covenantIds, relatedEventIds: covenantIds, resolution: alertResolution, createdAt: finite,
}, { auditReview, tier: oneOf('tier1a', 'tier1b', 'tier2'), vectorParaphraseDegraded: bool,
  detector: oneOf('fast_lex', 'sequential_audit', 'stale_state', 'identity_leak', 'covenant_breach', 'vector_paraphrase',
    'semantic_judge', 'canon_contradiction', 'covenant_missed', 'timeline_paradox'),
  epistemicMatch: oneOf('direct', 'overlap'), triggerEventIds: covenantIds, prerequisiteClaimIds: covenantIds,
  relatedEdgeIds: covenantIds, relatedCovenantId: simId, resolutionNote: text, sourcePath: simPaths, resolvedAt: finite });
const covenantParticipant = covenantObject('participant', {
  entityId: simId, status: oneOf('originator', 'observed_signal', 'learned', 'suspected', 'misunderstood', 'revoked'), acquiredAtFloor: floor,
}, { acquiredAtSwipeId: floor, sourceEventId: simId, detail: text, sourcePath: simPaths });
const covenantHistory = covenantObject('history', {
  id: simId, floorId: floor, swipeId: floor, outcome: covenantOutcome, note: text, createdAt: finite,
}, { ...outcomeActors, sourcePath: simPaths, signalBefore: text, signalText: text });
const covenantOffer = covenantObject('pendingOffer', {
  offeredAtFloor: floor, offeredAtSwipeId: floor, offeredByEntityId: simId, signalText: text, expiresAfterFloors: floor,
}, { sourcePath: simPaths });
const covenantRequired = {
  ...covenantBase, ...covenantOptions, participants: rows(covenantParticipant), history: rows(covenantHistory),
  lifecycle: oneOf('dormant', 'armed', 'awaiting_response', 'answered', 'intercepted', 'missed', 'broken', 'retired'),
  sourceEventIds: covenantIds, createdAt: finite, updatedAt: finite,
};
const covenantOptional = {
  originatorAwareness: rows(covenantObject('originatorAwareness', {
    originatorId: simId, thirdPartyId: simId, awareness: oneOf('unaware', 'suspected', 'known'), floorId: floor,
  }, { evidenceEventId: simId })),
  ...covenantEvidence, pendingOffer: covenantOffer, lastTriggeredFloor: floor, manualClosureFloor: floor,
  manualLifecycle: covenantObject('manualLifecycle', { lifecycle: covenantRequired.lifecycle, floorId: floor }),
  source: simPath, sourcePath: simPaths, locked: bool, vetoed: bool,
};
const covenantRecord = covenantObject('record', covenantRequired, covenantOptional);
const covenantPatch = covenantObject('patch', {}, { ...covenantRequired, ...covenantOptional });
export const stageDelivery = covenantObject('delivery', {
  id: simId, floorId: floor, swipeId: floor, injectedWorldItemIds: covenantIds, perspectiveMode: oneOf('omniscient', 'character'),
  perspectiveEntityIds: covenantIds, createdAt: finite,
}, { speakerEntityId: simId, injectedCovenantId: simId, sourcePath: simPaths,
  covenantMode: oneOf('initiate', 'respond', 'intercept', 'aftermath_intercepted', 'aftermath_missed') });
const covenantScope = { sourcePath: simPaths, createdAt: finite };
const covenantTarget = { ...covenantScope, id: simId };
export const covenantOverridesSchema = {
  creations: rows(covenantRecord),
  patches: rows(covenantObject('patches', { ...covenantTarget, patch: covenantPatch }, { evidenceEventId: simId, relatedOutcomeId: simId })),
  deletions: rows(covenantObject('deletions', covenantTarget)),
  locks: rows(covenantObject('locks', { ...covenantTarget, locked: bool }, { snapshot: covenantRecord })),
  vetoes: rows(covenantObject('vetoes', { ...covenantTarget, vetoed: bool })),
  participantUpdates: rows(covenantObject('participantUpdates', { ...covenantScope, covenantId: simId, participant: covenantParticipant })),
  outcomeOverrides: rows(covenantObject('outcomeOverrides', { ...covenantScope, covenantId: simId, entry: covenantHistory })),
  alertResolutions: rows(covenantObject('alertResolutions', { ...covenantScope, alertId: simId, resolution: alertResolution }, { note: text })),
  deliveries: rows(stageDelivery),
} satisfies Record<keyof ManualCovenantOverrides, Validator>;

export function validateCovenantOverrides(value: unknown): ManualCovenantOverrides {
  if (!object(value) || Object.prototype.toString.call(value) !== '[object Object]') throw new Error('默契覆盖必须是对象');
  fields(value, covenantOverridesSchema, [], 'covenants.overrides');
  const overrides = { ...createEmptyManualCovenantOverrides(), ...value };
  for (const lock of overrides.locks) {
    if (lock.snapshot && lock.snapshot.id !== lock.id) throw new Error('默契锁定快照归属无效');
  }
  return overrides;
}

export function encodeExportBundle(input: GraphExportBundle, includeEmbeddings: boolean): string {
  return JSON.stringify(input, (key, value) => {
    if (key === 'storyTime' || (key === 'embedding' && !includeEmbeddings)) return undefined;
    return key === 'errorMessage' && typeof value === 'string' ? redactText(value) : value;
  });
}

export function validateManualOverrides(value: unknown, chatId: string): asserts value is ManualGraphOverrides {
  const alertKnowledgeGrants: Validator = value => Array.isArray(value) && value.every(grant => {
    fields(grant, { id: simId, alertId: simId, active: bool, edge: object, sourcePath: simPaths, createdAt: finite },
      ['id', 'alertId', 'active', 'sourcePath', 'createdAt'], 'alertKnowledgeGrants');
    if (!hasValidAlertKnowledgeId(grant)) return false;
    if (grant.edge === undefined) return !grant.active;
    fields(grant.edge, edgeSchema, requiredEdgeFields, 'alertKnowledgeGrants.edge');
    return grant.edge.id === grant.id;
  });
  const alertGuessBeliefs: Validator = value => Array.isArray(value) && value.every(guess => {
    const schema = { id: simId, alertId: simId, actorId: simId, claimId: simId, active: bool,
      floorId: floor, swipeId: floor, sourcePath: simPaths, createdAt: finite };
    fields(guess, schema, Object.keys(schema), 'alertGuessBeliefs');
    return hasValidAlertGuessId(guess) && guess.sourcePath.some((p: { floorId: number; swipeId: number }) =>
      p.floorId === guess.floorId && p.swipeId === guess.swipeId);
  });
  fields(value, { revisions: Array.isArray, alertKnowledgeGrants, alertGuessBeliefs }, ['revisions'], 'manualOverrides');
  validateRevisions((value as ManualGraphOverrides).revisions, chatId);
}

export function validateDeltaRevision(delta: FloorDelta) {
  if (delta.revision === undefined) return;
  validateRevisionRows([delta.revision], delta.chatId);
  if (!delta.revision.operations.some(op => op.kind === 'register_source' && op.source.id === delta.revision!.sourceId
    && op.source.floorId === delta.floorId && op.source.swipeId === delta.swipeId
    && (!delta.proseHash || delta.proseHash === op.source.contentHash))) throw new Error('Delta 修订来源不匹配');
}

// Revision 的备份和落盘分片使用同一套边界校验。保留 bridge 生成的显示字段。
const ids = rows(id);
const role = oneOf('user', 'assistant', 'system');
const position = checkedObject('Position', { sourceId: id, floorOrder: floor, sequence: floor });
const perception = checkedObject('Perception', {
  channel: oneOf('sight', 'hearing', 'message', 'internal'), audience: oneOf('scene', 'explicit', 'self', 'unknown'),
}, { recipients: ids, excluded: ids });
const propValue: Validator = value => {
  if (!object(value)) return false;
  switch (value.kind) {
    case 'entity': return checkedObject('PropValue', { kind: text, id })(value);
    case 'text': return checkedObject('PropValue', { kind: text, value: text })(value);
    case 'number': return checkedObject('PropValue', { kind: text, value: finite })(value);
    case 'boolean': return checkedObject('PropValue', { kind: text, value: bool })(value);
    default: return false;
  }
};
const attitudes = ['accepts', 'suspects', 'rejects', 'suspends'];
const scope: Validator = value => {
  if (!object(value)) return false;
  switch (value.kind) {
    case 'world': return checkedObject('AssertionScope', { kind: text })(value);
    case 'belief': return checkedObject('AssertionScope', { kind: text, holder: id, attitude: oneOf(...attitudes) })(value);
    case 'meta': return checkedObject('AssertionScope', { kind: text, holder: id, subject: id, assumed: oneOf(...attitudes, 'unaware') })(value);
    default: return false;
  }
};
const signature: Validator = value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
const spanRanges = rows(checkedObject('SpanRange', { start: floor, end: floor }));
const targetKind = oneOf('assertion', 'entity', 'claim');
const revisionOp = (required: Record<string, Validator>, optional?: Record<string, Validator>) =>
  checkedObject('RevisionOp', { kind: text, ...required }, optional);
const opValidators = {
  register_source: revisionOp({ source: checkedObject('SourceRevision', {
    id, chatId: text, messageId: id, variantId: id, floorId: floor, swipeId: floor, contentHash: text, role, createdAt: finite,
  }, { privacyErased: bool, nextTurnHooks: checkedObject('nextTurnHooks', { activeEntityIds: strings, cues: strings }), pairedUserProseHash: text, mvuHash: text, rawSpeaker: text, parent: id }) }),
  upsert_entity: revisionOp({ entity: checkedObject('EntityRecord', {
    id, kind: entitySchema.kind, canonicalName: text, aliases: strings, summary: text, firstFloor: floor, lastFloor: floor,
  }, { embedding: vector, embeddingMetadata: vectorMetadata, locked: bool }) }),
  record_mention: revisionOp({ mention: checkedObject('EntityMention', {
    surface: text, entityId: id, sourceId: id, spanId: id, at: position, mentionKind: oneOf('canonical', 'alias', 'disguise', 'title'),
  }) }),
  upsert_span: revisionOp({ span: checkedObject('CognitiveSpan', {
    id, sourceId: id, floorId: floor, swipeId: floor, start: floor, end: floor, sequence: floor, role, text,
    kind: oneOf('dialogue', 'action', 'thought', 'narration', 'document'), perception,
  }, { speakerName: text, speaker: id, blockTag: text, sceneId: text, entityIds: ids, eventIds: ids, embedding: vector, embeddingMetadata: vectorMetadata }) }),
  upsert_claim: revisionOp({ claim: checkedObject('Proposition', {
    id, subject: id, predicate: id, value: propValue,
  }, {
    qualifiers: value => object(value) && Object.entries(value).every(([key, entry]) => id(key) && propValue(entry)),
    summary: text, actorIds: ids, targetIds: ids, verbatimQuotes: strings, salience: finite, modality: eventSchema.modality,
    sceneTag: text, causalNotes: text, openLoop, retrievalCues, mvuDiffNotes: strings, mvuDiscrepancy: text,
    embedding: vector, embeddingMetadata: vectorMetadata, locked: bool, sequence: floor,
  }) }, { sourcePath: simPaths }),
  record_observation: revisionOp({ observation: checkedObject('Observation', {
    id, observer: id, claim: id, at: position, via: oneOf('witness', 'heard', 'overheard', 'read', 'inferred', 'remembered'), evidence: ids,
  }, { informant: id }) }, { sourcePath: simPaths }),
  assert: revisionOp({ value: checkedObject('Assertion', {
    id, claim: id, scope, acquiredAt: position, evidence: ids, observations: ids, recordedIn: id,
  }, {
    validTime: checkedObject('StoryInterval', {}, { fromClock: text, toClock: text, approximate: bool }),
    supersedes: ids,
    edgeInfo: checkedObject('EdgeInfo', { kind: edgeSchema.kind, label: text, validFromFloor: floor, sourceFloor: floor,
      sourceSwipeId: floor, weight: finite }, { detail: text, invalidAtFloor: floor, locked: bool, sequence: floor, scope: text }),
  }) }, { sourcePath: simPaths }),
  retract: revisionOp({ id }, { sourcePath: simPaths, targetKind, reason: oneOf('correction', 'user_delete', 'stale', 'amnesia'),
    at: position, contentHash: id, claimSignature: signature, originalClaimSignature: signature,
    spanRanges, occurrenceIndex: floor, erasedRanges: spanRanges }),
  pin: revisionOp({ id }, { targetKind, sourceId: id, spanId: id, expectedContentHash: text }),
  unpin: revisionOp({ id }),
  merge_entity: revisionOp({ from: id, into: id }),
  suppress_spans: revisionOp({ spans: ids, mode: oneOf('memory_only', 'privacy_erase') }, { preserveClaims: bool }),
  set_time_mark: revisionOp({ floorId: floor, swipeId: floor, mark: value => value === null || timeMark(value) }, { clear: bool }),
  resolve_loop: revisionOp({ claimId: id, status: loopResolution, at: position }, { supersededByClaimId: id, evidence: ids }),
} satisfies Record<RevisionOp['kind'], Validator>;

const revisionRow = checkedObject('Revision', {
  id, chatId: text, createdAt: finite, operations: rows(value => object(value) && typeof value.kind === 'string'
    && Object.hasOwn(opValidators, value.kind) && opValidators[value.kind as RevisionOp['kind']](value)),
}, { parent: id, sourceId: id, effectiveFloor: floor });

export function validateRevisionRows(value: unknown, chatId: string): asserts value is Revision[] {
  if (!rows(revisionRow)(value)) throw new Error('备份 revisions 格式无效');
  for (const revision of value as Revision[]) {
    if (revision.chatId !== chatId) throw new Error('Revision 归属无效');
    for (const op of revision.operations) {
      if (op.kind === 'register_source' && op.source.chatId !== chatId) throw new Error('SourceRevision 归属无效');
      if (op.kind === 'upsert_span' && op.span.end < op.span.start) throw new Error('CognitiveSpan 范围无效');
      if (op.kind === 'retract' && (op.claimSignature || op.originalClaimSignature || op.contentHash
        || op.erasedRanges || op.spanRanges || op.occurrenceIndex !== undefined) &&
        (op.reason !== 'user_delete' || op.targetKind !== 'claim' || !op.claimSignature || !op.contentHash
          || op.spanRanges && (!op.spanRanges.length || op.occurrenceIndex !== undefined || op.spanRanges.some(r => r.end <= r.start))
          || op.erasedRanges?.some(range => range.end <= range.start))) throw new Error('删除指纹无效');
      if (op.kind === 'assert' && op.value.recordedIn !== revision.id) throw new Error('Assertion 归属无效');
    }
  }
}

export function validateRevisionDag(revisions: readonly Revision[]): void {
  const parents = new Map(revisions.map(row => [row.id, row.parent]));
  if (parents.size !== revisions.length) throw new Error('Revision ID 重复');
  const checked = new Set<string>();
  for (const start of parents.keys()) {
    if (checked.has(start)) continue;
    const path = new Set<string>();
    let current: string | undefined = start;
    while (current !== undefined && !checked.has(current)) {
      if (!parents.has(current)) throw new Error('Revision 父节点不存在');
      if (path.has(current)) throw new Error('Revision 父链成环');
      path.add(current);
      current = parents.get(current);
    }
    for (const node of path) checked.add(node);
  }
}

export function validateRevisions(value: unknown, chatId: string): asserts value is Revision[] {
  validateRevisionRows(value, chatId);
  validateRevisionDag(value);
}

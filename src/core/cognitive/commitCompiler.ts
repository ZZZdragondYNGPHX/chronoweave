import type {
  Assertion, AssertionId, AssertionScope, Attitude, ClaimId, CognitiveSpan, EntityId, EntityRecord,
  LoopResolution, Observation, Position, Proposition, PropValue, Revision, RevisionId, SourceId, SourceRevision, SpanId,
} from '../../types/cognitive';
import { isPendingLoop, type EntityKind, type EventModality, type ProjectedGraph } from '../../types/graph';
import { comparePosition } from '../../types/cognitive';
import { hashJson, hashPairedUser, hashText } from '../hash';
import { parseFloorTimeMark } from '../timeline';
import { sanitizeRetrievalCues } from './retrievalCues';
import { devLogger, type DevLogger } from '../devLogger';
import { normalizePredicateLabel, predicateScope, statePredicate } from './predicateRegistry';
import { isRestrictedSpan, splitProseIntoSpans, type SpanSplitDiagnostic } from './spanSplitter';
import type { WorldSnapshot } from './worldModel';

interface Message {
  floorId: number;
  swipeId?: number;
  messageId?: string;
  variantId?: string;
  speaker?: string;
  speakerName?: string;
  speakerEntityId?: EntityId;
  sceneId?: string;
  cleanedProse?: string;
  prose?: string;
}
export interface CognitiveExtractionInput extends Message {
  chatId: string;
  swipeId: number;
  role: SourceRevision['role'];
  pairedUserMessage?: Message;
  graph?: ProjectedGraph;
  world?: WorldSnapshot;
  mvuSnapshot?: unknown;
}
export interface CompileOptions {
  createdAt?: number;
  parent?: RevisionId;
  logger?: DevLogger;
  parentSource?: SourceId;
  world?: WorldSnapshot;
}

export type CompileDiagnostic = SpanSplitDiagnostic | {
  code: 'cross_kind_id_rejected' | 'duplicate_event_id' | 'ambiguous_event_reference' | 'unknown_reference'
    | 'invalid_segments' | 'invalid_record' | 'private_span_knowledge_blocked' | 'missing_observable_evidence';
  id?: string;
};

export interface CompileResult {
  ids: Map<string, string>;
  revision: Revision;
  diagnostics: CompileDiagnostic[];
  sources: SourceRevision[];
  spans: CognitiveSpan[];
}

export function makeSource(input: Omit<SourceRevision, 'id' | 'messageId' | 'variantId'> & {
  messageId?: string; variantId?: string;
}): SourceRevision {
  const messageId = input.messageId ?? String(input.floorId);
  const variantId = input.variantId ?? String(input.swipeId);
  const id = 'src_' + hashJson([input.chatId, messageId, variantId, input.role, input.contentHash, input.pairedUserProseHash]);
  return { ...input, id, messageId, variantId };
}

export interface Anchor {
  at: Position;
  spans: CognitiveSpan[];
}

/** 两种输入和图适配器共用的观察、断言写入点。 */
export class RevisionWriter {
  constructor(readonly revision: Revision) {}

  assert(claim: ClaimId, scope: AssertionScope, anchor: Anchor, options: {
    id?: AssertionId; observation?: Observation; supersedes?: AssertionId[];
  } = {}): Assertion {
    const id = options.id ?? 'as_' + hashJson([claim, scope, anchor.at, options.observation?.id]);
    const value: Assertion = { id, claim, scope, acquiredAt: anchor.at, evidence: anchor.spans.map(s => s.id),
      observations: options.observation ? [options.observation.id] : [], recordedIn: this.revision.id,
      ...(options.supersedes?.length ? { supersedes: options.supersedes.filter(old => old !== id) } : {}) };
    this.revision.operations.push({ kind: 'assert', value });
    return value;
  }

  observe(claim: ClaimId, observer: EntityId, anchor: Anchor, options: {
    id?: AssertionId; via?: Observation['via']; informant?: EntityId; attitude?: Attitude; supersedes?: AssertionId[];
  } = {}): Assertion {
    const { via = 'witness', informant } = options;
    const observation: Observation = { id: 'obs_' + hashJson([claim, observer, anchor.at, via, informant, options.id]),
      claim, observer, at: anchor.at, evidence: anchor.spans.map(s => s.id), via, informant };
    this.revision.operations.push({ kind: 'record_observation', observation });
    return this.assert(claim, { kind: 'belief', holder: observer, attitude: options.attitude ?? 'accepts' },
      anchor, { ...options, observation });
  }
}

type Row = Record<string, unknown>;
const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const rows = (v: unknown) => list(v).map(row);
const str = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const strings = (v: unknown) => (Array.isArray(v) ? v : [v]).map(str).filter(Boolean);
const oneOf = <T extends string>(v: unknown, keys: readonly T[], fallback: T): T =>
  keys.find(k => k === v) ?? fallback;
const kinds: EntityKind[] = ['character', 'item', 'location', 'faction', 'concept'];
const attitudes: Attitude[] = ['accepts', 'rejects', 'suspects', 'suspends'];
const modes: EventModality[] = ['FACT', 'CLAIM', 'PLAN', 'BELIEF'];
const channels: Observation['via'][] = ['witness', 'heard', 'overheard', 'read', 'inferred', 'remembered'];
const proseOf = (m: Message) => m.prose ?? m.cleanedProse ?? '';
const speakerOf = (m: Message) => m.speakerName ?? m.speaker;
const position = (s: CognitiveSpan): Position => ({ sourceId: s.sourceId, floorOrder: s.floorId, sequence: s.sequence });

const referenceId = /^[A-Za-z0-9_.:-]+$/;

export function compileExtractionToRevision(input: CognitiveExtractionInput, parsedOutput: unknown, options: CompileOptions = {}): CompileResult {
  const { chatId, floorId, swipeId, pairedUserMessage: paired, graph } = input;
  const output = row(parsedOutput), world = options.world ?? input.world ?? graph?.world;
  const createdAt = options.createdAt ?? 0;
  const diagnostics: CompileDiagnostic[] = [], spans: CognitiveSpan[] = [], sources: SourceRevision[] = [];
  const entities = new Map<EntityId, EntityRecord>(world?.entities);
  for (const e of graph?.entities.values() ?? []) if (!entities.has(e.id)) entities.set(e.id, { ...e, canonicalName: e.name });
  function sourceFor(m: Message, role: SourceRevision['role']) {
    const source = makeSource({ chatId, role, createdAt, floorId: m.floorId, swipeId: m.swipeId ?? 0,
      messageId: m.messageId, variantId: m.variantId, rawSpeaker: speakerOf(m), contentHash: hashText(proseOf(m)),
      ...(m === input ? { parent: options.parentSource, mvuHash: hashJson(input.mvuSnapshot ?? null),
        pairedUserProseHash: paired && hashPairedUser(speakerOf(paired) ?? '', proseOf(paired), paired.swipeId) } : {}) });
    const split = splitProseIntoSpans({ unclosedStrategy: 'paragraph', ...m, prose: proseOf(m), sourceId: source.id, role, swipeId: source.swipeId,
      speakerName: source.rawSpeaker });
    diagnostics.push(...split.diagnostics);
    spans.push(...split.spans);
    sources.push(source);
    return source;
  }
  // 主楼 s1…，配对楼 u1…；两者的 sequence 均从 0 开始。
  const source = sourceFor(input, input.role);
  if (paired) sourceFor(paired, 'user');
  const revision: Revision = { chatId, createdAt, sourceId: source.id, parent: options.parent,
    id: 'rev_' + hashJson([source.id, options.parent, createdAt, output]), operations: [] };
  const ops = revision.operations, writer = new RevisionWriter(revision);
  for (const s of sources) ops.push({ kind: 'register_source', source: s });
  const path = [chatId, source.messageId, source.variantId];
  const remap = new Map<string, EntityId>();
  const mentions = rows(output.mentions);
  const registry = [...entities.values()];
  const entries = [...rows(output.entities), ...mentions];
  const pendingNames = new Map<EntityId, Set<string>>();
  const updates = new Map<EntityId, EntityRecord>();
  for (const e of entries) {
    const temp = str(e.entityId ?? e.id), name = str(e.canonicalName ?? e.name ?? e.surface);
    if (!temp || temp === 'unknown' || !name || !kinds.some(k => k === e.kind)) continue;
    const kind = oneOf(e.kind, kinds, 'concept');
    const supplied = entities.get(remap.get(temp) ?? temp);
    const aliases = strings(e.aliases);
    const lower = (s: string) => s.toLocaleLowerCase();
    const candidates = registry.filter(c => c.kind === kind);
    const unique = (list: EntityRecord[]) => list.length === 1 ? list[0] : undefined;
    const prior = supplied ?? unique(candidates.filter(c => lower(c.canonicalName) === lower(name)))
      ?? unique(candidates.filter(c => aliases.some(alias => lower(alias) === lower(c.canonicalName))))
      ?? unique(candidates.filter(c => c.aliases.some(alias => lower(alias) === lower(name))));
    if (prior && prior.kind !== kind) diagnostics.push({ code: 'cross_kind_id_rejected', id: temp });
    const existing = prior?.kind === kind ? prior : undefined;
    const id = existing?.id ?? 'ent_' + hashJson([path, temp, kind, name]);
    if (!prior || existing) remap.set(temp, id);
    const canonicalName = existing?.canonicalName ?? name;
    const entity: EntityRecord = { id, canonicalName, kind,
      aliases: [...new Set([...(updates.get(id)?.aliases ?? []), ...aliases.filter(a => lower(a) !== lower(canonicalName))])],
      summary: str(e.summary) || updates.get(id)?.summary || existing?.summary || '',
      firstFloor: existing?.firstFloor ?? floorId, lastFloor: floorId };
    if (existing && lower(name) !== lower(canonicalName)) {
      if (!pendingNames.has(id)) pendingNames.set(id, new Set());
      pendingNames.get(id)!.add(name);
    }
    entities.set(id, entity);
    updates.set(id, entity);
  }
  for (const [id, entity] of updates) {
    for (const name of pendingNames.get(id) ?? []) {
      if (!entity.aliases.includes(name) && ![...entities.values()].some(e => e.id !== id && e.kind === entity.kind
        && (e.canonicalName === name || e.aliases.includes(name) || pendingNames.get(e.id)?.has(name)))) entity.aliases.push(name);
    }
    ops.push({ kind: 'upsert_entity', entity });
  }
  const names = new Map<string, EntityId | null>();
  for (const e of [...registry, ...entities.values()]) {
    for (const name of [e.canonicalName, ...e.aliases]) {
      if (name) names.set(name, names.has(name) && names.get(name) !== e.id ? null : e.id);
    }
  }
  function entityId(v: unknown): EntityId | undefined {
    const key = str(v);
    if (!key || key === 'unknown') return;
    if (remap.has(key)) return remap.get(key);
    if (entities.has(key)) return key;
    if (names.has(key)) return names.get(key) ?? undefined;
    if (!entities.size || world?.mergedEntities.has(key)) return world?.mergedEntities.get(key) ?? key;
  }
  const ids = (v: unknown) => [...new Set(strings(v).map(entityId).filter((id): id is EntityId => !!id))];
  const hooks = row(output.nextTurnHooks);
  if (hooks.activeEntityIds || hooks.cues) {
    const activeEntityIds = ids(hooks.activeEntityIds);
    const cues = [...new Set(strings(hooks.cues))].slice(0, 6);
    if (activeEntityIds.length || cues.length) Object.assign(source, { nextTurnHooks: { activeEntityIds, cues } });
  }
  const segments = new Map<string, CognitiveSpan>();
  for (const span of spans) {
    segments.set((span.sourceId === source.id ? 's' : 'u') + (span.sequence + 1), span);
    segments.set(span.id, span);
    span.speaker ??= entityId(span.speakerName);
    if (span.perception.audience === 'self' && span.speaker) span.perception.recipients = [span.speaker];
    ops.push({ kind: 'upsert_span', span });
  }
  const mixed = spans.some(isRestrictedSpan) && spans.some(s => !isRestrictedSpan(s));
  function anchorFor(r: Row, index?: number): Anchor | undefined {
    let found: CognitiveSpan[] = [];
    const quotes = [...strings(r.verbatimQuotes), ...[r.quote, r.text, r.atom, r.surface, r.summary, r.value].map(str)].filter(Boolean);
    if (r.segments !== undefined) {
      const keys = (Array.isArray(r.segments) ? r.segments : [r.segments]).map(k => typeof k === 'number' ? 's' + k : str(k));
      if (!keys.length || keys.some(k => !segments.has(k))) {
        diagnostics.push({ code: 'invalid_segments', id: str(r.id) });
        return;
      }
      found = keys.map(k => segments.get(k)!);
      // 明文引文只出现在受限块时，错误的公开片段编号不能扩大授权。
      if (mixed && !found.some(isRestrictedSpan) && quotes.some(q =>
        !found.some(s => s.text.includes(q)) && spans.some(s => isRestrictedSpan(s) && s.text.includes(q)))) {
        diagnostics.push({ code: 'private_span_knowledge_blocked', id: str(r.id) });
        return;
      }
    } else {
      const verbatim = [...strings(r.verbatimQuotes), ...strings(r.quote)];
      found = spans.filter(s => verbatim.some(q => s.text.includes(q)));
      if (!found.length) {
        for (const text of quotes) {
          found = spans.filter(s => s.text.includes(text));
          if (found.length) break;
        }
      }
      if (!found.length && index !== undefined) {
        const fallback = segments.get('s' + (index + 1)) ?? (!segments.has('s2') ? segments.get('s1') : undefined);
        // 数组序号能确定先后，不能在混合正文中证明旁观者读过这条事实。
        if (fallback && !mixed) found = [fallback];
      }
    }
    if (!found.length && index === undefined) return;
    found.sort((a, b) => a.floorId - b.floorId || a.sequence - b.sequence);
    return { spans: found, at: found.length ? position(found[0]) : { sourceId: source.id, floorOrder: floorId, sequence: index! } };
  }
  const mentioned = new Set<string>();
  function mention(s: CognitiveSpan, id: EntityId, surface: string, kind: 'canonical' | 'alias' | 'disguise' | 'title') {
    const key = JSON.stringify([s.id, id, surface]);
    if (!surface || !s.text.includes(surface) || mentioned.has(key)) return;
    mentioned.add(key);
    ops.push({ kind: 'record_mention', mention: { sourceId: s.sourceId, at: position(s), spanId: s.id,
      entityId: id, surface, mentionKind: kind } });
  }
  for (const m of mentions) {
    const id = entityId(m.entityId ?? m.id);
    if (!id) continue;
    for (const s of anchorFor(m)?.spans ?? []) mention(s, id, str(m.surface),
      oneOf(m.mentionKind, ['canonical', 'alias', 'disguise', 'title'], 'canonical'));
  }
  for (const [surface, id] of names) {
    if (id) for (const s of spans) mention(s, id, surface, entities.get(id)?.canonicalName === surface ? 'canonical' : 'alias');
  }

  function propValue(v: unknown, entity = false): PropValue | undefined {
    const obj = row(v);
    if (obj.kind === 'entity' || entity) {
      const id = entityId(obj.id ?? v);
      return id ? { kind: 'entity', id } : undefined;
    }
    if (obj.kind) v = obj.value;
    if (typeof v === 'boolean') return { kind: 'boolean', value: v };
    if (typeof v === 'number' && Number.isFinite(v)) return { kind: 'number', value: v };
    if (str(v)) return { kind: 'text', value: str(v) };
  }
  const references = new Map<string, ClaimId>(), ambiguous = new Set<string>();
  const evidence = new Map<ClaimId, Anchor>(), claims = new Map<ClaimId, Proposition>(world?.claims);
  const priorOrigins = new Map<ClaimId, Assertion>();
  for (const a of world?.assertionHistory.values() ?? []) {
    if (a.scope.kind === 'meta') continue;
    const prior = priorOrigins.get(a.claim);
    if (prior && (prior.scope.kind === 'world' && a.scope.kind !== 'world'
      || prior.scope.kind === a.scope.kind && comparePosition(prior.acquiredAt, a.acquiredAt) <= 0)) continue;
    priorOrigins.set(a.claim, a);
  }
  const occurrences = new Map<string, number>();
  function persist(c: Omit<Proposition, 'id'>, anchor: Anchor, temp: string) {
    // 无关事件增删不会改变已有事实的 ID。只有同一事实的重复出现需要序号。
    const key = hashJson([path, c.subject, c.predicate, c.value, c.qualifiers, c.actorIds, c.targetIds, c.modality, anchor.spans.some(isRestrictedSpan)]);
    const n = occurrences.get(key) ?? 0;
    occurrences.set(key, n + 1);
    const id = 'cl_' + hashJson([key, n]);
    const claim: Proposition = { ...c, id };
    ops.push({ kind: 'upsert_claim', claim });
    claims.set(id, claim);
    evidence.set(id, anchor);
    if (temp) {
      if (references.has(temp)) {
        ambiguous.add(temp);
        diagnostics.push({ code: 'duplicate_event_id', id: temp });
      } else references.set(temp, id);
    }
    return id;
  }
  function reference(v: unknown): ClaimId | undefined {
    const id = str(v);
    if (ambiguous.has(id)) diagnostics.push({ code: 'ambiguous_event_reference', id });
    else if (references.has(id)) return references.get(id);
    else if (claims.has(id) || graph?.events.has(id)) return id;
    else diagnostics.push({ code: 'unknown_reference', id });
  }

  // 同一命题在本次抽取中只声明一次。图边 ID 不依赖同楼的其他片段。
  function assertWorld(claim: ClaimId, anchor: Anchor, supersedes?: AssertionId[]) {
    writer.assert(claim, { kind: 'world' }, anchor, { id: 'as_' + hashJson([claim, 'world']), supersedes });
  }
  const currentBeliefs = new Map<string, Assertion>();
  const beliefKey = (holder: EntityId, claim: ClaimId) => JSON.stringify([holder, claim]);
  const spoken = new Map<string, Position>();
  for (const o of world?.observations.values() ?? []) {
    if (o.informant !== o.observer || o.via !== 'witness') continue;
    const cutoff = world?.amnesiaCutoffs.get(o.observer)?.get(o.claim);
    if (!cutoff || comparePosition(o.at, cutoff) > 0) spoken.set(beliefKey(o.observer, o.claim), o.at);
  }
  for (const a of world?.assertions.values() ?? []) {
    if (a.scope.kind === 'belief') currentBeliefs.set(beliefKey(a.scope.holder, a.claim), a);
  }
  function canPerceive(id: EntityId, anchor: Anchor) {
    if (entities.has(id) && entities.get(id)?.kind !== 'character') return false;
    if (!anchor.spans.length) {
      diagnostics.push({ code: mixed ? 'private_span_knowledge_blocked' : 'missing_observable_evidence', id });
      return false;
    }
    for (const s of anchor.spans) {
      const p = s.perception;
      if (p.excluded?.includes(id) || p.audience === 'unknown') return false;
      if (isRestrictedSpan(s)) {
        if (!p.recipients?.includes(id)) {
          diagnostics.push({ code: 'private_span_knowledge_blocked', id });
          return false;
        }
      } else if ((p.audience === 'explicit' || p.recipients) && !p.recipients?.includes(id)) return false;
    }
    return true;
  }
  // 认知边会原样进入 Wire。只用自身所在路径与证据区分同一命题的多次获知，
  // 不能把同楼他人私密内容的哈希或其造成的片段偏移带入边 ID。
  const acquisitions = new Map<string, number>();
  function learn(claim: ClaimId, holder: EntityId, anchor: Anchor, opts: {
    via?: Observation['via']; informant?: EntityId; attitude?: Attitude;
  } = {}, offstageActor = false) {
    // 场外行动者可记得自己的行为，场外原文不对任何角色开放。
    if (!offstageActor && !canPerceive(holder, anchor)) return;
    const key = beliefKey(holder, claim);
    const prior = currentBeliefs.get(key);
    const advances = !prior || comparePosition(prior.acquiredAt, anchor.at) <= 0;
    const origin = hashJson([path, key, anchor.at.floorOrder, opts, anchor.spans.map(s => s.text)]);
    const occurrence = acquisitions.get(origin) ?? 0;
    acquisitions.set(origin, occurrence + 1);
    const a = writer.observe(claim, holder, offstageActor ? { at: anchor.at, spans: [] } : anchor, {
      ...opts, id: 'as_' + hashJson([origin, occurrence]), supersedes: prior && advances ? [prior.id] : undefined });
    if (advances) currentBeliefs.set(key, a);
    return a;
  }
  // 先登记命题，再按叙事位置发放认知。相同位置先亲历，再传播，最后处理判断。
  const pending: Array<{ at: Position; phase: number; emit: () => void }> = [];
  function schedule(anchor: Anchor, phase: number, emit: () => void) {
    pending.push({ at: anchor.at, phase, emit });
  }
  function originOf(id: ClaimId): Anchor | undefined {
    const local = evidence.get(id);
    if (local) return local;
    const prior = priorOrigins.get(id);
    if (prior) return { at: prior.acquiredAt, spans: prior.evidence.flatMap(key => world!.spans.get(key) ?? []) };
    const event = graph?.events.get(id);
    return event && {
      at: { sourceId: source.id, floorOrder: event.floorId, sequence: event.sequence ?? 0 }, spans: [],
    };
  }
  const blocked = (id: string) => {
    diagnostics.push({ code: 'private_span_knowledge_blocked', id });
    return false;
  };
  const knows = (holder: EntityId, claim: ClaimId, at: Position) => {
    const belief = currentBeliefs.get(beliefKey(holder, claim));
    return belief?.scope.kind === 'belief' && belief.scope.attitude === 'accepts' && comparePosition(belief.acquiredAt, at) <= 0;
  };
  const restricted = (s: CognitiveSpan) => isRestrictedSpan(s) || s.perception.audience !== 'scene'
    || s.perception.channel === 'internal' || !!s.perception.recipients || !!s.perception.excluded?.length;
  function validTime(holder: EntityId, claim: ClaimId, anchor: Anchor) {
    const origin = originOf(claim);
    return !!origin && comparePosition(anchor.at, origin.at) >= 0 || blocked(holder);
  }
  function hasAccess(holder: EntityId, claim: ClaimId, anchor: Anchor, allowReport = false) {
    const protectedSpans = originOf(claim)!.spans.filter(restricted);
    if (!protectedSpans.length || knows(holder, claim, anchor.at)) return true;
    if (protectedSpans.every(span => anchor.spans.some(s => s.id === span.id))) return true;
    // 单独的公开边必须有明确的接收者、转述/目击动作与命题内容。
    const value = claims.get(claim)?.value;
    const name = entities.get(holder)?.canonicalName;
    if (allowReport && name && value?.kind === 'text' && value.value && anchor.spans.some(s =>
      s.text.includes(name) && s.text.includes(value.value) && /告诉|告知|转述|听说|听见|听到|目睹|看到|看见|亲眼|得知/.test(s.text))) return true;
    return blocked(holder);
  }
  const replacements: { old: string; claimId: ClaimId; at: Position; evidence: SpanId[] }[] = [];
  const sceneActors = new Map<SpanId, Set<EntityId>>();
  function compileFact(r: Row, index: number, isEvent: boolean, edge = false) {
    const anchor = anchorFor(r, index);
    if (!anchor) return;
    const actors = ids(r.actorIds ?? r.actors ?? r.actor), targets = ids(r.targetIds ?? r.target);
    let predicate = normalizePredicateLabel(str(r.predicate ?? r.label) || (isEvent ? 'event' : 'relation'));
    let subject = entityId(r.subject ?? r.subjectId ?? r.fromId) ?? actors[0]
      ?? (isEvent && !r.actor && !strings(r.actorIds).length ? targets[0] ?? 'ent_' + hashJson([chatId, 'scene']) : undefined);
    const raw = r.value ?? r.object ?? r.objectId ?? r.toId ?? r.atom ?? r.text ?? r.summary;
    if (edge && ambiguous.has(str(raw))) {
      diagnostics.push({ code: 'ambiguous_event_reference', id: str(raw) });
      return;
    }
    const target = entityId(raw);
    const value = edge && references.has(str(raw)) ? { kind: 'text' as const, value: String(references.get(str(raw))) } : propValue(raw, edge || !!r.objectId || (predicate !== 'event' && !!target && entities.has(target)));
    if (!subject || !value) {
      diagnostics.push({ code: 'invalid_record', id: str(r.id) });
      return;
    }
    if (predicate === 'holder' && value.kind === 'entity') {
      const state = statePredicate(predicate, entities.get(subject)?.kind, entities.get(value.id)?.kind);
      predicate = state.predicate;
      if (state.reverse) [subject, value.id] = [value.id, subject];
    }
    const p = row(r.perception);
    const hasExplicitRecipients = Array.isArray(p.recipients) ? p.recipients.length > 0 : p.recipients !== undefined;
    const recipients = ids(p.recipients), excluded = ids(p.excluded ?? r.excluded);
    for (const s of anchor.spans) {
      if (excluded.length) s.perception.excluded = [...new Set([...(s.perception.excluded ?? []), ...excluded])];
      if (isRestrictedSpan(s)) {
        // 场外仅实际行动者可感知；私密块有明确主人时不能被模型改写。
        if (s.perception.audience === 'self' && !s.speakerName && !s.speaker) {
          s.perception.recipients = [...new Set([...(s.perception.recipients ?? []), ...actors])];
        }
        continue;
      }
      if (p.channel === 'internal' || p.audience === 'explicit' || p.audience === 'self' || p.audience === 'unknown' || hasExplicitRecipients) {
        const self = p.audience === 'self' || (p.channel === 'internal' && p.audience !== 'explicit'
          && p.audience !== 'unknown' && !hasExplicitRecipients);
        const allowed = self ? actors : [...actors, ...recipients];
        s.perception.audience = p.audience === 'unknown' ? 'unknown' : self ? 'self' : 'explicit';
        s.perception.recipients = s.perception.recipients?.filter(id => allowed.includes(id)) ?? allowed;
      }
      s.perception.channel = oneOf(p.channel, ['sight', 'hearing', 'message', 'internal'], s.perception.channel);
    }
    const modality = oneOf(r.modality, modes, 'FACT');
    const loop = row(r.openLoop);
    const qualifiers: Record<string, PropValue> = {};
    for (const [k, v] of Object.entries(row(r.qualifiers))) {
      const q = propValue(v);
      if (q) qualifiers[k] = q;
    }
    if (!isEvent) {
      qualifiers.scope ??= { kind: 'text', value: str(r.scope) || predicateScope(str(r.label ?? r.predicate)) };
      if (str(r.label)) qualifiers.label = { kind: 'text', value: str(r.label) };
    }
    if (edge) {
      qualifiers.label = { kind: 'text', value: str(r.label) };
      qualifiers.kind = { kind: 'text', value: str(r.kind) };
    }
    const claim = persist({ subject, predicate, value, actorIds: actors, targetIds: targets, modality,
      qualifiers: Object.keys(qualifiers).length ? qualifiers : undefined,
      summary: str(r.atom ?? r.summary) || undefined, sceneTag: str(r.sceneTag) || undefined,
      verbatimQuotes: strings(r.verbatimQuotes).filter(q => anchor.spans.some(s => s.sourceId === source.id && s.text.includes(q))),
      retrievalCues: sanitizeRetrievalCues(r.retrievalCues ?? undefined, options.logger, { floorId, eventId: str(r.id) }),
      mvuDiffNotes: Array.isArray(r.mvuDiffNotes) ? strings(r.mvuDiffNotes) : undefined,
      mvuDiscrepancy: str(r.mvuDiscrepancy) || undefined,
      causalNotes: str(r.causalNotes) || undefined, salience: typeof r.salience === 'number' ? r.salience : undefined,
      ...(str(loop.description) ? { openLoop: { id: str(loop.id) || 'loop_' + hashJson([path, r.id]),
        description: str(loop.description), triggerCondition: str(loop.triggerCondition), status: 'open', commitmentStatus: 'pending' } } : {}),
    }, anchor, str(r.id ?? r.claimId));
    const old = str(r.supersedesLoopId ?? loop.supersedes);
    if (old && isEvent && str(loop.description)) replacements.push({ old, claimId: claim, at: anchor.at, evidence: anchor.spans.map(s => s.id) });
    if (modality === 'FACT') assertWorld(claim, anchor, strings(r.supersedes));
    const observers = new Set([...actors, ...recipients, ...ids(r.observerIds ?? r.observers ?? r.witnessIds)]);
    if (isEvent) {
      for (const span of anchor.spans) {
        if (isRestrictedSpan(span) || span.perception.audience !== 'scene') continue;
        const present = sceneActors.get(span.id) ?? new Set<EntityId>();
        for (const id of actors) {
          if (entities.get(id)?.kind === 'character' && !span.perception.excluded?.includes(id)) present.add(id);
        }
        sceneActors.set(span.id, present);
      }
    } else if (!edge && !observers.size
      && ![r.actorIds, r.actors, r.actor, p.recipients, r.observerIds, r.observers, r.witnessIds].some(v => strings(v).length)
      && anchor.spans.every(s => !isRestrictedSpan(s) && s.perception.audience === 'scene' && !s.perception.recipients?.length)) {
      const [first] = anchor.spans;
      if (first) for (const id of sceneActors.get(first.id) ?? []) {
        if (anchor.spans.every(s => sceneActors.get(s.id)?.has(id) && !s.perception.excluded?.includes(id))) observers.add(id);
      }
    }
    schedule(anchor, 0, () => {
      for (const holder of observers) {
        const offstageActor = actors.includes(holder) && entities.get(holder)?.kind === 'character' && anchor.spans.length > 0
          && anchor.spans.every(s => isRestrictedSpan(s) && s.kind !== 'thought' && !s.perception.excluded?.includes(holder));
        learn(claim, holder, anchor, {}, offstageActor);
      }
    });
  }
  rows(output.events).forEach((r, i) => compileFact(r, i, true));
  rows(output.states).forEach((r, i) => compileFact(r, i, false));
  const edges = rows(output.edges);
  edges.forEach((r, i) => {
    if (r.kind === 'STATE' || r.kind === 'SYNONYM') compileFact(r, i, false, true);
  });

  function conceal(holder: EntityId, target: ClaimId, from: EntityId[], anchor: Anchor, deceptive = false) {
    const claim = persist({ subject: holder, predicate: 'intent_conceal', value: { kind: 'text', value: target },
      qualifiers: { deceptive: { kind: 'boolean', value: deceptive } }, targetIds: from, actorIds: [holder] }, anchor, '');
    assertWorld(claim, anchor);
    learn(claim, holder, anchor);
  }
  for (const edge of edges) {
    if (edge.kind === 'STATE' || edge.kind === 'SYNONYM') continue;
    const target = reference(edge.toId);
    if (!target) continue;
    const holder = entityId(edge.fromId);
    const anchor = (edge.segments ? anchorFor(edge) : evidence.get(target) ?? anchorFor(edge))
      ?? (edge.segments === undefined && !mixed && spans.length && !spans.some(isRestrictedSpan) ? { at: position(spans[0]), spans: [spans[0]] } : undefined);
    if (!anchor) {
      diagnostics.push({ code: 'missing_observable_evidence', id: str(edge.id) });
      continue;
    }
    if (holder && (edge.kind === 'KNOWS' || edge.kind === 'MISBELIEVES')) {
      schedule(anchor, 2, () => {
        if (!validTime(holder, target, anchor) || !hasAccess(holder, target, anchor, true)) return;
        const original = originOf(target)!.spans;
        const reported = edge.kind === 'KNOWS' && (anchor.spans.length !== original.length
          || anchor.spans.some(s => !original.some(o => o.id === s.id)));
        const assertion = learn(target, holder, anchor, { via: reported ? 'heard' : 'witness',
          attitude: edge.kind === 'KNOWS' ? 'accepts' : 'rejects' });
        if (assertion) Object.assign(assertion, { edgeInfo: { kind: edge.kind, label: str(edge.label) || edge.kind,
          weight: typeof edge.weight === 'number' ? edge.weight : 1, sourceFloor: floorId, sourceSwipeId: swipeId, validFromFloor: floorId } });
      });
    } else if (holder && edge.kind === 'CONCEALS') {
      schedule(anchor, 2, () => { if (canPerceive(holder, anchor)) conceal(holder, target, [], anchor); });
    } else {
      const from = holder ?? reference(edge.fromId);
      if (!from) continue;
      const claim = persist({ subject: String(from), predicate: 'relation', value: { kind: 'text', value: target },
        qualifiers: { kind: { kind: 'text', value: str(edge.kind) }, label: { kind: 'text', value: str(edge.label) } } },
        anchor, str(edge.id));
      assertWorld(claim, anchor);
    }
  }
  // 当面反应优先于默认推断。只比较同一命题与同一可见片段，不查询接收者的最终信念。
  const assumptions: { holder: EntityId; subject: EntityId; claim: ClaimId; anchor: Anchor }[] = [];
  const utterances = new Map<string, ClaimId>();
  function statement(value: PropValue, subject: EntityId, anchor: Anchor, temp = '') {
    // 同一句话的直达、偷听记录共享托词，旁听者不能引入第二条未授权的命题。
    const key = JSON.stringify([subject, value, anchor.spans.map(s => s.id)]);
    const existing = utterances.get(key);
    if (existing) {
      if (temp && !references.has(temp)) references.set(temp, existing);
      return existing;
    }
    const id = persist({ subject, predicate: 'event', value, modality: 'CLAIM' }, anchor, temp);
    utterances.set(key, id);
    return id;
  }
  const reactions = new Set<string>();
  const knownReference = (id: string) => ambiguous.has(id) || references.has(id) || claims.has(id) || graph?.events.has(id);
  const reactionKey = (subject: EntityId, claim: ClaimId, span: CognitiveSpan, holder?: EntityId) =>
    JSON.stringify([subject, claim, span.id, holder]);
  for (const t of rows(output.transmissions)) {
    const speaker = entityId(t.speaker ?? t.speakerId), recipients = ids(t.recipients ?? t.recipientIds);
    const anchor = anchorFor(t);
    if (!anchor || !speaker) {
      diagnostics.push({ code: 'missing_observable_evidence', id: str(t.id) });
      continue;
    }
    const inline = row(t.claim);
    const claimId = str(t.claimId);
    const idRef = claimId || str(t.eventId) || str(inline.id);
    const claimText = typeof t.claim === 'string' ? str(t.claim) : '';
    const ref = [idRef, claimText].find(knownReference);
    const anchorText = () => anchor.spans.map(s => s.text).join('');
    let inlineValue: PropValue | undefined;
    // 结构化命题只能引用已有 ID。自由文本只用于定位原话，归纳句回退到完整锚点。
    const hasStructuredClaim = t.claim !== null && typeof t.claim === 'object';
    if (!ref && !hasStructuredClaim) {
      const freeText = claimText || (claimId && !referenceId.test(claimId) ? claimId : '');
      if (freeText && anchor.spans.some(s => s.text.includes(freeText))) {
        inlineValue = propValue(freeText);
      } else if (freeText && !referenceId.test(freeText)) {
        const value = anchorText();
        if (!value) continue;
        inlineValue = { kind: 'text', value };
      }
    }
    const claim = inlineValue ? statement(inlineValue, speaker, anchor, str(t.id)) : reference(ref || idRef || claimText);
    if (!claim) continue;
    schedule(anchor, 1, () => {
      if (!validTime(speaker, claim, anchor) || !canPerceive(speaker, anchor)) return;
      const utterance = spoken.get(beliefKey(speaker, claim));
      if (!inlineValue && !knows(speaker, claim, anchor.at) && (!utterance || comparePosition(utterance, anchor.at) > 0)) {
        blocked(speaker); return;
      }
      const via = oneOf(t.via, channels, 'heard');
      const direct = (t.via === 'heard' || t.via === 'witness')
        && anchor.spans.every(s => !isRestrictedSpan(s) && s.perception.channel !== 'internal');
      const protectedOrigin = !inlineValue && originOf(claim)!.spans.some(restricted);
      if (protectedOrigin) {
        const person = entities.get(speaker);
        const aliases = person ? [person.canonicalName, ...person.aliases] : [];
        if (!anchor.spans.some(s => aliases.some(name => name && s.text.includes(name))
          || (s.speaker === speaker && /(?:我|本人|\bI\b)/i.test(s.text))
          || s.kind === 'dialogue' || s.kind === 'document' || via === 'read' && s.perception.channel === 'message')) {
          blocked(speaker);
          return;
        }
      }
      const hiddenFrom = ids(t.concealFrom);
      const deceptive = t.deceptive === true;
      const originSpans = originOf(claim)!.spans;
      const quotedHere = originSpans.length > 0 && originSpans.every(s => anchor.spans.includes(s));
      const received = deceptive && (protectedOrigin || !quotedHere)
        ? statement({ kind: 'text', value: anchorText() }, speaker, anchor)
        : claim;
      for (const recipient of recipients) {
        if (hiddenFrom.includes(recipient) || recipient === speaker) continue;
        if (!learn(received, recipient, anchor, { informant: speaker, via }) || !direct) continue;
        // 说话者亲历自己的发言，但这不意味着他相信自己的托词。
        const key = beliefKey(speaker, received);
        if (!spoken.has(key) && (!currentBeliefs.has(key) || !quotedHere || claims.get(received)?.modality === 'CLAIM')) {
          const observation: Observation = { id: 'obs_' + hashJson([received, speaker, anchor.at, 'spoken']),
            observer: speaker, informant: speaker, claim: received, via: 'witness', at: anchor.at, evidence: anchor.spans.map(s => s.id) };
          ops.push({ kind: 'record_observation', observation });
          spoken.set(key, anchor.at);
        }
        assumptions.push({ holder: speaker, subject: recipient, claim: received, anchor });
      }
      if ((direct || t.via === undefined) && (deceptive || hiddenFrom.length)) conceal(speaker, claim, hiddenFrom, anchor, deceptive);
    });
  }
  for (const shift of rows(output.explicitMentalShifts)) {
    const holder = entityId(shift.holder ?? shift.actor ?? shift.actorId);
    const claim = reference(str(shift.claim) || str(shift.claimId) || str(shift.eventId));
    if (!holder || !claim) continue;
    const kind = str(shift.kind ?? shift.attitude);
    const anchor = anchorFor(shift);
    if (!anchor) {
      diagnostics.push({ code: 'missing_observable_evidence', id: holder });
      continue;
    }
    schedule(anchor, 3, () => {
      if (!validTime(holder, claim, anchor) || !canPerceive(holder, anchor)) return;
      if (kind === 'amnesia' || kind === 'forget') {
        const key = beliefKey(holder, claim), prev = currentBeliefs.get(key);
        if (prev && comparePosition(prev.acquiredAt, anchor.at) <= 0) {
          ops.push({ kind: 'retract', id: prev.id, reason: 'amnesia', at: anchor.at });
          currentBeliefs.delete(key);
          spoken.delete(key);
        }
        return;
      }
      if (kind === 'meta' || shift.assumed !== undefined) {
        const subject = entityId(shift.subject ?? shift.subjectId);
        const key = beliefKey(holder, claim);
        const acquired = currentBeliefs.get(key)?.acquiredAt ?? spoken.get(key);
        if (!acquired || comparePosition(acquired, anchor.at) > 0) { blocked(holder); return; }
        if (!subject || subject === holder || (entities.has(subject) && entities.get(subject)?.kind !== 'character')) return;
        const judgment = shift.assumed ?? shift.attitude;
        const assumed = judgment === 'unaware' ? 'unaware' : attitudes.find(a => a === judgment);
        if (!assumed) {
          diagnostics.push({ code: 'invalid_record', id: holder });
          return;
        }
        for (const s of anchor.spans) reactions.add(reactionKey(subject, claim, s, holder));
        writer.assert(claim, { kind: 'meta', holder, subject, assumed }, anchor, { supersedes: strings(shift.supersedes) });
      } else {
        if (!hasAccess(holder, claim, anchor)) return;
        const attitude = oneOf(shift.attitude ?? kind, attitudes,
          ['misunderstands', 'misunderstanding', 'reject', 'disbelieves'].includes(kind) ? 'rejects' : 'suspects');
        if (learn(claim, holder, anchor, { attitude, via: 'inferred' }) && (attitude === 'rejects' || attitude === 'suspects')) {
          const holderEntity = entities.get(holder);
          const holderNames = holderEntity ? [holderEntity.canonicalName, ...holderEntity.aliases].map(s => s.trim()).filter(Boolean) : [];
          const otherNames = [...entities.values()].filter(e => e.kind === 'character' && e.id !== holder)
            .flatMap(e => [e.canonicalName, ...e.aliases]).map(s => s.trim()).filter(Boolean);
          const attributedPublicReaction = (span: CognitiveSpan) => {
            if (restricted(span)) return false;
            const clauses = span.text.split(/[，,；;。！？!?\n]+/u).map(c => c.trim()).filter(Boolean);
            for (const clause of clauses) {
              const reactionMatch = /质疑|反驳|质问|冷笑|揭穿|否认|驳斥|当面拒绝/.exec(clause);
              if (!reactionMatch) continue;
              if (/心中|心里|暗自|心想|暗想|默默|默念|没(?:有)?表露|未表露|未露声色|不动声色|表面|装作/.test(clause)) continue;
              const prefix = clause.slice(0, reactionMatch.index);
              const lastPos = (names: string[]) => names.reduce((max, name) => Math.max(max, prefix.lastIndexOf(name)), -1);
              const holderPos = lastPos(holderNames), otherPos = lastPos(otherNames);
              if (holderPos >= 0 && holderPos >= otherPos) return true;
              if (holderPos < 0 && otherPos < 0 && span.speaker === holder && !otherNames.some(name => span.text.includes(name))) return true;
            }
            return false;
          };
          for (const s of anchor.spans) {
            if (shift.observable === true || attributedPublicReaction(s)) reactions.add(reactionKey(holder, claim, s));
          }
        }
      }
    });
  }
  pending.sort((a, b) => comparePosition(a.at, b.at) || a.phase - b.phase);
  for (const task of pending) task.emit();
  for (const { holder, subject, claim, anchor } of assumptions) {
    if (anchor.spans.some(s => reactions.has(reactionKey(subject, claim, s)) || reactions.has(reactionKey(subject, claim, s, holder)))) continue;
    writer.assert(claim, { kind: 'meta', holder, subject, assumed: 'accepts' }, anchor);
  }
  for (const item of list(output.invalidateEdgeIds)) {
    const id = str(row(item).edgeId ?? item);
    if (id && (world?.assertions.has(id) || graph?.edges.has(id))) ops.push({ kind: 'retract', id, reason: 'correction' });
    else options.logger?.log('warn', 'extract', '跳过无效边引用', { floorId, id });
  }
  const resolved = new Set<string>();
  function loopReference(id: string): ClaimId | undefined {
    if (ambiguous.has(id)) {
      diagnostics.push({ code: 'ambiguous_event_reference', id });
      return;
    }
    if (claims.has(id) || graph?.events.has(id)) return id;
    if (references.has(id)) return references.get(id);
    const loops = [...(graph?.events.values() ?? claims.values())].filter(c => c.openLoop?.id === id);
    if (graph) for (const key of evidence.keys()) {
      const claim = claims.get(key)!;
      if (!graph.events.has(key) && claim.openLoop?.id === id) loops.push(claim);
    }
    if (loops.length === 1) return loops[0].id;
  }
  const logger = options.logger ?? devLogger;
  function resolveLoop(id: string, status: LoopResolution, at: Position, replacement?: string, spanIds?: SpanId[]) {
    const claimId = loopReference(id);
    const loop = claimId && (graph?.events.get(claimId) ?? claims.get(claimId))?.openLoop;
    const next = replacement && loopReference(replacement);
    if (!claimId || !loop || resolved.has(claimId) || !isPendingLoop(loop)
      || (replacement && (!next || next === claimId || !(claims.get(next) ?? graph?.events.get(next))?.openLoop))) {
      logger.log('warn', 'extract', '跳过无效或重复的伏笔回收记录', { floorId, id });
      return;
    }
    resolved.add(claimId);
    ops.push({ kind: 'resolve_loop', claimId, status, at, ...(spanIds?.length && { evidence: spanIds }), ...(next && { supersededByClaimId: next }) });
  }
  const resolutions: { id: string; status: LoopResolution; at: Position; replacement?: string; evidence?: SpanId[]; order: number }[] =
    replacements.map(({ old, claimId, at, evidence }, order) => ({ id: old, status: 'superseded', at, replacement: claimId, evidence, order }));
  for (const item of list(output.resolveLoopIds)) {
    const r = row(item), id = str(r.eventId ?? r.claimId ?? r.loopId ?? item);
    const status = r.status === undefined || r.status === 'fulfilled' ? 'resolved' : r.status;
    if (status !== 'resolved' && status !== 'broken' && status !== 'cancelled' && status !== 'superseded' && status !== 'expired') {
      logger.log('warn', 'extract', '跳过无法识别的伏笔回收状态', { floorId, id });
      continue;
    }
    const anchor = anchorFor(r);
    if (r.segments !== undefined && !anchor) {
      logger.log('warn', 'extract', '跳过片段引用无效的伏笔回收记录', { floorId, id });
      continue;
    }
    const at = anchor?.at ?? { sourceId: source.id, floorOrder: floorId, sequence: spans.filter(s => s.sourceId === source.id).length };
    resolutions.push({ id, status, at, evidence: anchor?.spans.map(s => s.id), order: resolutions.length,
      replacement: status === 'superseded' ? str(r.supersededBy ?? r.supersededByClaimId) : undefined });
  }
  resolutions.sort((a, b) => comparePosition(a.at, b.at) || a.order - b.order);
  for (const { id, status, at, replacement, evidence } of resolutions) {
    resolveLoop(id, status, at, replacement, evidence);
  }
  if (output.timeMark !== undefined) {
    // Preserve an independently quoted repeat for audiences that missed the first date.
    const timeline = graph?.timeline, label = timeline?.currentAnchorLabel;
    const repeated = label && spans.some(span => span.sourceId === source.id && span.text.includes(label));
    try {
      const mark = parseFloorTimeMark(output.timeMark, timeline && repeated ? { ...timeline, currentAnchorLabel: undefined } : timeline);
      if (mark) ops.push({ kind: 'set_time_mark', floorId, swipeId, mark });
    } catch (error) {
      logger.log('warn', 'extract', '跳过无效的 timeMark', { floorId, error });
    }
  }
  const resolvedIds = new Map<string, string>(remap);
  for (const [key, id] of references) if (!ambiguous.has(key)) resolvedIds.set(key, id);
  return { revision, diagnostics, sources, spans, ids: resolvedIds };
}

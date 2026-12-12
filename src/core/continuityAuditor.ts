import type { ContinuityAlert, CovenantParticipantKnowledge, CovenantRecord, ProjectedCovenantState } from '../types/covenant';
import type { EventNode, FloorDelta, FloorTimeMark, GraphEdge, ProjectedGraph } from '../types/graph';
import type { SimulationSource } from '../types/simulation';
import { tokenize } from './bm25';
import { canRelearnCovenant, projectCovenants } from './covenantEngine';
import { hashJson } from './hash';
import { getProjectionSource } from './ledger';
import { buildStateSlotIndex } from './temporal';
import { normalizeFloorTimeMark } from './timeline';
import { normalizeForIndex } from './tokenizer';

export interface ContinuityAuditInput {
  delta: FloorDelta;
  preFloorGraph: ProjectedGraph;
  postFloorGraph: ProjectedGraph;
  covenants: ProjectedCovenantState;
  priorCovenants?: ProjectedCovenantState;
  manualFloorTimeMark?: FloorTimeMark | null;
  sourcePath?: SimulationSource[];
  now?: number;
}

const uncertain = /怀疑|猜测?|试探|不知(?:道|情)?|推测|假设|或许|可能|好像|似乎|也许|莫非|难道|是否|会不会|\b(?:guess|suspect|maybe|perhaps|might|wonder)\b/i;
const witnessed = /目击|亲眼|目睹|听见|听到|听说|看到|看见|获悉|得知|获知|读到|发现|得到了消息|\b(?:saw|heard|learned|witnessed|discovered)\b/i;
const disclosed = /转述|告知|告诉|透露|揭露|揭示|坦白|展示|报信|通报|传达|出示|说明了|\b(?:told|revealed|informed|explained)\b/i;
const normalize = (text: string) => normalizeForIndex(text).replace(/[\s\p{P}]/gu, '');
const terms = (text: string) => new Set(tokenize(normalizeForIndex(text)).filter(token => token.length >= 2));
const overlap = (a: Set<string>, b: Set<string>) => [...a].filter(term => b.has(term)).length;
const content = (event: EventNode) => [event.atom, ...event.verbatimQuotes].join(' ');
const genericTerms = /放在|在了|桌子|桌上|桌面|已经|正在|一个|这里|那里|刚才|自己|什么|东西|刚刚|现在|然后|看见|看到|说道|说了|答应|知道|这个|那个|起来|下来|上面|旁边|拿起|放下|手里/g;
const distinctiveTerms = (text: string) => new Set([...terms(text.replace(genericTerms, ' '))]
  .filter(term => !/[的了是我你他她它们这那有和也就都而着把被让给个还吗呢吧啊呀]/.test(term)));

const restricts = (edge: GraphEdge, actorId: string, event: EventNode) => edge.kind === 'CONCEALS'
  ? edge.fromId !== actorId && !event.actorIds.includes(actorId) : edge.fromId === actorId;

function actorBackground(graph: ProjectedGraph, actorId: string, restrictions: Map<string, GraphEdge[]>, floorId: number) {
  const familiar = new Set<string>();
  for (const event of graph.events.values()) {
    if (event.floorId > floorId) continue;
    if (!event.actorIds.includes(actorId) && !event.targetIds.includes(actorId)) continue;
    // This excludes the secret itself as well as other events hidden from this actor.
    if (restrictions.get(event.id)?.some(edge => restricts(edge, actorId, event))) continue;
    for (const id of [...event.actorIds, ...event.targetIds]) familiar.add(id);
  }
  for (const edge of graph.edges.values()) {
    if (edge.sourceFloor > floorId || edge.validFromFloor > floorId) continue;
    if (['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'].includes(edge.kind)) continue;
    if (edge.fromId === actorId) familiar.add(edge.toId);
    if (edge.toId === actorId) familiar.add(edge.fromId);
  }
  const names = new Set<string>();
  for (const entity of graph.entities.values()) {
    if ((entity.kind === 'item' || entity.kind === 'concept') && !familiar.has(entity.id)) continue;
    for (const name of [entity.name, ...entity.aliases]) if (name.trim()) names.add(normalizeForIndex(name.trim()));
  }
  const longestFirst = [...names].sort((a, b) => b.length - a.length);
  const strip = (text: string) => {
    let result = normalizeForIndex(text);
    for (const name of longestFirst) if (result.includes(name)) result = result.replaceAll(name, ' ');
    return result;
  };
  return { familiar, strip };
}

function actorEvent(event: EventNode, actorId: string, graph: ProjectedGraph, strip: (text: string) => string): EventNode {
  if (event.actorIds.length < 2) return event;
  const clauses = event.atom.split(/[；;。\n]+/).map(part => part.trim()).filter(Boolean);
  if (clauses.length < 2) return event;
  const names = (id: string) => {
    const entity = graph.entities.get(id);
    return entity ? [entity.name, ...entity.aliases].map(name => normalizeForIndex(name.trim())).filter(Boolean) : [];
  };
  const ownNames = names(actorId), otherNames = event.actorIds.filter(id => id !== actorId).flatMap(names);
  const own: string[] = [], others: string[] = [];
  let hasExplicitOwn = false;
  for (const part of clauses) {
    const text = normalizeForIndex(part);
    if (ownNames.some(name => text.includes(name))) {
      hasExplicitOwn = true;
      own.push(part);
    } else if (otherNames.some(name => text.includes(name))) {
      others.push(part);
    } else {
      own.push(part);
    }
  }
  if (!hasExplicitOwn || !others.length) return event;

  const atom = own.join('；');
  if (!event.verbatimQuotes.length) return { ...event, atom };
  const ownTerms = distinctiveTerms(strip(atom)), otherTerms = distinctiveTerms(strip(others.join('；')));
  const verbatimQuotes = event.verbatimQuotes.filter(quote => {
    const text = normalizeForIndex(quote);
    if (ownNames.some(name => text.includes(name))) return true;
    const quoteTerms = distinctiveTerms(strip(quote));
    return overlap(quoteTerms, otherTerms) <= overlap(quoteTerms, ownTerms);
  });
  return { ...event, atom, verbatimQuotes };
}

function referencesSecret(secret: EventNode, event: EventNode, graph: ProjectedGraph, background: ReturnType<typeof actorBackground>): boolean {
  const { familiar, strip } = background;
  // A narrative qualifier can describe a tentative guess, even when the extractor attached a quote.
  const tentative = uncertain.test(event.atom);
  const text = tentative ? event.atom : content(event);
  const normalized = normalize(text);
  for (const id of secret.targetIds) {
    const entity = graph.entities.get(id);
    if (entity?.kind !== 'item' || familiar.has(id)) continue;
    if ([entity.name, ...entity.aliases].some(name => {
      const phrase = normalize(name);
      return phrase.length >= 3 && normalized.includes(phrase) && (event.targetIds.includes(id) || phrase.length >= 4);
    })) return true;
  }
  const stripped = strip(text), normalizedText = normalize(stripped);
  const source = new Set<string>();
  for (const [index, phrase] of [secret.atom, ...secret.verbatimQuotes].entries()) {
    const clean = strip(phrase), cleanNormalized = normalize(clean), tokens = distinctiveTerms(clean);
    if (Array.from(cleanNormalized).length < 5) continue;
    // An exact quoted code may have only one distinctive term. Never pool such weak fragments.
    if (tokens.size < (index === 0 ? 2 : 1)) continue;
    if (normalizedText.includes(cleanNormalized)) return true;
    if (tokens.size >= 2) for (const token of tokens) source.add(token);
  }
  if (tentative) return false;
  const hits = overlap(source, distinctiveTerms(stripped));
  if (/[?？]/.test(text) && hits < 5) return false;
  return hits >= 3 && (hits >= 5 || hits >= source.size * 0.45);
}

function sameDescription(a: string, b: string): boolean {
  if (!a.trim() || !b.trim()) return false;
  if (normalize(a) === normalize(b)) return true;
  const left = terms(a), right = terms(b), common = overlap(left, right);
  return common >= 3 && 2 * common >= 0.8 * (left.size + right.size);
}

type Finding = Pick<ContinuityAlert, 'kind' | 'severity' | 'title' | 'summary' | 'evidence' |
  'involvedEntityIds' | 'relatedEventIds' | 'relatedEdgeIds' | 'relatedCovenantId'>;

export function auditFloorContinuity(input: ContinuityAuditInput): ContinuityAlert[] {
  const { delta, preFloorGraph: pre, postFloorGraph: post, covenants } = input;
  const { floorId, swipeId } = delta;
  const sourcePath: SimulationSource[] = (input.sourcePath ?? post.activeFloorSwipes)
    .filter(source => source.floorId < floorId).sort((a, b) => a.floorId - b.floorId).map((source: SimulationSource) => {
      const proseHash = source.proseHash ?? post.floorProseHashes?.get(source.floorId) ?? pre.floorProseHashes?.get(source.floorId);
      return { ...source, ...(proseHash ? { proseHash } : {}) };
    });
  sourcePath.push({ floorId, swipeId, proseHash: delta.proseHash });
  const alerts = new Map<string, ContinuityAlert>();
  const emit = (key: string[], finding: Finding) => {
    const id = `${finding.kind}::${floorId}::${swipeId}::${hashJson(key)}`;
    if (!alerts.has(id)) alerts.set(id, {
      ...finding, id, floorId, swipeId, resolution: 'open', createdAt: input.now ?? delta.extractedAt, sourcePath,
    });
  };
  const name = (id: string) => post.entities.get(id)?.name ?? pre.entities.get(id)?.name ?? id;
  const invalidated = new Set(delta.invalidateEdgeIds.map(item => item.edgeId));
  const active = (edge: GraphEdge) => edge.invalidAtFloor === undefined && edge.validFromFloor <= floorId && edge.sourceFloor <= floorId;
  const newEdges = delta.upsertEdges.filter(edge => active(edge) && !invalidated.has(edge.id));
  const priorRestrictions = new Map<string, GraphEdge[]>();
  const known = new Map<string, Set<string>>();
  const addKnowledge = (edge: GraphEdge) => {
    const events = known.get(edge.fromId) ?? new Set<string>();
    events.add(edge.toId);
    known.set(edge.fromId, events);
  };
  for (const edge of pre.edges.values()) {
    if (!active(edge)) continue;
    if (edge.kind === 'KNOWS') addKnowledge(edge);
    else if (['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'].includes(edge.kind)) {
      const restrictions = priorRestrictions.get(edge.toId) ?? [];
      restrictions.push(edge);
      priorRestrictions.set(edge.toId, restrictions);
    }
  }
  for (const edge of newEdges) if (edge.kind === 'KNOWS') addKnowledge(edge);

  const backgrounds = new Map<string, ReturnType<typeof actorBackground>>();
  for (const [secretId, restrictions] of priorRestrictions) {
    const secret = pre.events.get(secretId);
    if (!secret) continue;
    for (const event of delta.upsertEvents) {
      if (event.id === secretId) continue;
      for (const actor of event.actorIds) {
        if (known.get(actor)?.has(secretId)) continue;
        const evidence = restrictions.filter(edge => restricts(edge, actor, secret));
        if (!evidence.length) continue;
        const background = backgrounds.get(actor) ?? actorBackground(pre, actor, priorRestrictions, floorId);
        backgrounds.set(actor, background);
        const scoped = actorEvent(event, actor, post, background.strip);
        if (!referencesSecret(secret, scoped, pre, background)) continue;
        const transition = delta.upsertEvents.some(other => {
          const attributed = other === event ? scoped
            : other.actorIds.includes(actor) ? actorEvent(other, actor, post, background.strip) : other;
          const text = content(attributed);
          if (uncertain.test(text) || /[?？]/.test(text)) return false;
          const recipient = (other.targetIds.includes(actor) || (!other.actorIds.includes(actor) && text.includes(name(actor)))) && disclosed.test(text);
          const witness = other.actorIds.includes(actor) && witnessed.test(text);
          return (recipient || witness) && (other.targetIds.includes(secretId) || referencesSecret(secret, attributed, pre, background));
        });
        if (!transition) emit([actor, secretId, event.id], {
          kind: 'epistemic_leak', severity: 'high', title: '角色可能越权知情',
          summary: `${name(actor)}直接引用了尚未获知或曾误信的内容，本楼未见知情过渡。`,
          evidence: `${content(secret)} → ${content(scoped)}`, involvedEntityIds: [actor],
          relatedEventIds: [secretId, event.id], relatedEdgeIds: evidence.map(edge => edge.id),
        });
      }
    }
  }

  const additions = newEdges.filter(edge => {
    const old = pre.edges.get(edge.id);
    return !old || !active(old) || old.kind !== edge.kind || old.fromId !== edge.fromId || old.toId !== edge.toId || old.label !== edge.label;
  });
  for (const edge of additions) {
    if (edge.kind !== 'CONTRADICTS') continue;
    const fact = pre.events.get(edge.toId);
    if (fact?.modality !== 'FACT') continue;
    const challenger = post.events.get(edge.fromId);
    if (challenger?.modality !== 'FACT' || challenger.floorId !== floorId) continue;
    emit(['fact', edge.id, fact.id], {
      kind: 'canon_contradiction', severity: fact.locked ? 'high' : 'medium', title: '既成事实被反驳',
      summary: `本楼出现与${fact.locked ? '锁定' : '已有'}事实相矛盾的叙述。`, evidence: `${fact.atom} → ${challenger?.atom || edge.label}`,
      involvedEntityIds: [...new Set([...fact.actorIds, ...(challenger?.actorIds ?? [])])],
      relatedEventIds: [fact.id, edge.fromId], relatedEdgeIds: [edge.id],
    });
  }
  const states = additions.filter(edge => edge.kind === 'STATE');
  if (states.length) {
    const prior = buildStateSlotIndex(pre);
    // Index only this floor so inferred supersession cannot hide the previous active slot.
    const added = buildStateSlotIndex({ ...post, edges: new Map(states.map(edge => [edge.id, edge])) });
    for (const subject of new Set(states.flatMap(edge => [edge.fromId, edge.toId]))) {
      for (const next of added.getStateHistory(subject)) {
        for (const old of prior.getCurrentStates(subject, next.slotPredicate)) {
          if (old.scope !== next.scope || invalidated.has(old.edge.id)) continue;
          const lifeConflict = next.slotPredicate === 'life' && /死亡|已死|dead/i.test([old.edge.label, name(old.valueId)].join(' '))
            && /存活|活着|alive/i.test([next.edge.label, name(next.valueId)].join(' '))
            && !delta.upsertEvents.some(event => event.modality === 'FACT' && [...event.actorIds, ...event.targetIds].includes(subject)
              && /复活|起死回生|死而复生|死而复活|resurrect|revived/i.test(content(event)));
          if (!old.edge.locked && !lifeConflict) continue;
          if (old.valueId === next.valueId && !lifeConflict) continue;
          emit(['state', old.edge.id, next.edge.id], {
            kind: 'canon_contradiction', severity: 'high',
            title: '同一状态出现互斥值', summary: `${name(subject)}的旧状态未失效，本楼又出现冲突状态。`,
            evidence: `${old.edge.label} ${name(old.valueId)} → ${next.edge.label} ${name(next.valueId)}`,
            involvedEntityIds: [...new Set([subject, old.valueId, next.valueId])], relatedEventIds: [], relatedEdgeIds: [old.edge.id, next.edge.id],
          });
        }
      }
    }
  }

  const updates = delta.covenantUpdates ?? [];
  // The supplied covenant projection already includes this floor. Recover overwritten knowledge
  // only when a response and a knowledge change share a floor, then replay in extraction order.
  const preSource = getProjectionSource(pre);
  const priorRecords = input.priorCovenants?.covenants ?? (preSource && updates.some(update => update.outcome === 'answered' || update.outcome === 'intercepted')
    && updates.some(update => update.newKnowledgeStatus || update.outcome === 'learned' || update.outcome === 'revoked')
    ? projectCovenants({ graph: pre, deltas: preSource.deltas, manualOverrides: covenants.manualOverrides }).covenants : undefined);
  const informed = new Map<string, Map<string, CovenantParticipantKnowledge>>();
  const missed = (record: CovenantRecord, evidence: string, actorId?: string) => emit(['missed', record.id], {
    kind: 'covenant_missed', severity: 'medium', title: '默契未获回应', summary: `「${record.title}」被错过或明确拒绝。`,
    evidence, involvedEntityIds: actorId ? [actorId] : record.initiatorIds, relatedEventIds: record.sourceEventIds, relatedCovenantId: record.id,
  });
  for (const update of updates) {
    const record = covenants.covenants.get(update.covenantId);
    const evidence = update.evidenceEventId ? post.events.get(update.evidenceEventId) : undefined;
    if (!record || (update.evidenceEventId && (!evidence || evidence.floorId > floorId))) continue;
    const actor = update.responderId?.trim() || update.actorId?.trim();
    if (update.outcome === 'missed' || update.outcome === 'refused') missed(record, update.detail || record.signal, actor);
    if (!actor) continue;
    const roster = informed.get(record.id) ?? new Map<string, CovenantParticipantKnowledge>();
    informed.set(record.id, roster);
    const prior = roster.get(actor) ?? priorRecords?.get(record.id)?.participants.find(person => person.entityId === actor)
      ?? record.participants.find(person => person.entityId === actor && (person.acquiredAtFloor < floorId || person.status === 'originator'));
    const authorized = prior ? prior.status === 'originator' || prior.status === 'learned'
      : record.sourceEventIds.some(id => known.get(actor)?.has(id));
    if ((update.outcome === 'answered' || update.outcome === 'intercepted') && !authorized) {
      emit(['breach', record.id, actor], {
        kind: 'covenant_breach', severity: 'high', title: '默契回应缺少知情依据',
        summary: `${name(actor)}回应了「${record.title}」，但没有缔结或习得记录。`, evidence: update.detail || update.signalText || record.signal,
        involvedEntityIds: [actor], relatedEventIds: [...record.sourceEventIds, ...(update.evidenceEventId ? [update.evidenceEventId] : [])],
        relatedCovenantId: record.id,
      });
      continue;
    }
    const status = update.newKnowledgeStatus ?? (update.outcome === 'learned' || update.outcome === 'revoked' ? update.outcome : undefined);
    if ((update.outcome === 'learned' || status === 'learned') && !canRelearnCovenant(prior, evidence)) continue;
    if (status) roster.set(actor, { entityId: actor, status, acquiredAtFloor: floorId });
  }
  for (const record of covenants.covenants.values()) {
    const entry = record.history.find(item => item.floorId === floorId && item.swipeId === swipeId && (item.outcome === 'missed' || item.outcome === 'refused'));
    if (entry) missed(record, entry.note || record.signal, entry.responderId ?? entry.actorId);
  }

  const reopened = delta.upsertEvents.filter(event => event.openLoop?.status === 'open' && !delta.resolveLoopIds.some(patch => patch.eventId === event.id));
  if (reopened.length) {
    const resolved = [...pre.events.values()].filter(event => event.openLoop?.status === 'resolved');
    for (const event of reopened) {
      const loop = event.openLoop!;
      const previous = resolved.find(item => item.openLoop!.id === loop.id) ??
        resolved.find(item => sameDescription(item.openLoop!.description, loop.description));
      if (previous) emit(['loop', previous.id, event.id], {
        kind: 'timeline_paradox', severity: 'medium', title: '已结案伏笔重新开启',
        summary: '本楼重新声明了已结案的伏笔。', evidence: `${previous.openLoop!.description} → ${loop.description}`,
        involvedEntityIds: [...new Set([...previous.actorIds, ...event.actorIds])], relatedEventIds: [...new Set([previous.id, event.id])],
      });
    }
  }
  const mark = normalizeFloorTimeMark(delta.timeMark);
  const key = `${floorId}:${swipeId}`;
  const override = input.manualFloorTimeMark !== undefined ? input.manualFloorTimeMark
    : Object.hasOwn(post.manualOverrides.floorTimeMarks ?? {}, key) ? post.manualOverrides.floorTimeMarks![key]
    : pre.manualOverrides.floorTimeMarks?.[key];
  const lockedMark = normalizeFloorTimeMark(override);
  if (mark && (override === null || (lockedMark && (Object.keys(lockedMark) as (keyof FloorTimeMark)[])
    .some(field => lockedMark[field] !== mark[field])))) {
    const previous = JSON.stringify(lockedMark ?? null), next = JSON.stringify(mark);
    emit(['time', previous, next], {
      kind: 'timeline_paradox', severity: 'high', title: '人工时间锁冲突', summary: '本楼重新抽取的时间标记与人工设置冲突。',
      evidence: `${previous} → ${next}`, involvedEntityIds: [], relatedEventIds: [],
    });
  } else if (mark?.anchor && override === undefined) {
    const previousClock = [...(pre.timeline?.floorClocks.values() ?? [])].at(-1);
    const anchor = pre.timeline?.milestones.filter(clock => clock.overridden && clock.anchor && (clock.floorId === floorId
      || (!mark.jump && !mark.days && clock.phase === previousClock?.phase && clock.day === previousClock.day))).at(-1);
    const locked = anchor?.anchor;
    if (locked && mark.anchor !== locked) emit(['anchor', locked, mark.anchor], {
      kind: 'timeline_paradox', severity: 'high', title: '时间锚点冲突', summary: '本楼的时间标记与人工锁定的锚点冲突。',
      evidence: `${locked} → ${mark.anchor}`, involvedEntityIds: [], relatedEventIds: [],
    });
  }
  return [...alerts.values()];
}

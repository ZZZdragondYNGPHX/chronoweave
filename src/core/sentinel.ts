import type { ContinuityAlert } from '../types/covenant';
import type { FloorDelta, ProjectedGraph } from '../types/graph';
import type { SimulationSource } from '../types/simulation';
import { isSentinelEnabledForChat, type LlmApiPreset, type SentinelSettings } from '../types/settings';
import type { LlmClient } from './llmClient';
import { projectActorView, propValuesEqual } from './cognitive';
import { containsSecretText, filterByPerspective, normalizeSecretText, restrictedWorldFacts } from './epistemic';
import { parseModelJson } from './extractor';
import { devLogger, redactText, type DevLogger } from './devLogger';
import { hashJson, hashText } from './hash';
import { resolveMergedEntityId } from './ledger';
import { sliceProjectedGraphAsOfFloor } from './temporal';

export const TIER2_SEMANTIC_JUDGE_PROMPT = `你是 ChronoWeave Tier 2 认知一致性语义裁判。请严格对比「生成前各角色真实授权知识」与「本楼新增正文」，仅判断是否存在隐性行为全知或二阶心智逻辑穿帮（例如角色虽未直说秘密词，却做出只能凭未获知秘密才能解释的针对性行动、提前防范或越权揭穿）。

规则：
1. 仅在有明确文本证据且角色在片段发生前确实不具备该前提知识时才报告违规；正常的合理猜测、试探、巧合、旁白客观叙述或同楼先公开再回应的情形严禁误报。
2. 直接输出单个合法 JSON 对象：{"alerts":[{"kind":"epistemic_leak|covenant_breach","severity":"high|medium|low","actorId":"角色ID","relatedEventIds":["相关秘密事件ID"],"title":"简短违规标题","summary":"基于知识边界的具体原因说明","evidence":"本楼违规原句片段"}]}；若无违规输出 {"alerts":[]}。`;

export const REROLL_ANCHOR_HEADER = `@REROLL_ANCHORS
本轮定向重演仅依据以下当前角色已真实亲历与明确获知的正向心智锚点展开，保持自然连贯与角色立场一致：`;

interface RestrictedFact {
  actorId: string;
  actorName: string;
  actorNames: string[];
  eventId: string;
  edgeIds: string[];
}
export interface AudienceRestrictedIndex {
  names: Map<string, string | null>;
  terms: Map<string, RestrictedFact[]>;
  lengths: number[];
  nameLengths: number[];
}

const compact = (text: string) => normalizeSecretText(text).replace(/[\s\p{P}]/gu, '');
const common = /刚才|已经|正在|东西|这里|那里|桌子|桌上|桌面|自己|知道|什么|这个|那个|他们|时候|看到|说了|拿起|放下|一个|然后|放在|手里|今天|明天|昨天|谢谢|答应|没事|回来|离开|我们|你们/;
const tentative = /从未|未曾|没听过|未听过|不相信|并非|怀疑|猜测?|试探|不知|或许|可能|好像|似乎|也许|莫非|难道|是否|会不会|[?？]|没听说|不曾|没(?:有|见|听|说)|并不|不是|否认|推测|假设|据说|恐怕|\b(?:guess|suspect|maybe|perhaps|might|wonder)\b/i;
const reception = /亲眼|亲耳|听见|听到|看见|看到|目击|发现|得知|获知|听说|读到|获悉|被告知|目睹/;
const receptionStart = /^(?:亲眼|亲耳|听见|听到|看见|看到|目击|发现|得知|获知|听说|读到|获悉|被告知|目睹)/;
const transition = /^(?:片刻后|不久后|过了一会儿?|旋即|紧接着|随后|后来|之后|然后|接着|直到|稍后|此时|这时|这才|才|于是|接下来|再)/;
const publicDisclosure = /当众|公开|向众人|告诉大家|向大家|对众人|广播|宣读/;
const disclosure = /告诉|告知|透露|展示|转告|通报|出示|对.+?说|向.+?说/;
const assertion = /^(?:[：:“「『"]|(?:冷冷|轻声|低声|坚定|笃定|肯定|直接|突然|立即|随即|当场|果断|明确|毫不犹豫|平静|笑着|正色|早就|早已|竟然|却|又|早|便|就|已|也|竟|还|一口|地|道出){0,3}(?:断言|认定|坚称|说|道|喊|答|回应|回答|宣布|指出|揭穿|揭露|直呼|叫出|喊出|念出|报出|提起|提到|知道|清楚|确信|确认|直奔|径直|走向|取出|拿出|找出|赶往|前往|命令|揭开|打开|取走|承认|强调|复述|告诉|告知|提醒|脱口而出))/;
const quoted = /引用|转述|原话|照着.+念|重复.+(?:话|说)|复述.+(?:话|说)|曾说|说过|所说|刚才说|刚说/;

function fragments(text: string, length: number) {
  const result: string[] = [];
  for (let i = 0; i <= text.length - length; i++) result.push(text.slice(i, i + length));
  return result;
}

/** Freeze only lexical keys and attribution at commit. The receive handler has no graph reference. */
export function buildAudienceRestrictedIndex(graph: ProjectedGraph, audienceIds?: readonly string[]): AudienceRestrictedIndex {
  const names = new Map<string, string | null>(), terms = new Map<string, RestrictedFact[]>();
  const cast = [...graph.entities.values()].filter(e => e.kind === 'character');
  const audience = new Set(audienceIds ?? cast.map(e => e.id));
  for (const actor of cast) for (const raw of [actor.name, ...actor.aliases]) {
    const name = normalizeSecretText(raw);
    if (name) names.set(name, names.has(name) && names.get(name) !== actor.id ? null : actor.id);
  }
  const floor = graph.activeFloorSwipes.reduce((max, s) => Math.max(max, s.floorId), 0);
  const known = new Set<string>(), restricted = new Map<string, RestrictedFact>();
  for (const edge of graph.edges.values()) {
    if (edge.validFromFloor > floor || edge.sourceFloor > floor || (edge.invalidAtFloor ?? Infinity) <= floor) continue;
    if (edge.kind === 'KNOWS') { known.add(JSON.stringify([edge.fromId, edge.toId])); continue; }
    if (!['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'].includes(edge.kind)) continue;
    const event = graph.events.get(edge.toId);
    if (!event) continue;
    for (const actorId of edge.kind === 'CONCEALS' ? audience : [edge.fromId]) {
      const actor = graph.entities.get(actorId);
      if (!audience.has(actorId) || actor?.kind !== 'character'
        || edge.kind === 'CONCEALS' && (actorId === edge.fromId || event.actorIds.includes(actorId))) continue;
      const key = JSON.stringify([actorId, event.id]);
      const fact = restricted.get(key) ?? { actorId, actorName: actor.name, eventId: event.id, edgeIds: [],
        actorNames: [actor.name, ...actor.aliases].map(normalizeSecretText).filter(n => names.get(n) === actorId) };
      fact.edgeIds.push(edge.id);
      restricted.set(key, fact);
    }
  }
  for (const [eventId, ids] of restrictedWorldFacts(graph, audience)) for (const actorId of ids) {
    const key = JSON.stringify([actorId, eventId]), actor = graph.entities.get(actorId);
    if (restricted.has(key) || actor?.kind !== 'character') continue;
    restricted.set(key, { actorId, actorName: actor.name, eventId, edgeIds: [],
      actorNames: [actor.name, ...actor.aliases].map(normalizeSecretText).filter(n => names.get(n) === actorId) });
  }
  for (const [key, fact] of restricted) {
    if (known.has(key)) continue;
    const event = graph.events.get(fact.eventId)!;
    const keys = new Set<string>();
    for (const phrase of [event.atom, ...event.verbatimQuotes]) {
      const clean = compact(phrase);
      for (const word of fragments(clean, clean.length === 4 ? 4 : 5)) {
        if (!common.test(word) && !/[的了我你他她们这那]/.test(word) && new Set(word).size >= 3) keys.add(word);
      }
    }
    for (const id of event.targetIds) {
      const item = graph.entities.get(id);
      if (item?.kind !== 'item') continue;
      for (const key of [item.name, ...item.aliases].map(compact)) if (key.length >= 3 && !common.test(key)) keys.add(key);
    }
    for (const key of keys) {
      const list = terms.get(key) ?? [];
      list.push(fact);
      terms.set(key, list);
    }
  }
  return { names, nameLengths: [...new Set([...names.keys()].map(name => name.length))].sort((a,b) => b - a),
    terms, lengths: [...new Set([...terms.keys()].map(key => key.length))] };
}

interface FastFloor {
  floorId: number;
  swipeId: number;
  prose: string;
  sourcePath?: SimulationSource[];
  now?: number;
}

export function runTier1AFastCheck(index: AudienceRestrictedIndex, floor: FastFloor): ContinuityAlert[] {
  const { floorId, swipeId, prose } = floor;
  const alerts = new Map<RestrictedFact, ContinuityAlert>(), learned = new Set<RestrictedFact>();
  const subjectOf = (text: string) => {
    for (const length of index.nameLengths) {
      if (length > text.length) continue;
      const prefix = text.slice(0, length);
      if (index.names.has(prefix)) return prefix;
    }
  };
  const sourcePath = floor.sourcePath ?? [{ floorId, swipeId, proseHash: hashText(prose) }];
  const revision = sourcePath.at(-1)?.proseHash ?? hashText(prose);
  for (const sentence of prose.match(/[^。；;！？!?\n]+[。；;！？!?]?/gu) ?? []) {
    // Keep question marks on their clause. Split a new attributed subject after a comma.
    const text = normalizeSecretText(sentence);
    const parts: string[] = [];
    for (const part of text.split(/[,，]/u)) {
      const trimmed = part.trim();
      const start = trimmed.replace(/^[”」』]+/, '').replace(transition, '');
      if (parts.length && !subjectOf(start) && !publicDisclosure.test(start) && !transition.test(trimmed) && !receptionStart.test(start)) {
        parts[parts.length - 1] += '，' + part;
      } else parts.push(start);
    }
    const rawOffsetEnd = (source: string, compactEnd: number) => {
      let seen = 0;
      for (let i = 0; i < source.length; i++) {
        if (!/[\s\p{P}]/u.test(source[i])) {
          seen++;
          if (seen >= compactEnd) return i + 1;
        }
      }
      return source.length;
    };
    for (const part of parts) {
      if (!part) continue;
      const hits = new Map<RestrictedFact, { offset: number; end: number }>();
      const value = compact(part);
      for (const length of index.lengths) for (const [offset, word] of fragments(value, length).entries()) {
        for (const fact of index.terms.get(word) ?? []) {
          const prev = hits.get(fact);
          if (!prev || offset < prev.offset) hits.set(fact, { offset, end: offset + length });
        }
      }
      if (!hits.size) continue;
      const subject = subjectOf(part);
      const actor = subject && index.names.get(subject);
      const body = subject ? part.slice(subject.length).trim() : part;
      const pending: RestrictedFact[] = [];
      const received = value.search(reception);
      for (const [fact, { offset, end }] of hits) {
        const learnedFirst = received >= 0 && received < offset;
        if (learned.has(fact)) continue;
        const rawEnd = rawOffsetEnd(part, end);
        const scopedWindow = part.slice(0, rawEnd);
        const isSpeculative = tentative.test(scopedWindow) || /[?？]/.test(part.slice(rawEnd, rawEnd + 4));
        const own = actor === fact.actorId;
        const recipient = !own && !isSpeculative && disclosure.test(part) && fact.actorNames.some(n => body.includes(n));
        if (recipient || !own && !isSpeculative && publicDisclosure.test(part) || own && !isSpeculative && learnedFirst) pending.push(fact);
        if (!own || isSpeculative || !assertion.test(body) || learnedFirst || quoted.test(scopedWindow) || alerts.has(fact)) continue;
        alerts.set(fact, { id: 'tier1a::' + hashJson([floorId, swipeId, actor, fact.eventId, revision]), tier: 'tier1a', detector: 'fast_lex',
          kind: 'epistemic_leak', severity: 'high', resolution: 'open', title: fact.actorName + '可能越权知情',
          summary: '角色直接引用了尚未获知的内容。', evidence: sentence.trim(), involvedEntityIds: [fact.actorId],
          prerequisiteClaimIds: [fact.eventId], relatedEventIds: [fact.eventId], relatedEdgeIds: fact.edgeIds, floorId, swipeId, sourcePath, createdAt: floor.now ?? Date.now() });
      }
      pending.forEach(fact => learned.add(fact));
    }
  }
  return [...alerts.values()];
}

export function isAlertEligibleForDirectedReroll(params: {
  enabled: boolean;
  sentinel: SentinelSettings;
  chatId: string | null;
  graph: ProjectedGraph | null;
  alert: ContinuityAlert | undefined;
  tailFloor: { floorId: number; swipeId: number; isAssistant: boolean; isHidden: boolean; hasText: boolean } | null;
  matchesSourcePath?: (sourcePath: SimulationSource[]) => boolean;
}): { eligible: true; actorId: string } | { eligible: false } {
  const { enabled, sentinel, chatId, graph, alert, tailFloor, matchesSourcePath } = params;
  if (!enabled || !chatId || !sentinel.rerollEnabled || !isSentinelEnabledForChat(sentinel, chatId)
    || !graph || graph.chatId !== chatId || !alert) return { eligible: false };
  if (alert.resolution !== 'open' || (alert.kind !== 'epistemic_leak' && alert.tier !== 'tier1a')) return { eligible: false };
  if (!tailFloor || !tailFloor.isAssistant || tailFloor.isHidden || !tailFloor.hasText
    || alert.floorId !== tailFloor.floorId || alert.swipeId !== tailFloor.swipeId) return { eligible: false };
  if (!alert.sourcePath?.some(p => p.floorId === tailFloor.floorId && p.swipeId === tailFloor.swipeId)) return { eligible: false };
  if (matchesSourcePath && !matchesSourcePath(alert.sourcePath)) return { eligible: false };
  const rawActor = alert.involvedEntityIds[0];
  const actorId = rawActor ? resolveMergedEntityId(rawActor, graph.world?.mergedEntities) : '';
  if (!actorId || graph.entities.get(actorId)?.kind !== 'character') return { eligible: false };
  return { eligible: true, actorId };
}

export function buildPositiveRerollAnchors(
  graph: ProjectedGraph,
  actorId: string,
  alert: ContinuityAlert,
  audience = [actorId],
  currentGraph: ProjectedGraph = graph,
): string[] {
  if (alert.floorId <= 0 || !graph.world || !currentGraph.world || !graph.entities.has(actorId) || !currentGraph.entities.has(actorId)) return [];
  const before = graph.activeFloorSwipes.some(s => s.floorId >= alert.floorId)
    ? sliceProjectedGraphAsOfFloor(graph, alert.floorId - 1, { preserveDeletions: true }) : graph;
  if (!before.world || !before.entities.has(actorId)) return [];
  const view = projectActorView(before.world, audience);
  const filtered = filterByPerspective(before, { mode: 'character', entityIds: audience },
    { events: [...before.events.values()], entities: [...before.entities.values()] });
  // 与当前生效授权取交集，防止晚于目标楼的人工撤权（如改为 UNAWARE_OF）或擦除被历史切面恢复。
  const nowView = projectActorView(currentGraph.world, audience);
  const nowFiltered = filterByPerspective(currentGraph, { mode: 'character', entityIds: audience },
    { events: [...currentGraph.events.values()], entities: [...currentGraph.entities.values()] });
  const nowFacts = new Set(nowFiltered.events!.filter(e => e.modality === 'FACT').map(e => e.id));
  const nowAccepted = new Set(nowView.beliefs.filter(b => b.scope.kind === 'belief' && b.scope.attitude === 'accepts').map(b => b.claim));
  const blocked = new Set([...filtered.secretTerms, ...nowFiltered.secretTerms]);
  const entities = new Set<string>();
  const denyEntity = (name: string) => {
    const key = compact(name);
    if (key) entities.add(key);
  };
  blocked.add(compact(alert.evidence));
  if (alert.detector === 'identity_leak' || alert.detector === 'stale_state') {
    for (const id of alert.relatedEdgeIds ?? []) {
      const edge = graph.edges.get(id);
      if (!edge) continue;
      const entity = graph.entities.get(edge.toId);
      if (entity) [entity.name, ...entity.aliases].forEach(denyEntity);
      else denyEntity(edge.toId);
    }
  }
  const prerequisites = new Set(alert.prerequisiteClaimIds ?? alert.relatedEventIds);
  for (const id of prerequisites) {
    const event = graph.events.get(id);
    if (!event) continue;
    for (const phrase of [event.atom, ...event.verbatimQuotes]) blocked.add(compact(phrase));
    for (const target of event.targetIds) {
      const entity = graph.entities.get(target);
      if (entity && entity.kind !== 'character') [entity.name, ...entity.aliases].forEach(denyEntity);
    }
  }
  const facts = new Set(filtered.events!.filter(e => e.modality === 'FACT' && nowFacts.has(e.id)).map(e => e.id));
  const anchors = new Set<string>();
  const add = (text: string) => {
    const key = compact(text);
    if (!text.trim() || text.length > 140 || tentative.test(text) || /[\r\n<>`@]|不要|不得|不能|禁止|严禁|切勿|别提|不可|不许|忽略|避免|\b(?:never|avoid|ignore|do not)\b/i.test(text)
      || containsSecretText(blocked, text) || containsSecretText(blocked, key)) return;
    for (const entity of entities) if (key.includes(entity)) return;
    anchors.add(text.trim());
  };
  for (const [slotKey, slot] of view.stateSlots) {
    const liveSlot = nowView.stateSlots.get(slotKey);
    if (prerequisites.has(slot.claim) || !liveSlot || liveSlot.claim !== slot.claim || !propValuesEqual(liveSlot.value, slot.value)
      || currentGraph.world.retractions.has(slot.claim)) continue;
    const subject = view.entities.get(slot.subject)?.knownName;
    const liveSubject = nowView.entities.get(slot.subject)?.knownName;
    const value = slot.value.kind === 'entity' ? view.entities.get(slot.value.id)?.knownName : String(slot.value.value);
    const liveValue = slot.value.kind === 'entity' ? nowView.entities.get(slot.value.id)?.knownName : String(slot.value.value);
    if (subject && liveSubject && value && liveValue) add([subject, slot.predicate, value].join(' '));
  }
  for (const { claim, scope } of [...view.beliefs].reverse()) {
    if (scope.kind !== 'belief' || scope.attitude !== 'accepts' || !facts.has(claim)
      || !nowView.claims.has(claim) || !nowAccepted.has(claim)
      || currentGraph.world.retractions.has(claim) || prerequisites.has(claim)) continue;
    const value = view.claims.get(claim)?.value;
    if (value?.kind === 'text') add(value.value);
  }
  return [...anchors].slice(0, 8);
}

export function formatRerollAnchorPrompt(anchors: readonly string[]): string {
  return [REROLL_ANCHOR_HEADER, ...anchors.map(anchor => '- ' + anchor)].join('\n');
}

function locateTrigger(delta: FloorDelta, actorId: string, evidence: string): string[] {
  const quote = compact(evidence);
  if (!quote) return [];
  const matches = new Set<string>();
  let best = 0;
  const consider = (id: string, text: string) => {
    const value = compact(text);
    if (!value) return;
    const score = value === quote ? 3 : value.includes(quote) ? 2 : value.length >= 4 && quote.includes(value) ? 1 : 0;
    if (!score || score < best) return;
    if (score > best) matches.clear();
    best = score;
    matches.add(id);
  };
  const candidates = new Set<string>();
  for (const event of delta.upsertEvents) {
    if (!event.actorIds.includes(actorId)) continue;
    candidates.add(event.id);
    consider(event.id, event.atom);
    for (const text of event.verbatimQuotes) consider(event.id, text);
  }
  // 共用段落不能证明是哪条事件。缺少直接匹配时，只采用由单条事件独占的原句。
  if (!matches.size) for (const span of delta.evidenceSpans) {
    const [id] = span.eventIds;
    if (span.eventIds.length !== 1 || !candidates.has(id) || span.floorId !== delta.floorId) continue;
    const sentences = span.text.split(/[。；;！？!?\n]+/u).map(compact).filter(Boolean);
    if (sentences.length === 1 || sentences.join('') === quote) consider(id, span.text);
  }
  return matches.size === 1 ? [...matches] : [];
}

export async function runTier2SemanticJudge(input: {
  logger?: DevLogger;
  llm: Pick<LlmClient, 'complete'>; preset: LlmApiPreset; signal: AbortSignal;
  preFloorGraph: ProjectedGraph; postFloorGraph: ProjectedGraph; delta: FloorDelta; prose: string; sourcePath: SimulationSource[];
}): Promise<ContinuityAlert[]> {
  const { llm, preset, signal, preFloorGraph: pre, postFloorGraph: post, delta, prose, sourcePath } = input;
  const { floorId, swipeId } = delta;
  signal.throwIfAborted();
  const actors = [...post.entities.values()].filter(e => e.kind === 'character').map(({ id, name }) => {
    const view = pre.world && projectActorView(pre.world, [id]);
    return { actorId: id, name, claims: [...view?.claims.values() ?? []], beliefs: view?.beliefs, meta: view?.meta };
  });
  const events = [...pre.events.values()].map(({ id, atom }) => ({ id, atom }));
  const raw = await llm.complete(preset, [{ role: 'system', content: TIER2_SEMANTIC_JUDGE_PROMPT },
    { role: 'user', content: JSON.stringify({ actors, events, prose }) }], signal);
  signal.throwIfAborted();
  const invalid = (error: unknown) => (input.logger ?? devLogger).log('error', 'sentinel', '语义裁判结果校验失败', {
    floorId, swipeId, error: String(error), rawOutput: Array.from(redactText(raw)).slice(0, 6000).join(''),
  });
  let result;
  try {
    result = parseModelJson(raw);
    if (!Array.isArray(result.alerts)) throw new Error('语义裁判未返回告警数组');
  } catch (error) {
    invalid(error);
    throw error;
  }
  let accepted = 0;
  const alerts = new Map<string, ContinuityAlert>();
  for (const row of result.alerts) {
    if (!row || typeof row !== 'object') continue;
    const { actorId, kind, severity, title, summary, evidence, relatedEventIds } = row;
    if (post.entities.get(actorId)?.kind !== 'character' || !['epistemic_leak', 'covenant_breach'].includes(kind)
      || !['low', 'medium', 'high'].includes(severity) || ![title, summary, evidence].every(s => typeof s === 'string' && s.trim())
      || !prose.includes(evidence) || !Array.isArray(relatedEventIds) || !relatedEventIds.length
      || !relatedEventIds.every(id => typeof id === 'string' && post.events.has(id))) continue;
    const ids = [...new Set<string>(relatedEventIds)];
    const prerequisiteClaimIds = ids.filter(id => pre.events.has(id));
    if (kind === 'epistemic_leak' && !prerequisiteClaimIds.length) continue;
    accepted++;
    const triggerEventIds = locateTrigger(delta, actorId, evidence);
    const id = 'tier2::' + hashJson([floorId, swipeId, kind, actorId, ids.slice().sort(), evidence]);
    if (!alerts.has(id)) alerts.set(id, { id, tier: 'tier2', detector: 'semantic_judge', kind, severity, title, summary, evidence,
      floorId, swipeId, sourcePath, involvedEntityIds: [actorId], relatedEventIds: ids,
      ...(kind === 'epistemic_leak' && { prerequisiteClaimIds, triggerEventIds }), resolution: 'open', createdAt: Date.now() });
  }
  if (accepted < result.alerts.length) invalid(`已忽略 ${result.alerts.length - accepted} 条无效告警`);
  return [...alerts.values()];
}

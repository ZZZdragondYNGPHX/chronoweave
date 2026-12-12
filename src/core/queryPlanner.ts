import type { FloorDelta, ProjectedGraph } from '../types/graph';
import type { RecallIntent, RecallIntentKind, RecallIntentTimeConstraint, TruncationPlan } from '../types/recall';
import type { LlmApiPreset } from '../types/settings';
import { parseModelJson } from './extractor';
import { rankOpenLoops, selectEntityContext } from './contextSelector';
import { LlmClient } from './llmClient';
import { devLogger, type DevLogger } from './devLogger';
import { getOrBuildRetrievalIndex, type RetrievalIndex } from './retrievalIndex';
import { normalizeForIndex, tokenizeText } from './tokenizer';
import { collectDeletedEventFloors, isFloorDeltaValid } from './ledger';

const uniqueTexts = (texts: string[]) => [...new Set(texts.map(text => text.trim()).filter(Boolean))];

export function isShortContinueMessage(text: string): boolean {
  const compact = text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  return !compact || CONTINUE_DIRECTIVE_RE.test(compact) || SHORT_REPLY_RE.test(compact);
}

const CONTINUE_DIRECTIVE_RE = /^(继续|继续吧|接着|接着说|接着写|往下|往下写|往下说|下一步|然后呢|后来呢|接下来|接下来呢|继续推进|continue|next|goon|keepgoing|proceed)$/;
const SHORT_REPLY_RE = /^(嗯|嗯嗯|好|好的|好吧|好呀|行|行吧|可以|没问题|知道了|明白|收到|是的|走吧|ok|okay|yes|sure|alright)$/;
const LOW_INFO_EXACT_RE = /^(你好|您好|你好呀|嗨|哈喽|早安|早上好|午安|晚安|在吗|谢谢|谢谢啦|多谢|感谢|辛苦了|哈哈|哈哈哈|呵呵|嘿嘿|哇|哦|哦哦|随便聊聊|闲聊|hi|hello|hey|thanks|thankyou|haha|lol|hmm|no|goodmorning|goodnight)$/;
const LOW_INFO_CHITCHAT_RE = /^(?:(?:今天|最近|这)?天气(?:真|很|挺|还)?(?:不错|好|冷|热|糟糕)|(?:你好|您好|嗨|哈喽|早安|早上好|晚安|谢谢|多谢|辛苦了|哈哈|呵呵|随便聊聊)(?:呀|啊|呢|吧|啦|哦|喔)?)[！!~。,.，？?\s]*$/i;

const INTENT_TIE_PRIORITY: Record<RecallIntentKind, number> = {
  epistemic: 0,
  causal: 1,
  prospective: 2,
  history: 3,
  state: 4,
  overview: 5,
  fact: 6,
  continue: 7,
  low_info: 8,
  unknown: 9,
};

interface IntentRule {
  kind: Exclude<RecallIntentKind, 'continue' | 'low_info' | 'unknown'>;
  strong: RegExp;
  moderate?: RegExp;
}

const INTENT_RULES: readonly IntentRule[] = [
  {
    kind: 'epistemic',
    strong: /知不知道|是否知道|知道吗|是否知晓|知晓|知情|蒙在鼓里|误以为|误会|隐瞒|瞒着|泄密|露馅|谁知道|以为.{0,8}(?:是|已经|被|把|还)|在.{1,80}(?:眼里|看来|眼中)|从.{1,80}(?:视角|角度|立场)|以.{1,80}(?:视角|角度|立场)|站在.{1,80}(?:视角|角度|立场)|\b(?:know|knows|knew|aware|unaware|believe|believes|misbelieve|conceal|conceals|secret|perspective|pov)\b|\bfrom\b.{1,80}\b(?:perspectives?|povs?)\b/i,
    moderate: /知道|以为|相信|怀疑|秘密|真相|得知|听说|视角/,
  },
  {
    kind: 'causal',
    strong: /为什么|为何|怎么会|原因|缘由|起因|导致|引发|造成|后果|前因后果|来龙去脉|出于什么|什么动机|怎么引起|如何发生|\b(?:why|cause|caused|reason|because|consequence|resulted)\b/i,
    moderate: /因为|所以|动机|目的|引起|致使/,
  },
  {
    kind: 'prospective',
    strong: /约定|承诺|誓言|立誓|伏笔|悬念|期限|到期|未兑现|还没做|待办|触发条件|触发|信号|暗号|口令|信物|兑现|履行|赴约|倒计时|答应.{0,8}(?:事|吗|什么)|\b(?:promise|vow|oath|foreshadow|trigger|deadline|pending)\b/i,
    moderate: /答应|计划|打算|悬而未决/,
  },
  {
    kind: 'history',
    strong: /以前|曾经|当初|当年|最初|原本|早先|从前|过去|那时候|最早|往事|历史|起初|第一次|第\s*\d+\s*楼|\bf\d+\b|\b(?:before|previously|originally|earlier|used to|back then|history|as of)\b/i,
    moderate: /之前|那时|回忆|回顾|昔日|旧事/,
  },
  {
    kind: 'state',
    strong: /现在|目前|如今|当前|此刻|最新|在谁手里|谁拿着|归谁|落在谁|还拿着|在哪里|在哪儿|身处|位于|伤势|怎么样了|还好吗|活着|死了|还剩|持有|携带|立场|关系如何|还是不是|\b(?:currently|now|status|where is|holding|possess|alive|dead)\b/i,
    moderate: /状态|身上|还在|是否还/,
  },
  {
    kind: 'overview',
    strong: /总结|概括|回顾一下|梳理(?:一下|下)?(?:剧情|前情|经过|脉络|关系|线索|时间线)|目前为止|至今为止.{0,8}(?:发生|经过|总结|回顾|梳理)|整体脉络|主线脉络|前情提要|简要说明|都发生了什么|发生了哪些事|\b(?:overview|summary|summarize|recap|timeline|so far)\b/i,
    moderate: /整体|大纲|脉络|主线/,
  },
  {
    kind: 'fact',
    strong: /谁|什么|哪里|哪儿|哪个|哪封|哪把|哪件|几|多少|是否|有没有|原话|说过什么|怎么说|具体|细节|名字|叫什么|内容|拿走|藏在|给了谁|是不是|\b(?:who|what|which|when|where|did|quote|exact)\b/i,
    moderate: /[？?]|查找|提到|发生/,
  },
];

const POV_PREFIX_RE = /(?:(?:从|以|站在)\s*(?:所有|全部|这两[个人位]|这几[个人位])?|\b(?:from|(?<!\b(?:difference|gap|contrast|shift|change)\s+)in)\s+(?:(?:both|all|either|neither|the|just|only|my|your|his|her|its|our|their)\s+){0,3}(?:of\s+)?(?:(?:my|your|his|her|its|our|their)\s+)?)\s*$/i;
const GROUP_MODIFIERS = "(?:(?:(?:两|二|三|四|五|几|多|众|等)个?[人位]|俩人?|双方|彼此|他们|她们|的?各自|的?共同|一起|的?联合|['’‘＇]s?|both\\b|together\\b)\\s*){0,2}";
const POV_SUFFIX_RE = new RegExp(`^\\s*${GROUP_MODIFIERS}(?:的?\\s*(?:视角|角度|立场)|(?:['’‘＇]s?\\s*)?(?:perspectives?|povs?)\\b)`, 'i');
const EYES_PREFIX_RE = /(?:在)\s*$/;
const EYES_SUFFIX_RE = new RegExp(`^\\s*${GROUP_MODIFIERS}(?:的?\\s*(?:眼里|看来|心中|眼中))`, 'i');
const EPISTEMIC_SUBJECT_SUFFIX_RE = new RegExp(`^\\s*${GROUP_MODIFIERS}(?:还|究竟|到底|现在|目前|至今|是否|是不是)?\\s*(?:知不知道|是否知道|知道吗|是否知晓|知晓|知情|知道|不知道|不知情|以为|误以为|误会|相信|怀疑|隐瞒|瞒着|蒙在鼓里)`, 'i');
const DEICTIC_REF_RE = /(?:他们|她们|这个|那个|这些|那些|此事|那事|这次|那次|这件事|那件事|对方|前者|后者|上面|刚才|他|她|它)/u;

function resolveCanonicalEntityId(id: string, graph?: ProjectedGraph): string {
  if (!graph) return id;
  let current = id;
  const visited = new Set<string>();
  while (graph.manualOverrides.mergedEntities[current] && !visited.has(current)) {
    visited.add(current);
    current = graph.manualOverrides.mergedEntities[current];
  }
  return current;
}

function extractTimeConstraint(text: string, hasHistorySignal: boolean): RecallIntentTimeConstraint | undefined {
  const rangeMatch = text.match(/(?:第\s*)?(\d+)\s*楼\s*(?:到|至|-|~|—)\s*(?:第\s*)?(\d+)\s*楼/)
    ?? text.match(/\bf(\d+)\s*(?:到|至|-|~|—)\s*f(\d+)\b/i);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    return { fromFloor: Math.min(a, b), toFloor: Math.max(a, b), historical: true };
  }
  const beforeMatch = text.match(/(?:第\s*)?(\d+)\s*楼\s*(?:之前|以前|前)/)
    ?? text.match(/\bf(\d+)\s*(?:之前|以前|前)/i);
  if (beforeMatch) {
    const bound = Math.max(0, Number(beforeMatch[1]) - 1);
    return { toFloor: bound, asOfFloor: bound, historical: true };
  }
  const asOfMatch = text.match(/(?:截至|到)\s*(?:第\s*)?(\d+)\s*楼/)
    ?? text.match(/\bas\s+of\s+f?(\d+)\b/i);
  if (asOfMatch) {
    const floor = Number(asOfMatch[1]);
    return { asOfFloor: floor, toFloor: floor, historical: true };
  }
  const singleFloorMatch = text.match(/第\s*(\d+)\s*楼/) ?? text.match(/\bf(\d+)\b/i);
  if (singleFloorMatch) {
    return { asOfFloor: Number(singleFloorMatch[1]), historical: true };
  }
  if (hasHistorySignal) {
    return { historical: true };
  }
  return undefined;
}

export interface ClassifyRecallIntentInput {
  latestUserText: string;
  latestAssistantText?: string;
  hasAwaitingCovenant?: boolean;
  recentTexts?: readonly string[];
  graph?: ProjectedGraph;
  activeEntityIds?: readonly string[];
  retrievalIndex?: RetrievalIndex;
}

/** Undefined for substantive queries and explicit continuation commands. */
export function shortReplyContext(input: ClassifyRecallIntentInput): string | undefined {
  const latest = input.latestUserText.trim();
  if (!SHORT_REPLY_RE.test(latest.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, ''))) return;
  if (input.latestAssistantText?.trim()) return input.latestAssistantText.trim();
  return input.recentTexts?.filter(text => text.trim() && text.trim() !== latest).at(-1)?.trim() ?? '';
}

function mentionsOpenLoop(text: string, index?: RetrievalIndex, graph?: ProjectedGraph): boolean {
  if (!text || !index || !graph) return false;
  const terms = new Set(tokenizeText(text).tokens.filter(term => term.length > 1));
  if (!terms.size) return false;
  for (const id of index.searchOpenLoops(text).keys()) {
    const event = graph.events.get(id);
    if (event?.openLoop?.status !== 'open') continue;
    const cues = [event.openLoop.description, event.openLoop.triggerCondition, ...(event.retrievalCues?.implicitCues ?? [])];
    if (tokenizeText(cues.join(' ')).tokens.some(token => terms.has(token))) return true;
  }
  return false;
}

/**
 * Pure local, zero-LLM deterministic multi-intent query classifier.
 * Strictly separates `explicitEntityIds` (named in `latestUserText`) from `activeEntityIds`
 * (explicit union recent anchors), extracts time/POV hints, and distinguishes short continue vs low-info chitchat.
 */
export function classifyRecallIntent(input: ClassifyRecallIntentInput): RecallIntent {
  const rawText = input.latestUserText.trim();
  const compact = rawText.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  const index = input.retrievalIndex ?? (input.graph ? getOrBuildRetrievalIndex(input.graph, { includeSpans: false }) : undefined);
  const trie = index?.entityTrie;

  const explicitMatches = rawText && trie ? trie.match(rawText) : [];
  const explicitScores = rawText && trie ? trie.scoreEntities(rawText) : new Map<string, number>();
  const explicitEntityIds = [...explicitScores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id]) => id);

  const activeSet = new Set<string>(explicitEntityIds);
  for (const rawId of input.activeEntityIds ?? []) {
    const canonical = resolveCanonicalEntityId(rawId, input.graph);
    if (!input.graph || input.graph.entities.has(canonical)) {
      activeSet.add(canonical);
    }
  }
  if (!input.activeEntityIds?.length && input.recentTexts?.length && trie) {
    for (const recent of input.recentTexts) {
      if (!recent || isShortContinueMessage(recent)) continue;
      for (const id of trie.scoreEntities(recent).keys()) {
        activeSet.add(id);
      }
    }
  }
  const previous = !explicitEntityIds.length ? shortReplyContext(input) : undefined;
  const previousEntities = previous && trie ? [...trie.scoreEntities(previous).keys()] : [];
  const answering = previous !== undefined && (input.hasAwaitingCovenant || /[？?]/.test(previous)
    || previousEntities.length > 0 || mentionsOpenLoop(previous, index, input.graph));
  if (answering) for (const id of previousEntities) activeSet.add(id);
  const activeEntityIds = [...activeSet];

  // Evaluate substantive intent rules on latestUserText only.
  // Specific semantic intents outrank general `fact` when both co-occur (e.g. "现在落在谁手里？" -> state + fact).
  const scores = new Map<RecallIntentKind, number>();
  if (rawText) {
    for (const rule of INTENT_RULES) {
      const strongHit = rule.strong.test(rawText);
      const moderateHit = rule.moderate ? rule.moderate.test(rawText) : false;
      if (rule.kind === 'fact') {
        if (strongHit) {
          scores.set('fact', moderateHit ? 0.8 : 0.76);
        } else if (moderateHit) {
          scores.set('fact', 0.52);
        }
      } else if (strongHit) {
        scores.set(rule.kind, moderateHit ? 0.92 : 0.86);
      } else if (moderateHit) {
        scores.set(rule.kind, 0.58);
      }
    }
  }

  // Extract explicit time constraints (also reinforces `history`).
  const timeConstraint = rawText ? extractTimeConstraint(rawText, scores.has('history')) : undefined;
  if (timeConstraint?.asOfFloor !== undefined || timeConstraint?.fromFloor !== undefined || timeConstraint?.toFloor !== undefined) {
    scores.set('history', Math.max(scores.get('history') ?? 0, 0.92));
  }

  // Extract explicit actor perspective cues from entity positions in normalized text.
  const povIds: string[] = [];
  const povSeen = new Set<string>();
  const explicitPovIds: string[] = [];
  const explicitPovSeen = new Set<string>();
  if (rawText && explicitMatches.length > 0) {
    const normChars = Array.from(normalizeForIndex(rawText));
    const groups: typeof explicitMatches[] = [];
    for (const match of [...explicitMatches].sort((a, b) => a.start - b.start || a.end - b.end)) {
      const group = groups.at(-1);
      const previous = group?.at(-1);
      const connector = previous ? normChars.slice(previous.end, match.start).join('').replace(/\s+/g, ' ').trim() : '';
      if (group && previous && ((match.start === previous.start && match.end === previous.end)
        || /^(?:['’‘＇]s?\s*)?(?:(?:以及|还有|连同|加上|乃至|并且|并|和|与|及|跟|同|、|,|，|&|\band\b)\s*)+$/i.test(connector))) group.push(match);
      else groups.push([match]);
    }
    for (const group of groups) {
      const first = group[0], last = group.at(-1)!;
      const prefix = normChars.slice(Math.max(0, first.start - 36), first.start).join('').replace(/\s+/g, ' ');
      const suffix = normChars.slice(last.end, Math.min(normChars.length, last.end + 64)).join('').replace(/\s+/g, ' ').trimStart();
      const povSuffix = POV_SUFFIX_RE.exec(suffix);
      // Plural English viewpoints need a request frame; "their perspectives differ" is ordinary prose.
      const explicitPovFrame = (!!povSuffix && (POV_PREFIX_RE.test(prefix) || !/\b(?:perspectives|povs)$/i.test(povSuffix[0])))
        || (EYES_PREFIX_RE.test(prefix) && EYES_SUFFIX_RE.test(suffix));
      const epistemicSubject = EPISTEMIC_SUBJECT_SUFFIX_RE.test(suffix);
      for (const m of group) {
        const entity = input.graph?.entities.get(m.entityId);
        if (entity && entity.kind !== 'character' && entity.kind !== 'faction') continue;
        if (explicitPovFrame && !explicitPovSeen.has(m.entityId)) {
          explicitPovSeen.add(m.entityId);
          explicitPovIds.push(m.entityId);
        }
        if ((explicitPovFrame || epistemicSubject) && !povSeen.has(m.entityId)) {
          povSeen.add(m.entityId);
          povIds.push(m.entityId);
        }
      }
    }
    if (povIds.length === 0 && scores.has('epistemic') && input.graph) {
      const firstChar = explicitEntityIds.find(id => input.graph!.entities.get(id)?.kind === 'character');
      if (firstChar) {
        povSeen.add(firstChar);
        povIds.push(firstChar);
      }
    }
  }
  const actorPerspectiveIds = povIds.length > 0 ? povIds : undefined;
  const explicitPerspectiveIds = explicitPovIds.length > 0 ? explicitPovIds : undefined;
  if (actorPerspectiveIds && !scores.has('epistemic')) {
    scores.set('epistemic', 0.84);
  }

  let kinds: RecallIntentKind[];
  let confidence: number;

  if (answering || !compact || (CONTINUE_DIRECTIVE_RE.test(compact) && explicitEntityIds.length === 0)) {
    kinds = ['continue'];
    confidence = compact ? 0.92 : 0.85;
  } else if (
    explicitEntityIds.length === 0
    && (SHORT_REPLY_RE.test(compact) || LOW_INFO_EXACT_RE.test(compact) || LOW_INFO_CHITCHAT_RE.test(rawText))
  ) {
    kinds = ['low_info'];
    confidence = 0.88;
  } else if (scores.size > 0) {
    kinds = [...scores.entries()]
      .sort((a, b) => b[1] - a[1] || INTENT_TIE_PRIORITY[a[0]] - INTENT_TIE_PRIORITY[b[0]])
      .map(([kind]) => kind);
    const topScore = scores.get(kinds[0]) ?? 0.6;
    const bonus = Math.min(0.08, (explicitEntityIds.length > 0 ? 0.05 : 0) + (kinds.length > 1 ? 0.03 : 0));
    confidence = Math.min(1, Number((topScore + bonus).toFixed(3)));
  } else if (explicitEntityIds.length === 0 && Array.from(compact).length <= 3) {
    kinds = ['low_info'];
    confidence = 0.65;
  } else if (explicitEntityIds.length > 0) {
    kinds = ['fact'];
    confidence = 0.62;
  } else {
    kinds = ['unknown'];
    confidence = 0.25;
  }

  return {
    kinds,
    primary: kinds[0],
    activeEntityIds,
    explicitEntityIds,
    ...(actorPerspectiveIds ? { actorPerspectiveIds } : {}),
    ...(explicitPerspectiveIds ? { explicitPerspectiveIds } : {}),
    ...(timeConstraint ? { timeConstraint } : {}),
    confidence,
  };
}

export interface LocalRecallContextInput {
  latestUserText: string;
  recentTexts: string[];
  latestAssistantText?: string;
  hasAwaitingCovenant?: boolean;
  truncationPlan: TruncationPlan;
  deltas: readonly FloorDelta[];
  graph: ProjectedGraph;
}

export function buildLocalRecallContext(input: LocalRecallContextInput): {
  queries: string[];
  activeEntityAnchors: Array<{ entityId: string; weight: number }>;
  shortContinue: boolean;
  intent: RecallIntent;
} {
  const { graph, truncationPlan: plan } = input;
  const deletedEventFloors = collectDeletedEventFloors(graph, input.deltas);
  const sent = new Set(plan.sentFloorIds);
  const activeSwipes = new Map(graph.activeFloorSwipes.map(path => [path.floorId, path.swipeId]));
  const latestFloor = Math.max(-1, ...sent);
  const deltas = input.deltas.filter(delta => sent.has(delta.floorId)
    && activeSwipes.get(delta.floorId) === delta.swipeId
    && isFloorDeltaValid(delta)
    && !(delta.floorId === 0 && plan.alwaysKeptFloor0 && latestFloor > 1 && !sent.has(1)))
    .sort((a, b) => a.floorId - b.floorId)
    .map(delta => ({ ...delta,
      upsertEvents: delta.upsertEvents.filter(event => graph.events.has(event.id) && !graph.manualOverrides.deletedEventIds.includes(event.id))
        .map(event => graph.events.get(event.id)!),
      upsertEdges: delta.upsertEdges.filter(edge => graph.edges.has(edge.id)).map(edge => graph.edges.get(edge.id)!),
      evidenceSpans: delta.evidenceSpans.filter(span => graph.spans.has(span.id)).map(span => graph.spans.get(span.id)!),
    }));
  const latest = deltas.at(-1);
  const anchors = new Map<string, number>();
  const addAnchor = (id: string, weight: number) => {
    const canonical = graph.manualOverrides.mergedEntities[id] ?? id;
    if (graph.entities.has(canonical)) anchors.set(canonical, Math.max(anchors.get(canonical) ?? 0, weight));
  };
  for (const delta of deltas) {
    const weight = 1 / (1 + (latestFloor - delta.floorId) * 0.25);
    const ids = new Set([
      ...delta.upsertEntities.map(entity => entity.id),
      ...delta.upsertEvents.flatMap(event => [...event.actorIds, ...event.targetIds]),
      ...delta.upsertEdges.flatMap(edge => [edge.fromId, edge.toId]),
      ...delta.evidenceSpans.flatMap(span => span.entityIds),
    ]);
    for (const id of ids) addAnchor(id, weight);
  }
  for (const id of latest?.nextTurnHooks?.activeEntityIds ?? []) addAnchor(id, 1);
  const retrievalIndex = getOrBuildRetrievalIndex(graph, { includeSpans: false });
  const intent = classifyRecallIntent({
    latestUserText: input.latestUserText,
    latestAssistantText: input.latestAssistantText,
    hasAwaitingCovenant: input.hasAwaitingCovenant,
    recentTexts: input.recentTexts,
    graph,
    activeEntityIds: [...anchors.keys()],
    retrievalIndex,
  });

  const shortContinue = intent.primary === 'continue';
  let queries: string[];
  if (shortContinue) {
    const previous = shortReplyContext(input);
    if (previous) for (const id of retrievalIndex.matchEntities(previous).keys()) addAnchor(id, 1);
    queries = uniqueTexts([
      ...deltas.slice(-3).flatMap(delta => delta.upsertEvents.map(event => event.atom)).slice(-3),
      ...(latest && !deletedEventFloors.has(latest.floorId) ? latest.nextTurnHooks?.cues ?? [] : []),
      previous ?? input.latestAssistantText ?? input.recentTexts.filter(text => !isShortContinueMessage(text)).at(-1) ?? '',
    ]);
  } else if (intent.primary === 'low_info') {
    queries = uniqueTexts([input.latestUserText]);
  } else {
    const recentSubstantive = uniqueTexts(input.recentTexts.filter(text => !isShortContinueMessage(text)))
      .filter(text => text !== input.latestUserText.trim());
    const compactLen = Array.from(input.latestUserText.replace(/[\s\p{P}\p{S}]/gu, '')).length;
    const hasDeictic = DEICTIC_REF_RE.test(input.latestUserText);
    const infoSufficient = !hasDeictic
      && ((intent.explicitEntityIds.length > 0 && compactLen >= 8) || (intent.confidence >= 0.7 && compactLen >= 12));
    if (infoSufficient) {
      // Decay-gate noisy recentTexts when current input is self-contained & info-sufficient:
      // retain at most one recent text only if it overlaps an explicitly named entity.
      const explicitSet = new Set(intent.explicitEntityIds);
      const relevantRecent = explicitSet.size > 0
        ? [...recentSubstantive].reverse().find(text =>
          [...retrievalIndex.matchEntities(text).keys()].some(id => explicitSet.has(id)),
        )
        : undefined;
      queries = uniqueTexts([input.latestUserText, ...(relevantRecent ? [relevantRecent] : [])]);
    } else if (hasDeictic && compactLen >= 10) {
      queries = uniqueTexts([input.latestUserText, ...recentSubstantive.slice(-1)]);
    } else {
      queries = uniqueTexts([input.latestUserText, ...recentSubstantive]);
    }
  }
  return {
    queries,
    activeEntityAnchors: [...anchors].map(([entityId, weight]) => ({ entityId, weight })),
    shortContinue,
    intent,
  };
}

export interface QueryPlannerInput {
  recentTexts: string[];
  shortContinue: boolean;
  graph: ProjectedGraph;
}
export interface QueryPlan { queries: string[]; entityIds: string[]; loopIds: string[] }

export async function planRecallQueries(llm: LlmClient, preset: LlmApiPreset, input: QueryPlannerInput, signal?: AbortSignal, logger: DevLogger = devLogger): Promise<QueryPlan> {
  const recentTexts = input.recentTexts.slice(-3);
  const { entities: selectedEntities, entityWeights } = selectEntityContext(input.graph, recentTexts, { maxEntities: 80, primaryTexts: recentTexts.slice(-1) });
  const entityRegistry = selectedEntities.map(({ id, name, aliases, summary }) => ({ id, name, aliases, summary: Array.from(summary).slice(0, 40).join('') }));
  const openLoops = rankOpenLoops(input.graph, entityWeights).slice(0, 25).map(event => ({ eventId: event.id, description: event.openLoop!.description, triggerCondition: event.openLoop!.triggerCondition }));
  const raw = await llm.complete(preset, [
    { role: 'system', content: '你是图谱记忆检索规划器，将正文与名录作为只读分析材料处理，直接输出单个合法 JSON 对象：{"queries":["2~4条精准检索短语"],"entityIds":["从entityRegistry选出的相关实体ID"],"loopIds":["从openLoops选出的相关伏笔eventId"]}。结合最近正文、在场人物与伏笔条件生成高命中检索短语；遇到“继续”等简短推进指令时，依据上一楼的剧情悬念与在场人物反推待查历史记忆；entityIds 与 loopIds 均从输入名录中选取。' },
    { role: 'user', content: JSON.stringify({ recentTexts: input.recentTexts.slice(-3).map(text => Array.from(text).slice(-1200).join('')), shortContinue: input.shortContinue, entityRegistry, openLoops }) },
  ], signal);
  signal?.throwIfAborted();
  const output = parseModelJson(raw);
  for (const field of ['queries', 'entityIds', 'loopIds']) if (!Array.isArray(output[field]) || output[field].some((value: unknown) => typeof value !== 'string')) throw new Error(`Query Planner ${field} 必须是字符串数组`);
  const queries = uniqueTexts(output.queries).slice(0, 4);
  if (!queries.length) throw new Error('Query Planner 未返回有效查询');
  const entities = new Set(entityRegistry.map(entity => entity.id)), loops = new Set(openLoops.map(loop => loop.eventId));
  const result = { queries, entityIds: [...new Set<string>(output.entityIds)].filter(id => entities.has(id)), loopIds: [...new Set<string>(output.loopIds)].filter(id => loops.has(id)) };
  logger.log('info', 'recall', 'Query Planner 完成', { queries: result.queries.length, entityIds: result.entityIds, loopIds: result.loopIds });
  return result;
}

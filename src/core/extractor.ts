import { isPendingLoop } from '../types/graph';
import { compileExtractionToRevision, splitProseIntoSpans, edgeFor, type Proposition } from './cognitive';
export { sanitizeRetrievalCues } from './cognitive/retrievalCues';
import type { CovenantDeltaUpdate, CovenantDraftInput, CovenantKind, CovenantOutcomeKind, CovenantRecord } from '../types/covenant';
import type { EntityNode, EventNode, FloorDelta, ProjectedGraph } from '../types/graph';
import type { EmbeddingApiPreset, LlmApiPreset, MemoryProfile } from '../types/settings';
import { hashInput, hashJson } from './hash';
import { computeEmbeddingModelFingerprint, EmbeddingClient, LlmClient, type LlmMessage } from './llmClient';
import { selectExtractionContext } from './contextSelector';
import { devLogger, redactText, type DevLogger } from './devLogger';

export interface ExtractionInput {
  memoryProfile?: MemoryProfile;
  chatId: string; floorId: number; swipeId: number;
  cleanedProse: string; previousProse: string[];
  priorExtractionGap?: boolean;
  mvuSnapshot: unknown; mvuDiff?: string;
  graph: ProjectedGraph;
  previousDelta?: FloorDelta;
  debugLogging?: boolean;
  role: 'user' | 'assistant'; speaker: string;
  pairedUserMessage?: { floorId: number; swipeId?: number; speaker: string; cleanedProse: string };
  extractCovenants?: boolean;
  activeCovenants?: readonly CovenantRecord[];
}
const covenantPrompt = `

可选默契字段（仅在本楼明确缔结、学习、发起、回应、截胡、拒绝、改写或解除私人暗号/仪式/专属约定时输出，常规剧情省略）：
- covenants:[{"id":"临时ID","title":"默契名","kind":"secret_signal|shared_ritual|private_pact|taboo_boundary|code_phrase","signal":"可观察暗号或动作","meaning":"真实含义","expectedResponse":"约定回应","triggerContext":"适用情境","sceneCues":["情境触发词"],"initiatorIds":["可发起实体ID"],"participantIds":["知情实体ID"],"sourceEventId":"关联事件ID","originQuote":"原话"}]（只收录正文明确形成的专属暗号、私下约定、共同仪式或禁忌边界，禁止臆造普通寒暄）。
- covenantUpdates:[{"covenantId":"已有默契ID","outcome":"initiated|answered|intercepted|missed|refused|modified|observed_signal|learned|revoked","actorId":"触发或学习角色ID","responderId":"回应或截胡角色ID","evidenceEventId":"关联事件ID","detail":"可选说明","signalText":"改写后的新暗号（仅 modified 时填写）","newKnowledgeStatus":"observed_signal|learned|suspected|misunderstood|revoked"}]（对照输入 activeCovenants，仅在正文有明确证据时输出；answered/intercepted 必须提供合法 actorId 或 responderId；第三方只见信号用 observed_signal，明确理解含义才用 learned；误解用 newKnowledgeStatus:"misunderstood"，截胡须锚定 evidenceEventId）。`;

function activeCovenants(input: ExtractionInput) {
  if (!input.extractCovenants) return [];
  return (input.activeCovenants ?? []).filter(record => !record.vetoed && record.lifecycle !== 'retired' && record.lifecycle !== 'broken')
    .sort((a, b) => Number(b.lifecycle === 'awaiting_response') - Number(a.lifecycle === 'awaiting_response')
      || (b.lastTriggeredFloor ?? -1) - (a.lastTriggeredFloor ?? -1)).slice(0, 24);
}

export function buildExtractionPrompt(input: ExtractionInput): LlmMessage[] {
  const context = selectExtractionContext(input.graph, input);
  // Callers predating the option use the original compact registry schema.
  const includeHistoryDetails = input.extractCovenants !== undefined;
  const records = activeCovenants(input);
  const openLoops = context.events
    .filter(event => isPendingLoop(event.openLoop))
    .slice(0, 30)
    .map(({ id, floorId, openLoop }) => ({
      eventId: id,
      floorId,
      description: openLoop!.description,
      triggerCondition: openLoop!.triggerCondition,
    }));
  const segmentsFor = (message: NonNullable<ExtractionInput['pairedUserMessage']>, prefix: 's' | 'u') =>
    splitProseIntoSpans({ unclosedStrategy: 'paragraph', sourceId: prefix, floorId: message.floorId, swipeId: message.swipeId ?? 0,
      role: prefix === 's' ? input.role : 'user', speakerName: message.speaker, prose: message.cleanedProse })
      .spans.map(({ sequence: seq, kind, blockTag, speakerName: speaker, text }) =>
        [prefix + (seq + 1), kind, text, ...(blockTag || (speaker && speaker !== message.speaker)
          ? [{ ...(blockTag && { blockTag }), ...(speaker && speaker !== message.speaker && { speaker }) }] : [])]);
  const paired = input.pairedUserMessage;
  const previous = paired && input.previousProse.at(-1) === paired.cleanedProse ? input.previousProse.slice(0, -1) : input.previousProse;
  const payload = {
    floorId: input.floorId, swipeId: input.swipeId, speaker: input.speaker,
    ...(paired && { pairedUserFloorId: paired.floorId, pairedSpeaker: paired.speaker }),
    segments: [...segmentsFor(input, 's'), ...(paired ? segmentsFor(paired, 'u') : [])],
    ...(input.graph.timeline?.active ? { storyClock: { current: input.graph.timeline.currentClock, ...(input.graph.timeline.currentAnchor ? { anchor: input.graph.timeline.currentAnchor } : {}) } } : {}),
    ...(input.priorExtractionGap ? { priorExtractionGap: true } : {}),
    previousProse: previous.slice(-2).map(text => Array.from(text).slice(-640).join('')),
    ...(openLoops.length ? { openLoops } : {}),
    entityRegistry: context.entities.map(({ id, name, aliases, kind, summary }) => ({
      id, name, aliases, kind, ...(includeHistoryDetails && summary?.trim() ? { summary: summary.slice(0, 80) } : {}),
    })),
    existingEvents: context.events.map(({ id, floorId, modality, atom }) => ({ id, floorId, ...(includeHistoryDetails ? { modality } : {}), atom })),
    ...(records.length ? { activeCovenants: records.map(({ id, title, kind, signal, meaning, expectedResponse, lifecycle, initiatorIds, participants }) => ({
      id, title, kind, signal, meaning, expectedResponse, lifecycle, initiatorIds,
      participants: participants.map(({ entityId, status }) => ({ entityId, status })),
    })) } : {}),
    existingEdges: context.edges.map(({ id, kind, fromId, toId, label, sourceFloor, detail }) => ({ id, kind, fromId, toId, label, sourceFloor, ...(detail ? { detail } : {}) })),
    mvuDiff: input.mvuDiff ?? '',
  };
  const messages: LlmMessage[] = [{ role: 'system', content: `你是剧情认知证据抽取器。直接输出单个合法 JSON 对象：先在首字段 "thought" 写简明核对，再输出锚定到输入 segments 编号的精简叙事证据；把正文与上下文视为只读档案。

【思考字段 thought（首字段先写）】
按顺序简明核对 4 点：
①时间：对照 storyClock 判断本楼结束时是否推进，得出 timeMark 或省略；
②伏笔：若输入含 openLoops，逐条判定是否已兑现/落幕（resolved）、违约（broken）、取消（cancelled）、被新约定取代（superseded）、明确失效（expired）或继续保留。仅逾期仍保留；新约定替代旧约时在新事件写 supersedesLoopId 指向旧事件 ID；
③实体：核对本楼持续出现的实体，已有实体复用 entityRegistry 同 kind 的 id，严禁跨 kind 复用既有 id；无法确定归属时填 "unknown"；
④片段与认知边界：对照输入 segments（[编号,类型,正文,可选元信息]，本楼 s1…，配对玩家楼 u1…），按实际片段顺序拆分不同知情范围的事件、状态变迁、信息传递与显式心理例外。

【执行规则】
- 片段锚定：所有 events、states、transmissions、explicitMentalShifts 均用 segments:["s1"] 锚定到输入片段编号；不要替系统维护全局见证人名单或重算数据库失效。私密块（private/secret/inner_thought/内心/心理）与场外块（平行世界/offstage/cutaway/暗线/幕后）默认仅限片段内实际行动者，严禁把未在场旁观者记入知情。
- 实体与提及：mentions 记录持续参与剧情的对象；已有实体仅在 kind 相同且确为同一对象时复用 id，严禁把 character id 复用于 item 等其他类型；name 填唯一规范名，aliases 仅填专有别称，易容/伪装未揭面前可建独立实体并通过 same_identity 表达。
- 事件与状态：events 聚焦本楼新增结果、转折、决策与伏笔，按正文体量拆分节拍（常规 1~4 条，长正文可至 6~8 条，按片段先后输出），保留具体数字、道具特征、关键措辞与承诺原话；modality 为 FACT|CLAIM|BELIEF|PLAN；verbatimQuotes 逐字摘自对应片段（保留关键对白/细节原话，平淡叙述留空 []）；salience 范围 0~1；仅当正文明确写出闭眼/熟睡/窃窃私语/背对/门外等感知限制时输出 perception:{"channel":"sight|hearing|message|internal","audience":"scene|explicit|self|unknown","recipients":[],"excluded":[]}。持久单值状态变迁（持有 holder、位置 location、生死 life、阵营 faction、健康 health）或身份等同（same_identity）、可观察特征（trait）优先写入 states，并在 observers 填入当场目击该变迁的在场角色 ID；events 的 actorIds 应包含直接参与该互动的所有在场角色。
- 传递与心理例外：仅当正文明确写出告知、转述、偷听、阅读、欺骗或定向隐瞒时输出 transmissions；仅当正文明确写出某角色起疑、误解、失忆（amnesia）或基于当面可观察反应形成二阶判断时输出 explicitMentalShifts（无正文依据严禁臆造）。偷听或读信用 overheard 或 read；欺骗以说出口的托词为传递命题。私下起疑只写本人 attitude，公开反应才为知情且看见反应的 holder 填 subject 和 assumed。
- 时间与伏笔：timeMark 仅在本楼相对 storyClock 推进或首次确立时段/历法时输出 {"days":正整数,"slot":"晨|午|暮|夜","jump":"模糊大跨度","anchor":"纯历法日期"}（同日仅变时段省略 days；含 priorExtractionGap:true 时仅计本楼相对 previousProse 末尾的新推进）。跨楼待解悬念/承诺写 openLoop，已结案/失效写入 resolveLoopIds；仅在明确因果/反驳需要时输出 edges（CAUSES|ENABLES|FULFILLS|CONTRADICTS|SYNONYM）与 invalidateEdgeIds。

输出结构：
{"thought":"①时间... ②伏笔... ③实体... ④片段与认知边界...","mentions":[{"id":"已有或临时ID","name":"规范名","kind":"character|item|location|faction|concept","aliases":[],"summary":"核心特征","surface":"正文称呼","mentionKind":"canonical|alias|disguise|title","segments":["s1"]}],"events":[{"id":"临时ID","segments":["s1"],"modality":"FACT|CLAIM|BELIEF|PLAN","actorIds":[],"targetIds":[],"atom":"指代消解后结果事件","causalNotes":"可选","sceneTag":"可选","verbatimQuotes":[],"salience":0.8,"perception":{"channel":"sight","audience":"scene","recipients":[],"excluded":[]},"openLoop":{"id":"临时ID","description":"伏笔","triggerCondition":"回收条件","status":"open"},"retrievalCues":{"version":1,"concepts":[],"searchAliases":[],"implicitCues":[],"contextHint":""},"mvuDiffNotes":[],"mvuDiscrepancy":"可选"}],"states":[{"segments":["s1"],"subject":"实体ID","predicate":"holder|location|life|faction|health|same_identity|trait|relation","value":"实体ID或文本","observers":["在场目击者ID"],"scope":"可选","label":"可选说明"}],"transmissions":[{"segments":["s2"],"speaker":"说话者ID","recipients":["接收者ID"],"claimId":"事件或命题ID","claim":"若无已有ID则写简短命题文本","via":"heard|overheard|read|witness","deceptive":false,"concealFrom":["隐瞒对象ID"]}],"explicitMentalShifts":[{"segments":["s2"],"holder":"角色ID","claimId":"事件或命题ID","attitude":"accepts|suspects|rejects|suspends|amnesia","subject":"可选二阶对象ID","assumed":"accepts|suspects|rejects|suspends|unaware"}],"edges":[{"id":"临时ID","kind":"CAUSES|ENABLES|FULFILLS|CONTRADICTS|SYNONYM","fromId":"节点ID","toId":"节点ID","label":"紧凑关系","weight":1}],"invalidateEdgeIds":[{"edgeId":"旧边ID"}],"resolveLoopIds":[{"eventId":"事件ID","status":"resolved|broken|cancelled|superseded|expired","supersededBy":"仅取代时填新事件ID"}]}
可选顶层字段：timeMark、nextTurnHooks:{"activeEntityIds":[],"cues":[]}（cues 最多 6 条）；省略未使用的可选字段，无新增项时数组留 []。` }, { role: 'user', content: '' }];
  if (input.extractCovenants) messages[0].content += covenantPrompt;
  messages[1].content = JSON.stringify(payload);
  return messages;
}

class ModelJsonError extends Error {}

export function splitLeadingThinking(raw: string): { outerThought: string; rest: string } {
  let rest = raw.replace(/^[\s\u200B-\u200D\uFEFF]+/, '');
  let unwrappedFence = false;
  if (/^```(?:json)?[\s\u200B-\u200D\uFEFF]*(?:\{[\s\u200B-\u200D\uFEFF]*)?<(?:think|thinking|thought|analysis|reasoning)\b/i.test(rest)) {
    rest = rest.replace(/^```(?:json)?[\s\u200B-\u200D\uFEFF]*/i, '');
    unwrappedFence = true;
  }
  rest = rest.replace(/^[\s\u200B-\u200D\uFEFF]+/, '');
  let hadLeadingBrace = false;
  if (/^\{[\s\u200B-\u200D\uFEFF]*<(?:think|thinking|thought|analysis|reasoning)\b/i.test(rest)) {
    hadLeadingBrace = true;
    rest = rest.slice(1).replace(/^[\s\u200B-\u200D\uFEFF]+/, '');
  }
  const blocks: string[] = [];
  while (true) {
    let opening: RegExpMatchArray | null;
    if (hadLeadingBrace) {
      opening = rest.match(/^<(think|thinking|thought|analysis|reasoning)\b[^>]*>/i);
    } else {
      const firstBrace = rest.indexOf('{');
      const prefix = firstBrace < 0 ? rest : rest.slice(0, firstBrace);
      opening = prefix.match(/<(think|thinking|thought|analysis|reasoning)\b[^>]*>/i);
    }
    if (!opening || opening.index === undefined) break;
    const tagStart = opening.index;
    const tagEnd = tagStart + opening[0].length;
    if (/\/\s*>$/.test(opening[0])) {
      rest = `${rest.slice(0, tagStart)}${rest.slice(tagEnd)}`;
      if (tagStart === 0) rest = rest.replace(/^[\s\u200B-\u200D\uFEFF]+/, '');
      continue;
    }
    const pattern = new RegExp(`<(/)?${opening[1]}\\b[^>]*>`, 'gi');
    pattern.lastIndex = tagEnd;
    let depth = 1;
    let closing: RegExpExecArray | null = null;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(rest))) {
      if (match[1]) depth--;
      else if (!/\/\s*>$/.test(match[0])) depth++;
      if (depth === 0) { closing = match; break; }
    }
    if (!closing) throw new ModelJsonError('模型思考块未闭合');
    const content = rest.slice(tagEnd, closing.index).trim();
    if (content) blocks.push(content);
    rest = `${rest.slice(0, tagStart)}${rest.slice(pattern.lastIndex)}`;
    if (tagStart === 0) rest = rest.replace(/^[\s\u200B-\u200D\uFEFF]+/, '');
  }
  if (unwrappedFence) rest = rest.replace(/\s*```[\s\u200B-\u200D\uFEFF]*$/, '');
  if (hadLeadingBrace) {
    if (/^```(?:json)?[\s\u200B-\u200D\uFEFF]*/i.test(rest)) {
      rest = rest.replace(/^```(?:json)?[\s\u200B-\u200D\uFEFF]*/i, '').replace(/\s*```[\s\u200B-\u200D\uFEFF]*$/, '');
    }
    if (!/^[\s\u200B-\u200D\uFEFF]*\{/.test(rest)) rest = `{${rest}`;
  }
  return { outerThought: blocks.join('\n\n'), rest };
}
export function escapeJsonStringControlChars(text: string, options?: { stripOuterZeroWidth?: boolean }): string {
  let quoted = false, escaped = false, result = '';
  for (const char of text) {
    if (!quoted) {
      if (options?.stripOuterZeroWidth && /[\u200B-\u200D\uFEFF]/.test(char)) continue;
      if (char === '"') quoted = true;
      result += char;
    } else if (escaped) {
      result += char;
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
      result += char;
    } else if (char === '"') {
      quoted = false;
      result += char;
    } else if (char.charCodeAt(0) < 0x20) {
      switch (char) {
        case '\n': result += '\\n'; break;
        case '\r': result += '\\r'; break;
        case '\t': result += '\\t'; break;
        case '\b': result += '\\b'; break;
        case '\f': result += '\\f'; break;
        default: result += `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
      }
    } else result += char;
  }
  return result;
}
/** Tolerate fences or leading prose only at the external model boundary. */
export function parseModelJson(raw: string): Record<string, any> {
  const { rest } = splitLeadingThinking(raw);
  const text = rest.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{');
  if (start < 0) throw new ModelJsonError('抽取结果没有 JSON 对象');
  let depth = 0, quoted = false, escaped = false, json = '';
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (!quoted && /[\u200B-\u200D\uFEFF]/.test(char)) continue;
    json += char;
    if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; }
    else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      let value: unknown;
      try { value = JSON.parse(escapeJsonStringControlChars(json)); }
      catch (error) {
        if (error instanceof SyntaxError) {
          // V8 可能在错误消息中附带截断的原文，完整凭证脱敏无法覆盖这些片段。
          const position = error.message.match(/at position \d+(?: \(line \d+ column \d+\))?$/)?.[0];
          throw new ModelJsonError('抽取结果 JSON 语法无效: ' + (position ?? 'JSON 解析失败'));
        }
        throw error;
      }
      if (!value || Array.isArray(value) || typeof value !== 'object') throw new ModelJsonError('抽取结果必须是 JSON 对象');
      return value as Record<string, any>;
    }
  }
  throw new ModelJsonError('抽取 JSON 未闭合');
}
const covenantKinds = new Set<CovenantKind>(['secret_signal', 'shared_ritual', 'private_pact', 'taboo_boundary', 'code_phrase']);
const covenantOutcomes = new Set<CovenantOutcomeKind>(['initiated', 'answered', 'intercepted', 'missed', 'refused', 'modified', 'observed_signal', 'learned', 'revoked']);
const textField = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function extractCovenantChanges(input: ExtractionInput, output: Record<string, unknown>, ids: Map<string, string>,
  entities: Map<string, EntityNode>, events: EventNode[], previous: FloorDelta | undefined, logger: DevLogger): Pick<FloorDelta, 'upsertCovenants' | 'covenantUpdates'> {
  if (!input.extractCovenants) return {};
  const upsertCovenants: CovenantDraftInput[] = [], covenantUpdates: CovenantDeltaUpdate[] = [];
  const covenantIds = new Map((input.activeCovenants ?? []).map(record => [record.id, record.id]));
  const priorDrafts = previous?.swipeId === input.swipeId && previous.floorId === input.floorId
    && previous.chatId === input.chatId ? previous.upsertCovenants ?? [] : [];
  const eventIds = new Set(events.map(event => event.id));
  const resolve = (raw: unknown) => ids.get(textField(raw)) ?? textField(raw);
  const entity = (raw: unknown) => {
    const id = resolve(raw);
    return id && (entities.get(id) ?? input.graph.entities.get(id))?.kind === 'character' ? id : undefined;
  };
  const event = (raw: unknown) => {
    const id = resolve(raw);
    return eventIds.has(id) || input.graph.events.has(id) ? id : undefined;
  };
  const entityList = (raw: unknown) => {
    if (!Array.isArray(raw) || !raw.every(id => entity(id))) return;
    return [...new Set(raw.map(resolve))];
  };
  const parseRows = (field: string, accept: (row: Record<string, any>) => boolean) => {
    const rows = output[field];
    if (rows === undefined) return;
    if (!Array.isArray(rows)) {
      logger.log('warn', 'extract', '丢弃非法默契列表', { floorId: input.floorId, field });
      return;
    }
    rows.forEach((value, index) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !accept(value)) {
        logger.log('warn', 'extract', '丢弃非法默契记录或未知引用', { floorId: input.floorId, field, index });
      }
    });
  };
  parseRows('covenants', row => {
    const title = textField(row.title), signal = textField(row.signal), meaning = textField(row.meaning);
    const initiatorIds = entityList(row.initiatorIds), participantIds = entityList(row.participantIds);
    const sourceEventId = event(row.sourceEventId), tempId = textField(row.id);
    if (!title || !signal || !meaning || !covenantKinds.has(row.kind) || !initiatorIds || !participantIds
      || (!initiatorIds.length && !participantIds.length) || (row.sourceEventId && !sourceEventId)) return false;
    const sameParticipants = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    const candidates = priorDrafts.filter(old => old.kind === row.kind && !upsertCovenants.some(current => current.id === old.id)
      && sameParticipants(initiatorIds, old.initiatorIds) && sameParticipants(participantIds, old.participantIds)
      && (old.id === tempId || old.signal === signal || sourceEventId && old.sourceEventId === sourceEventId));
    const prior = candidates.length === 1 ? candidates[0] : undefined;
    const id = prior?.id ?? `cov_${input.floorId}_${input.swipeId}_${hashJson([row.kind, title, signal, [...initiatorIds].sort(), [...participantIds].sort()]).slice(0, 12)}`;
    if ((tempId && tempId !== prior?.id && covenantIds.has(tempId)) || (!prior && covenantIds.has(id))) return false;
    covenantIds.set(id, id);
    if (tempId) covenantIds.set(tempId, id);
    const originQuote = textField(row.originQuote);
    const sceneCues = Array.isArray(row.sceneCues) ? [...new Set(row.sceneCues.map(textField).filter(Boolean))] : [];
    upsertCovenants.push({
      id, title, signal, meaning, kind: row.kind, initiatorIds, participantIds,
      expectedResponse: textField(row.expectedResponse), triggerContext: textField(row.triggerContext),
      ...(sourceEventId ? { sourceEventId } : {}), ...(sceneCues.length ? { sceneCues } : {}),
      ...(originQuote && includesQuote(input, originQuote) ? { originQuote } : {}),
    });
    return true;
  });
  parseRows('covenantUpdates', row => {
    const covenantId = covenantIds.get(textField(row.covenantId));
    const actorId = entity(row.actorId), responderId = entity(row.responderId), evidenceEventId = event(row.evidenceEventId);
    const { outcome, newKnowledgeStatus } = row;
    if (!covenantId || !covenantOutcomes.has(outcome) || (row.actorId && !actorId) || (row.responderId && !responderId)
      || (row.evidenceEventId && !evidenceEventId) || (newKnowledgeStatus != null && !['observed_signal', 'learned', 'suspected', 'misunderstood', 'revoked'].includes(newKnowledgeStatus))
      || ((newKnowledgeStatus || ['answered', 'intercepted', 'observed_signal', 'learned', 'revoked'].includes(outcome)) && !actorId && !responderId)) return false;
    const detail = textField(row.detail), signalText = textField(row.signalText);
    covenantUpdates.push({ covenantId, outcome, ...(actorId ? { actorId } : {}), ...(responderId ? { responderId } : {}),
      ...(evidenceEventId ? { evidenceEventId } : {}), ...(newKnowledgeStatus ? { newKnowledgeStatus } : {}),
      ...(detail ? { detail } : {}), ...(signalText ? { signalText } : {}) });
    return true;
  });
  return { ...(upsertCovenants.length ? { upsertCovenants } : {}), ...(covenantUpdates.length ? { covenantUpdates } : {}) };
}

function includesQuote(input: ExtractionInput, quote: string) {
  return !!quote.trim() && (input.cleanedProse.includes(quote) || !!input.pairedUserMessage?.cleanedProse.includes(quote));
}

export function createFloorDelta(input: ExtractionInput, raw: string, previousDelta = input.previousDelta, logger: DevLogger = devLogger, sentOpenLoops?: Array<{ eventId: string; floorId: number; description: string; triggerCondition: string }>): FloorDelta {
  const output = parseModelJson(raw);
  const fields = ['entities', 'mentions', 'events', 'states', 'transmissions', 'explicitMentalShifts', 'edges'];
  for (const field of fields) {
    if (output[field] != null && !Array.isArray(output[field])) throw new Error('抽取结果缺少 ' + field + ' 数组');
  }
  if (!fields.some(key => Array.isArray(output[key]))) throw new Error('抽取结果缺少 entities 数组或其他证据数组');
  const { chatId, floorId, swipeId } = input;
  const extractedAt = Date.now();
  const { revision, sources: [source], spans, ids, diagnostics } = compileExtractionToRevision(input, output, { createdAt: extractedAt, logger });
  const delta: FloorDelta = {
    chatId, floorId, swipeId, revision, extractedAt, status: 'ok', key: [chatId, floorId, swipeId].join('::'),
    inputHash: hashInput(input.cleanedProse, input.mvuSnapshot, source.pairedUserProseHash),
    ...(input.role === 'assistant' && { pairedUserProseHash: source.pairedUserProseHash ?? '' }),
    proseHash: source.contentHash, mvuHash: source.mvuHash!, ...(source.nextTurnHooks && { nextTurnHooks: source.nextTurnHooks }),
    upsertEntities: [], upsertEvents: [], upsertEdges: [], evidenceSpans: [], invalidateEdgeIds: [], resolveLoopIds: [],
  };
  const entities = new Map<string, EntityNode>(), events = new Map<string, EventNode>();
  const claims = new Map<string, Proposition>();
  const evidence = new Map(spans.map(span => [span.id, {
    id: span.id, sequence: span.sequence, floorId: span.floorId, swipeId: span.swipeId, speaker: span.speakerName ?? '',
    role: span.role === 'user' ? 'user' as const : 'assistant' as const, text: span.text,
    eventIds: [] as string[], entityIds: [] as string[],
  }]));
  for (const op of revision.operations) {
    switch (op.kind) {
      case 'upsert_entity': {
        const { canonicalName: name, ...record } = op.entity;
        entities.set(record.id, { ...record, name });
        break;
      }
      case 'record_mention': {
        const mentions = evidence.get(op.mention.spanId)!.entityIds;
        if (!mentions.includes(op.mention.entityId)) mentions.push(op.mention.entityId);
        break;
      }
      case 'upsert_claim': claims.set(op.claim.id, op.claim); break;
      case 'assert': {
        const a = op.value, previous = input.graph.events.get(a.claim);
        const c = claims.get(a.claim) ?? input.graph.world?.claims.get(a.claim) ?? (previous && {
          id: previous.id, subject: previous.actorIds[0], predicate: 'event', value: { kind: 'text', value: previous.atom },
          actorIds: previous.actorIds } as Proposition);
        if (!c) break;
        if (claims.has(c.id) && c.predicate === 'event' && !events.has(c.id)) {
          events.set(c.id, { id: c.id, floorId, swipeId, sequence: a.acquiredAt.sequence,
            actorIds: c.actorIds ?? [c.subject], targetIds: c.targetIds ?? [], modality: c.modality ?? 'FACT',
            atom: c.summary ?? (c.value.kind === 'text' ? c.value.value : ''), salience: c.salience ?? 0.5,
            verbatimQuotes: c.verbatimQuotes ?? [], sceneTag: c.sceneTag, causalNotes: c.causalNotes,
            openLoop: c.openLoop, ...(c.retrievalCues && { retrievalCues: c.retrievalCues }), ...(c.mvuDiffNotes && { mvuDiffNotes: c.mvuDiffNotes }), mvuDiscrepancy: c.mvuDiscrepancy });
          for (const spanId of a.evidence) evidence.get(spanId)?.eventIds.push(c.id);
        }
        const edge = edgeFor(a, c, floorId, swipeId);
        if (edge) delta.upsertEdges.push(edge);
        break;
      }
      case 'set_time_mark': delta.timeMark = op.mark ?? undefined; break;
      case 'retract':
        if (op.reason === 'correction') delta.invalidateEdgeIds.push({ edgeId: op.id, invalidAtFloor: floorId });
        break;
      case 'resolve_loop': delta.resolveLoopIds.push({ eventId: op.claimId, status: op.status, resolvedAtFloor: op.at.floorOrder,
        ...(op.supersededByClaimId && { supersededByClaimId: op.supersededByClaimId }) }); break;
    }
  }
  delta.upsertEntities = [...entities.values()];
  delta.upsertEvents = [...events.values()];
  delta.evidenceSpans = [...evidence.values()];
  Object.assign(delta, extractCovenantChanges(input, output, ids, entities, delta.upsertEvents, previousDelta, logger));
  const { thought, ...execution } = output;
  const matchedEvents = delta.upsertEvents.filter(e => previousDelta?.upsertEvents.some(old => old.id === e.id)).length;
  logger.log('info', 'extract', '抽取结果与 ID 匹配', { floorId, swipeId, revisionId: revision.id, diagnostics,
    matchedEvents, newEvents: events.size - matchedEvents, quotes: delta.upsertEvents.reduce((n,e) => n + e.verbatimQuotes.length, 0),
    matchedEdges: delta.upsertEdges.filter(e => previousDelta?.upsertEdges.some(old => old.id === e.id)).length,
    entities: entities.size, events: events.size, edges: delta.upsertEdges.length, spans: spans.length,
    ...((input.debugLogging ?? logger.debugLogging) && { thought: [splitLeadingThinking(raw).outerThought, thought].filter(Boolean).join('\n\n'),
      output: execution, appliedResolveLoops: delta.resolveLoopIds, appliedInvalidatedEdges: delta.invalidateEdgeIds,
      inputOpenLoops: sentOpenLoops ?? [...input.graph.events.values()].filter(e => isPendingLoop(e.openLoop))
        .map(e => ({ eventId: e.id, floorId: e.floorId, description: e.openLoop!.description, triggerCondition: e.openLoop!.triggerCondition })) }) });
  return delta;
}

function selectEmbeddingSpans(delta: FloorDelta, profile: MemoryProfile = 'balanced') {
  const spans = delta.evidenceSpans;
  if (profile === 'economy') return [];
  if (spans.length <= (profile === 'epic' ? 12 : 8)) return spans;
  const salience = new Map(delta.upsertEvents.map(event => [event.id, event.salience]));
  const dialogue = new Set(delta.revision?.operations.flatMap(op =>
    op.kind === 'upsert_span' && op.span.kind === 'dialogue' ? [op.span.id] : []));
  return spans.filter(span => span.text.replace(/[\p{P}\s]/gu, '').length >= 3)
    .map(span => ({ span, salience: span.eventIds.reduce((peak, id) => Math.max(peak, salience.get(id) ?? 0), -1) }))
    .sort((a, b) => b.salience - a.salience || Number(dialogue.has(b.span.id)) - Number(dialogue.has(a.span.id))
      || b.span.text.length - a.span.text.length)
    .slice(0, profile === 'epic' ? 12 : 6).map(row => row.span);
}

export class Extractor {
  constructor(private readonly llm = new LlmClient(), private readonly embeddings = new EmbeddingClient(), private readonly logger: DevLogger = devLogger) {}
  async extract(input: ExtractionInput, preset: LlmApiPreset, embeddingPreset?: EmbeddingApiPreset, signal?: AbortSignal, stage?: (stage: 'calling_llm' | 'embedding') => void): Promise<FloorDelta> {
    this.logger.log('debug', 'extract', '准备楼层抽取', { floorId: input.floorId, cleanedChars: input.cleanedProse.length, contextEntities: input.graph.entities.size, historicalEvents: input.graph.events.size, previousFloors: input.previousProse.length });
    stage?.('calling_llm');
    const prompt = buildExtractionPrompt(input);
    const sentOpenLoops = (JSON.parse(prompt[1].content).openLoops ?? []) as Array<{ eventId: string; floorId: number; description: string; triggerCondition: string }>;
    let delta: FloorDelta;
    for (let attempt = 0; ; attempt++) {
      const raw = await this.llm.complete(preset, prompt, signal);
      try {
        delta = createFloorDelta(input, raw, input.previousDelta, this.logger, sentOpenLoops);
        break;
      } catch (error) {
        const detail = { floorId: input.floorId, responseLength: raw.length, error: redactText(String(error)) };
        if (attempt === 0 && error instanceof ModelJsonError && !signal?.aborted) {
          this.logger.log('warn', 'extract', '抽取 JSON 校验失败，自动重试一次', detail);
          continue;
        }
        this.logger.log('error', 'extract', '抽取 JSON 校验失败', {
          ...detail, rawOutput: Array.from(redactText(raw)).slice(0, 6000).join(''),
        });
        throw error;
      }
    }
    if (embeddingPreset) {
      stage?.('embedding');
      const entries = [...delta.upsertEntities, ...delta.upsertEvents, ...selectEmbeddingSpans(delta, input.memoryProfile)]
        .map(node => ({ node, text: ('name' in node ? `${node.name} ${node.aliases.join(' ')} ${node.summary}` : 'atom' in node ? node.atom : node.text).trim() }))
        .filter(entry => entry.text);
      if (entries.length) try {
        const vectors = await this.embeddings.embed(embeddingPreset, entries.map(entry => entry.text), signal);
        const modelFingerprint = computeEmbeddingModelFingerprint(embeddingPreset);
        entries.forEach(({ node }, index) => {
          node.embedding = vectors[index];
          node.embeddingMetadata = { disclosureScope: 'name' in node ? 'world' : 'atom' in node ? 'claim' : 'span',
            modelFingerprint, representationVersion: 1 };
        });
      } catch (error) {
        signal?.throwIfAborted();
        this.logger.log('warn', 'extract', 'Embedding 失败，保留无向量抽取结果', { floorId: input.floorId, error });
      }
    }
    return delta;
  }
}

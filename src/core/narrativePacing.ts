import type {
  ActionHintItem, NarrativeAssessment, NarrativeBeatDirective, NarrativeBeatKind, NarrativeInputKind, NarrativePacingSummary,
} from '../types/covenant';
import { CONTINUE_DIRECTIVE_RE, retrievalText } from './queryPlanner';
import { estimateTokens } from './wireEncoder';

export interface NarrativeVisibleTurn {
  floorId: number;
  role: 'assistant' | 'user';
  text: string;
  extracted: boolean;
  sceneTag?: string;
  changes?: readonly ('state' | 'commitment' | 'belief' | 'emotion' | 'stance')[];
}

export interface NarrativeAuthorizedLoop {
  eventId: string;
  loopId: string;
  description: string;
  status: 'ready' | 'overdue' | 'maturing';
}

export interface NarrativeAuthorizedBeliefTension {
  claimId: string;
  claim: string;
  relatedEventIds?: readonly string[];
}

export interface NarrativeAuthorizedMeta extends NarrativeAuthorizedBeliefTension {
  assumed: 'suspects' | 'rejects' | 'unaware';
}

export interface NarrativeView {
  audienceIds: readonly string[];
  asOfFloor: number;
  latestExtractedFloor: number;
  extractionCurrent: boolean;
  generationKind: 'normal' | 'continue' | 'roll';
  queryText: string;
  isHistoricalQuery: boolean;
  hasRerollAnchor: boolean;
  hasHighPriorityCovenant: boolean;
  recentVisibleTurns: readonly NarrativeVisibleTurn[];
  loops: readonly NarrativeAuthorizedLoop[];
  beliefTensions: readonly NarrativeAuthorizedBeliefTension[];
  secondOrderMeta: readonly NarrativeAuthorizedMeta[];
  covenants: readonly { id: string; mode: 'respond' | 'initiate'; title: string; signal?: string }[];
}

// Retrieval short replies also include decisions such as 走吧.
const acknowledgement = /^(嗯|嗯嗯|好|好的|好吧|行|行吧|可以|收到|明白|是的|ok|okay|yes|sure)$/;

export function classifyNarrativeInput(text: string, generationKind: NarrativeView['generationKind'] = 'normal'): NarrativeInputKind {
  if (generationKind === 'continue') return 'continue';
  const input = text.normalize('NFKC').trim();
  if (!input || /^\.{3,}$/.test(input)) return 'continue';
  const raw = retrievalText(input).toLowerCase();
  const words = raw.replace(/[\s\p{P}]/gu, '');
  if (CONTINUE_DIRECTIVE_RE.test(words)) return 'continue';
  if (raw.includes('?') && words) return 'explicit';
  if (acknowledgement.test(words)) return 'ack';
  if (!words || /^[\p{S}\p{M}\u200d]+$/u.test(words) || /^(?:[啊哈唔呃诶哎哼哦噢呀嘿呵额嗯唉哇咦]{1,6}|hmm+|lol|haha|[xz]{1,3}|233+)$/.test(words)) return 'uncertain';
  // Unknown words may be a refusal, a decision or a pacing request. Never advance on their behalf.
  return 'explicit';
}

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
function repeated(a: string, b: string) {
  const tail = (text: string) => normalize(text.split(/[。？！!?\n]/).filter(s => normalize(s)).at(-1) ?? '');
  const end = tail(a);
  if (end.length >= 3 && end === tail(b)) return true;
  const grams = (text: string) => {
    const chars = Array.from(normalize(text));
    return new Set(chars.slice(1).map((ch, i) => chars[i] + ch));
  };
  const x = grams(a), y = grams(b);
  let common = 0;
  for (const pair of x) if (y.has(pair)) common++;
  return common > 0 && common / (x.size + y.size - common) >= 0.35;
}

const attitudeShift = /(?:态度|语气|神色|目光|语调|立场|情绪|戒心|敌意|心情|笑意|脸色|眼神|表情).{0,10}(?:变|转|松|软|缓|柔|冷|沉|坚定|动摇|消退|淡|温和|放下|加深)|(?:放下|卸下|放松)(?:了)?(?:戒备|戒心|防备)|改口|转而(?:同意|反对|支持)|开始(?:相信|信任|怀疑|动摇)|不再(?:犹豫|怀疑|坚持|反对)|终于(?:松口|释然|坦白|点头)|(?:脸红|心软|动摇|释然|松了口气|改变主意|露出笑意|眼眶红了|放软声音|迟疑了|改变立场)/;

export function assessNarrativeView(view: NarrativeView): NarrativeAssessment {
  const recent = view.recentVisibleTurns.filter(t => t.role === 'assistant').slice(-3);
  const last = recent.at(-1)?.text.slice(-1024).trim() ?? '';
  const playerDecisionPending = /(?:[?？]|(?:你|您)(?:来)?(?:选哪个|决定|选吧|拿主意|来选)|等(?:待)?你(?:的)?(?:回答|答复|回应|选择|决定)|请选择|(?:你选|你要|你想|是)[^。！？\n]{1,28}还是[^。！？\n]{1,28})[。！!\s”’」』"']*$/.test(last);
  const result: NarrativeAssessment = {
    inputKind: classifyNarrativeInput(view.queryText, view.generationKind),
    progress: 'unknown', repetition: 'unknown', playerDecisionPending,
  };
  if (!view.extractionCurrent || recent.length < 2 || recent.slice(-2).some(t => !t.extracted)) return result;
  const turns = recent.filter(t => t.extracted);
  const scenes = new Set(turns.map(t => t.sceneTag).filter(Boolean));
  const changed = scenes.size > 1 || turns.some(t => t.changes?.length || attitudeShift.test(t.text.slice(-1024)));
  result.progress = changed ? 'changed' : 'stable';
  const previous = turns.at(-2)!.text.slice(-1024);
  if (normalize(previous).length >= 2 && normalize(last).length >= 2) {
    result.repetition = !changed && repeated(previous, last) ? 'high' : 'low';
  }
  return result;
}

const short = (text: string, max: number) => Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, max).join('');
const plain = {
  follow_through: '承接当前动作，写出直接可见的反馈或小变化，在下一处需玩家表态前停下。',
  compress: '略过重复描写与原地试探，推进到下一个可见变化，将下一步选择留给玩家。',
  offer: '顺势提出一个可回应的具体下一步，将决定权留给玩家。',
  verify: '由当事人就眼下疑点提出可核实的下一步，等玩家回应。',
};

function directive(kind: NarrativeBeatKind, refs: string[], focus?: string): NarrativeBeatDirective | null {
  const stopAt = kind === 'offer' || kind === 'verify' ? 'player_choice' : 'observable_change';
  for (const limit of [16, 12, 0]) {
    const subject = focus && limit ? short(focus, limit) : '';
    const line = subject && kind === 'offer' ? `结合已到期的「${subject}」，由当事人顺势提出可回应的下一步，留给玩家决定。`
      : subject && kind === 'verify' ? `围绕「${subject}」，由当事人用询问或核实推进一步，把回应与选择留给玩家。`
      : plain[kind];
    const promptText = '@BEAT\n' + line;
    const estimatedTokens = estimateTokens(promptText);
    if (estimatedTokens <= 64) return { kind, evidenceRefs: [...new Set(refs)], stopAt, promptText, estimatedTokens };
  }
  return null;
}

const due = (loop: NarrativeAuthorizedLoop) => loop.status === 'ready' || loop.status === 'overdue';
const doubts = (view: NarrativeView) => [...view.beliefTensions, ...view.secondOrderMeta];

export function selectNarrativeBeat(view: NarrativeView, assessment = assessNarrativeView(view)): NarrativeBeatDirective | null {
  const { inputKind, progress, repetition } = assessment;
  if (view.isHistoricalQuery || view.hasRerollAnchor || view.hasHighPriorityCovenant
    || inputKind === 'explicit' || inputKind === 'uncertain') return null;
  const compress = progress === 'stable' && repetition === 'high';
  const turns = view.recentVisibleTurns.filter(t => t.role === 'assistant').slice(-2).map(t => 'f' + t.floorId);
  if (view.generationKind === 'continue') return directive(compress ? 'compress' : 'follow_through', turns);
  const tensions = doubts(view);
  const ready = view.loops.filter(due);
  for (const loop of ready) {
    const linked = tensions.find(t => t.claimId === loop.eventId || t.claimId === loop.loopId || t.relatedEventIds?.includes(loop.eventId));
    if (linked) return directive('verify', [loop.eventId, linked.claimId], linked.claim);
  }
  if (ready.length) return directive('offer', [ready[0].eventId], ready[0].description);
  if (inputKind === 'continue' && tensions.length && progress !== 'changed') {
    return directive('verify', [tensions[0].claimId], tensions[0].claim);
  }
  if (compress) return directive('compress', turns);
  return inputKind === 'continue' && progress === 'stable' ? directive('follow_through', turns) : null;
}

export function buildActionHints(view: NarrativeView, assessment = assessNarrativeView(view)): ActionHintItem[] {
  const hints: ActionHintItem[] = [];
  const seen = new Set<string>();
  function add(kind: ActionHintItem['kind'], source: string, label: string, draft: string) {
    if (seen.has(source)) return;
    seen.add(source);
    hints.push({ id: source ? kind + ':' + source : kind, kind, label, draft, evidenceRefs: source ? [source] : [] });
  }
  for (const { id, title, signal, mode } of view.covenants) {
    if (mode === 'respond') add('covenant', id, `回应默契「${title}」`, signal
      ? `我顺着刚才的暗号「${signal}」作出约定回应，留意对方接下来的反应。`
      : '我接住刚才的默契试探，按彼此约定作出回应，留意对方神色。');
    else add('covenant', id, `动用默契「${title}」`, signal
      ? `我借眼下时机轻声带出彼此约定的暗号「${signal}」，看看对方是否会意。`
      : '我借眼下时机提起彼此的私下默契，观察对方如何回应。');
    if (hints.length === 3) return hints;
  }
  for (const loop of view.loops) {
    if (!due(loop)) continue;
    const shortDesc = short(loop.description, 16);
    add('commitment', loop.eventId, `${loop.status === 'ready' ? '推进' : '确认'}「${shortDesc}」`,
      `我顺势提起先前关于「${shortDesc}」的约定，问问眼下是否可以先落实第一步。`);
    if (hints.length === 3) return hints;
  }
  for (const { claimId, claim } of doubts(view)) {
    const shortClaim = short(claim, 16);
    add('verify', claimId, `核实「${shortClaim}」`, `我没有急着表态，只顺着刚才的话头追问「${shortClaim}」相关的细节，先核实清楚再做决定。`);
    if (hints.length === 3) return hints;
  }
  if (hints.length < 2 && assessment.progress !== 'unknown') {
    add('follow_through', '', '先观望并追问打算', '我暂不急着拍板，先问对方接下来打算怎么安排，再看情况表态。');
  }
  return hints;
}

export function evaluateNarrativePacing(view: NarrativeView): NarrativePacingSummary {
  const assessment = assessNarrativeView(view);
  return {
    audienceIds: [...view.audienceIds], asOfFloor: view.asOfFloor,
    latestExtractedFloor: view.latestExtractedFloor, extractionCurrent: view.extractionCurrent,
    assessment, beat: selectNarrativeBeat(view, assessment), hints: buildActionHints(view, assessment),
  };
}

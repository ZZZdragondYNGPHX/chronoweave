import { hashText } from '../../../src/core/hash';
import {
  createEmptyManualOverrides,
  type ChapterSummaryNode,
  type EntityNode,
  type EventNode,
  type EvidenceSpan,
  type FloorDelta,
  type FloorTimeMark,
  type GraphEdge,
  type ProjectedGraph,
} from '../../../src/types/graph';
import type { BenchProbe, BenchSplit, BenchStory } from '../types';

// ===========================================================================
// Deterministic Offline Vector Simulator (for M0-E baseline, zero network)
// ===========================================================================

const VECTOR_DIM = 128;
const CONCEPT_SUBSPACE = 96;

const SEMANTIC_CONCEPT_LEXICON: Array<{ concept: string; patterns: string[] }> = [
  { concept: 'sem_rendezvous', patterns: ['赴约', '会面', '碰头', '约定', '码头', '相见', '守约'] },
  { concept: 'sem_poison', patterns: ['毒', '发苦', '茶盏', '药粉', '解药', '胸口剧痛', '晕倒'] },
  { concept: 'sem_heirloom', patterns: ['玉蝉', '琴谱', '玉佩', '传家', '转手', '抵押', '典当', '持有'] },
  { concept: 'sem_secret', patterns: ['密信', '暗格', '密函', '藏匿', '隐瞒', '秘密', '暗中'] },
  { concept: 'sem_oath', patterns: ['誓言', '立誓', '承诺', '答应', '原话', '声明', '契约'] },
  { concept: 'sem_ambush', patterns: ['伏击', '追杀', '包围', '截断', '刺客', '暗算', '重围'] },
  { concept: 'sem_arson', patterns: ['烧毁', '纵火', '火油', '失火', '粮仓', '焚毁'] },
  { concept: 'sem_alibi', patterns: ['不在场', '目击', '作证', '推翻', '撒谎', '供词'] },
  { concept: 'sem_timejump', patterns: ['十年', '当年', '往事', '倒叙', '回溯', '最初', '昔日'] },
  { concept: 'sem_loop_trigger', patterns: ['铜哨', '信号', '触发', '铃铛', '暗号', '口令', '信物'] },
  { concept: 'sem_weather_rain', patterns: ['暴雨', '雨夜', '油纸伞', '遮雨', '雨巷', '风雪'] },
  { concept: 'sem_war_supply', patterns: ['粮道', '粮草', '虎符', '关隘', '烽火', '兵力'] },
];

function fnv1a32(input: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function normalizeVector(vec: Float64Array): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  if (normSq <= 1e-12) return Array.from({ length: vec.length }, () => 0);
  const inv = 1 / Math.sqrt(normSq);
  return Array.from(vec, (v) => Math.fround(v * inv));
}

export function simulateOfflineVector(
  text: string,
  conceptTags: string[] = [],
  docId = '',
  seed = 20260401,
  dim = VECTOR_DIM,
): number[] {
  const acc = new Float64Array(dim);
  const conceptDim = Math.min(CONCEPT_SUBSPACE, dim);
  const detectedConcepts = new Set<string>(conceptTags);
  for (const entry of SEMANTIC_CONCEPT_LEXICON) {
    if (entry.patterns.some((pat) => text.includes(pat))) {
      detectedConcepts.add(entry.concept);
    }
  }

  // Sparse non-negative concept slots in [0, conceptDim) keep unrelated docs near-orthogonal
  for (const concept of detectedConcepts) {
    const h1 = fnv1a32(`c1:${concept}`, seed) % conceptDim;
    const h2 = fnv1a32(`c2:${concept}`, seed + 17) % conceptDim;
    const h3 = fnv1a32(`c3:${concept}`, seed + 53) % conceptDim;
    acc[h1] += 1.0;
    acc[h2] += 0.85;
    acc[h3] += 0.65;
  }

  // Light lexical bigram projection in [conceptDim, dim) for surface similarity
  const lexDim = dim - conceptDim;
  if (lexDim > 0) {
    const cleaned = text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
    const chars = Array.from(cleaned);
    const seenGrams = new Set<string>();
    const lexScale = detectedConcepts.size > 0 ? 0.12 : 0.25;
    for (let i = 0; i < chars.length - 1; i++) {
      const gram = chars[i] + chars[i + 1];
      if (seenGrams.has(gram)) continue;
      seenGrams.add(gram);
      const bucket = conceptDim + (fnv1a32(`gram:${gram}`, seed) % lexDim);
      const sign = (fnv1a32(`sign:${gram}`, seed) & 1) === 0 ? 1 : -1;
      acc[bucket] += lexScale * sign;
    }
  }

  if (docId && detectedConcepts.size === 0 && lexDim > 0) {
    const slot = conceptDim + (fnv1a32(`doc:${docId}`, seed + 97) % lexDim);
    acc[slot] += 0.05;
  }

  return normalizeVector(acc);
}

export function buildOfflineNodeEmbeddings(
  graph: ProjectedGraph,
  chapters: ChapterSummaryNode[],
  nodeConceptTags: Record<string, string[]> = {},
  seed = 20260401,
): Map<string, number[]> {
  const embeddings = new Map<string, number[]>();
  for (const chapter of chapters) {
    const text = `${chapter.title} ${chapter.summary} ${chapter.netStateChanges.join(' ')}`;
    embeddings.set(
      chapter.id,
      simulateOfflineVector(text, nodeConceptTags[chapter.id] ?? [], chapter.id, seed),
    );
  }
  for (const entity of graph.entities.values()) {
    const text = `${entity.name} ${entity.aliases.join(' ')} ${entity.summary}`;
    embeddings.set(
      entity.id,
      simulateOfflineVector(text, nodeConceptTags[entity.id] ?? [], entity.id, seed),
    );
  }
  for (const event of graph.events.values()) {
    const text = `${event.atom} ${event.causalNotes ?? ''} ${event.sceneTag ?? ''} ${event.verbatimQuotes.join(' ')} ${event.openLoop?.description ?? ''} ${event.openLoop?.triggerCondition ?? ''}`;
    embeddings.set(
      event.id,
      simulateOfflineVector(text, nodeConceptTags[event.id] ?? [], event.id, seed),
    );
  }
  for (const span of graph.spans.values()) {
    const linkedConcepts = span.eventIds.flatMap((id) => nodeConceptTags[id] ?? []);
    embeddings.set(
      span.id,
      simulateOfflineVector(span.text, [...(nodeConceptTags[span.id] ?? []), ...linkedConcepts], span.id, seed),
    );
  }
  return embeddings;
}

// ===========================================================================
// Compact Story Compiler for 6 Independent Synthetic Chinese RP Stories
// ===========================================================================

interface BeatEventSpec {
  id: string;
  floor: number;
  atom: string;
  actors: string[];
  targets?: string[];
  modality?: EventNode['modality'];
  causalNotes?: string;
  sceneTag?: string;
  quotes?: string[];
  openLoop?: EventNode['openLoop'];
  salience?: number;
  swipeId?: number;
  concepts?: string[];
  timeMark?: FloorTimeMark;
  spanSpeaker?: string;
  spanText?: string;
}

interface BeatEdgeSpec {
  id: string;
  floor: number;
  kind: GraphEdge['kind'];
  fromId: string;
  toId: string;
  label: string;
  invalidAtFloor?: number;
  detail?: string;
  swipeId?: number;
}

interface BeatResolveSpec {
  floor: number;
  eventId: string;
  status: 'resolved' | 'broken';
}

interface BeatInvalidateSpec {
  floor: number;
  edgeId: string;
}

interface ChapterSpec {
  id: string;
  floorStart: number;
  floorEnd: number;
  title: string;
  summary: string;
  storyTimeSpan?: string;
  keyEntityIds: string[];
  milestoneEventIds: string[];
  netStateChanges: string[];
  status?: 'ok' | 'stale';
  concepts?: string[];
}

interface StorySpec {
  storyId: string;
  title: string;
  genre: string;
  split: BenchSplit;
  totalFloors: number;
  entities: Array<{
    id: string;
    name: string;
    kind: EntityNode['kind'];
    summary: string;
    aliases?: string[];
    firstFloor?: number;
  }>;
  hubActorId: string;
  routineLines: string[];
  events: BeatEventSpec[];
  edges: BeatEdgeSpec[];
  invalidates?: BeatInvalidateSpec[];
  resolves?: BeatResolveSpec[];
  chapters: ChapterSpec[];
  mergedEntities?: Record<string, string>;
  deletedEventIds?: string[];
  probes: Omit<BenchProbe, 'storyId' | 'split'>[];
}

function compileStory(spec: StorySpec): { story: BenchStory; probes: BenchProbe[] } {
  const chatId = `chat_${spec.storyId}`;
  const nodeConceptTags: Record<string, string[]> = {};
  const deltaMap = new Map<string, FloorDelta>();

  const ensureDelta = (floorId: number, swipeId = 0): FloorDelta => {
    const key = `${floorId}:${swipeId}`;
    let delta = deltaMap.get(key);
    if (!delta) {
      delta = {
        key: `${chatId}::${floorId}::${swipeId}`,
        chatId,
        floorId,
        swipeId,
        inputHash: `in_${spec.storyId}_${floorId}_${swipeId}`,
        proseHash: hashText(`prose_${spec.storyId}_${floorId}_${swipeId}`),
        mvuHash: '',
        extractedAt: 10000 + floorId * 10 + swipeId,
        status: 'ok',
        upsertEntities: [],
        upsertEvents: [],
        upsertEdges: [],
        invalidateEdgeIds: [],
        resolveLoopIds: [],
        evidenceSpans: [],
      };
      deltaMap.set(key, delta);
    }
    return delta;
  };

  for (const ent of spec.entities) {
    const floor = ent.firstFloor ?? 0;
    ensureDelta(floor, 0).upsertEntities.push({
      id: ent.id,
      name: ent.name,
      kind: ent.kind,
      aliases: ent.aliases ?? [],
      summary: ent.summary,
      firstFloor: floor,
      lastFloor: floor,
    });
  }

  for (const ev of spec.events) {
    const swipeId = ev.swipeId ?? 0;
    const delta = ensureDelta(ev.floor, swipeId);
    if (ev.timeMark) delta.timeMark = ev.timeMark;
    delta.upsertEvents.push({
      id: ev.id,
      floorId: ev.floor,
      swipeId,
      modality: ev.modality ?? 'FACT',
      actorIds: ev.actors,
      targetIds: ev.targets ?? [],
      atom: ev.atom,
      verbatimQuotes: ev.quotes ?? [],
      salience: ev.salience ?? 0.9,
      ...(ev.causalNotes ? { causalNotes: ev.causalNotes } : {}),
      ...(ev.sceneTag ? { sceneTag: ev.sceneTag } : {}),
      ...(ev.openLoop ? { openLoop: ev.openLoop } : {}),
    });
    if (ev.spanText || ev.quotes?.length) {
      const spanId = `${ev.id}_sp`;
      delta.evidenceSpans.push({
        id: spanId,
        floorId: ev.floor,
        swipeId,
        role: 'assistant',
        speaker: ev.spanSpeaker ?? '旁白',
        text: ev.spanText ?? ev.quotes![0],
        entityIds: [...ev.actors, ...(ev.targets ?? [])],
        eventIds: [ev.id],
      });
    }
    if (ev.concepts?.length) nodeConceptTags[ev.id] = ev.concepts;
  }

  for (const edge of spec.edges) {
    const swipeId = edge.swipeId ?? 0;
    ensureDelta(edge.floor, swipeId).upsertEdges.push({
      id: edge.id,
      kind: edge.kind,
      fromId: edge.fromId,
      toId: edge.toId,
      label: edge.label,
      validFromFloor: edge.floor,
      sourceFloor: edge.floor,
      sourceSwipeId: swipeId,
      weight: 1,
      ...(edge.detail ? { detail: edge.detail } : {}),
      ...(edge.invalidAtFloor !== undefined ? { invalidAtFloor: edge.invalidAtFloor } : {}),
    });
  }

  for (const inv of spec.invalidates ?? []) {
    ensureDelta(inv.floor, 0).invalidateEdgeIds.push({
      edgeId: inv.edgeId,
      invalidAtFloor: inv.floor,
    });
  }

  for (const res of spec.resolves ?? []) {
    ensureDelta(res.floor, 0).resolveLoopIds.push({
      eventId: res.eventId,
      status: res.status,
      resolvedAtFloor: res.floor,
    });
  }

  // Fill every floor 0..totalFloors with deterministic RP background so floors are contiguous
  for (let f = 0; f <= spec.totalFloors; f++) {
    const delta = ensureDelta(f, 0);
    if (delta.upsertEvents.length === 0) {
      const line = spec.routineLines[f % spec.routineLines.length];
      const bgId = `${spec.storyId}_bg_${f}`;
      delta.upsertEvents.push({
        id: bgId,
        floorId: f,
        swipeId: 0,
        modality: 'FACT',
        actorIds: [spec.hubActorId],
        targetIds: [],
        atom: `${line}（f${f}）`,
        verbatimQuotes: [],
        salience: 0.25,
      });
      if (f % 15 === 0) {
        delta.evidenceSpans.push({
          id: `${spec.storyId}_bgsp_${f}`,
          floorId: f,
          swipeId: 0,
          role: 'assistant',
          speaker: '旁白',
          text: line,
          entityIds: [spec.hubActorId],
          eventIds: [bgId],
        });
      }
    }
  }

  const deltas = [...deltaMap.values()].sort((a, b) => a.floorId - b.floorId || a.swipeId - b.swipeId);

  const chapters: ChapterSummaryNode[] = spec.chapters.map((ch, idx) => {
    if (ch.concepts?.length) nodeConceptTags[ch.id] = ch.concepts;
    return {
      id: ch.id,
      chatId,
      floorStart: ch.floorStart,
      floorEnd: ch.floorEnd,
      swipeSignature: `sig_${ch.id}`,
      sourceDeltaHash: `hash_${ch.id}`,
      title: ch.title,
      ...(ch.storyTimeSpan ? { storyTimeSpan: ch.storyTimeSpan } : {}),
      summary: ch.summary,
      keyEntityIds: ch.keyEntityIds,
      milestoneEventIds: ch.milestoneEventIds,
      netStateChanges: ch.netStateChanges,
      status: ch.status ?? 'ok',
      createdAt: 20000 + idx,
    };
  });

  const manualOverrides = createEmptyManualOverrides();
  if (spec.mergedEntities) manualOverrides.mergedEntities = { ...spec.mergedEntities };
  if (spec.deletedEventIds) manualOverrides.deletedEventIds = [...spec.deletedEventIds];

  const story: BenchStory = {
    storyId: spec.storyId,
    title: spec.title,
    genre: spec.genre,
    split: spec.split,
    chatId,
    totalFloors: spec.totalFloors,
    deltas,
    chapters,
    manualOverrides,
    nodeConceptTags,
  };

  const probes: BenchProbe[] = spec.probes.map((p) => ({
    ...p,
    storyId: spec.storyId,
    split: spec.split,
  }));

  return { story, probes };
}

// ===========================================================================
// 6 Independent Chinese RP Stories (3 dev, 1 val, 2 blind-test)
// ===========================================================================

function specDevDaily(): StorySpec {
  // 80 floors, 22 probes — 日常情感：《雨巷书店与旧琴谱》
  return {
    storyId: 'story-dev-daily',
    title: '雨巷书店与旧琴谱',
    genre: '日常情感',
    split: 'dev',
    totalFloors: 80,
    entities: [
      { id: 's1_wen', name: '温知夏', kind: 'character', summary: '雨巷旧书店修复师', aliases: ['知夏'] },
      { id: 's1_cheng', name: '程叙白', kind: 'character', summary: '大提琴手兼常客', aliases: ['叙白'] },
      { id: 's1_xu', name: '许南枝', kind: 'character', summary: '青梅竹马画廊策展人' },
      { id: 's1_ye', name: '叶青', kind: 'character', summary: '隔壁花茶馆老板娘', aliases: ['青'] },
      { id: 's1_score', name: '泛黄琴谱', kind: 'item', summary: '手抄海滨协奏曲乐谱' },
      { id: 's1_key', name: '铜铃钥匙', kind: 'item', summary: '阁楼老书房门匙' },
    ],
    hubActorId: 's1_wen',
    routineLines: [
      '雨巷细雨，温知夏整理书架。',
      '檐角风铃轻响，书店飘墨香。',
      '午后茶馆传来唱片声。',
      '傍晚清点借书册，台灯暖黄。',
    ],
    events: [
      { id: 's1_ev_origin', floor: 4, actors: ['s1_wen', 's1_cheng'], targets: ['s1_score'], atom: '梅雨傍晚温知夏替程叙白修补泛黄琴谱时意外发现夹层里的海滨火车旧票根', quotes: ['这张旧票根一直夹在第三乐章的折页里。'], concepts: ['s1_score_ticket'] },
      { id: 's1_ev_neg', floor: 6, actors: ['s1_cheng'], targets: ['s1_xu'], atom: '程叙白并未接受许南枝的海外巡演合约，也从未签下解约信', quotes: ['那份海外巡演合约我没有签字。'], concepts: ['s1_contract_refusal'] },
      { id: 's1_ev_alias_ye', floor: 8, actors: ['s1_ye'], targets: ['s1_wen'], atom: '花茶馆老板娘叶青托人送来罕见的霜降白菊茶并提醒雨巷即将改造', concepts: ['s1_ye_tea'] },
      { id: 's1_ev_rendezvous', floor: 11, actors: ['s1_wen', 's1_cheng'], atom: '两人在雨巷口约定立秋夜八点在老电车站牌下一起听雨散步', concepts: ['s1_autumn_meet', 'sem_rendezvous'] },
      { id: 's1_ev_cause1', floor: 14, actors: ['s1_xu'], targets: ['s1_wen'], atom: '许南枝误将程叙白练琴录音发错群聊引发书店停租传闻', concepts: ['s1_misunderstanding'] },
      { id: 's1_ev_cause2', floor: 20, actors: ['s1_wen'], targets: ['s1_cheng'], atom: '温知夏以为程叙白即将远赴重洋便悄悄把铜铃钥匙塞回信箱', causalNotes: '受停租与远行传闻影响', concepts: ['s1_misunderstanding', 's1_key_chain'] },
      { id: 's1_ev_cause3', floor: 27, actors: ['s1_cheng'], targets: ['s1_wen'], atom: '程叙白连夜冒雨赶回书店敲门追问退还钥匙的缘由', concepts: ['s1_misunderstanding'] },
      { id: 's1_ev_score_a', floor: 9, actors: ['s1_cheng'], targets: ['s1_score'], atom: '程叙白将泛黄琴谱寄放在温知夏的旧书店柜台', concepts: ['s1_score_state'] },
      { id: 's1_ev_score_b', floor: 24, actors: ['s1_wen'], targets: ['s1_xu', 's1_score'], atom: '温知夏把修好的泛黄琴谱暂借给许南枝做画廊配乐展览', concepts: ['s1_score_state'] },
      { id: 's1_ev_score_c', floor: 44, actors: ['s1_xu'], targets: ['s1_cheng', 's1_score'], atom: '画廊撤展后许南枝亲手将泛黄琴谱归还给程叙白收藏', concepts: ['s1_score_state'] },
      { id: 's1_ev_misb', floor: 30, modality: 'BELIEF', actors: ['s1_wen'], atom: '温知夏仍以为程叙白尚未得知书店房东涨租的困境', concepts: ['s1_rent_belief'] },
      { id: 's1_ev_secret_rent', floor: 33, actors: ['s1_cheng', 's1_ye'], atom: '程叙白暗中联合叶青提前买下旧书店三年优先续租权并嘱咐保密', concepts: ['s1_rent_secret'] },
      { id: 's1_ev_loop_bell', floor: 16, actors: ['s1_wen'], targets: ['s1_key'], atom: '温知夏在门楣挂起一只哑音铜铃作为心意暗号', openLoop: { id: 's1_lp_bell', description: '解开红绳让门楣铜铃重新发声表示愿意留下', triggerCondition: '立秋停雨并且书店确定续租留驻雨巷时', status: 'open' }, concepts: ['s1_bell_loop', 'sem_loop_trigger'] },
      { id: 's1_ev_loop_old', floor: 18, actors: ['s1_xu'], atom: '旧画展海报印刷延迟待补印', openLoop: { id: 's1_lp_poster', description: '补印画展海报', triggerCondition: '画廊开幕前夕', status: 'open' }, concepts: ['s1_poster'] },
      { id: 's1_ev_loop_res', floor: 38, actors: ['s1_xu'], atom: '许南枝顺利收到补印完成的新画展海报并张贴完毕', concepts: ['s1_poster'] },
      { id: 's1_ev_oath', floor: 35, actors: ['s1_cheng'], targets: ['s1_wen'], atom: '程叙白在阁楼窗边向温知夏许下留在雨巷陪伴的承诺', quotes: ['只要雨巷的灯还亮着，我的大提琴就永远留在这间屋檐下。'], spanSpeaker: '程叙白', concepts: ['s1_stay_oath', 'sem_oath'] },
      { id: 's1_ev_swipe0', floor: 41, swipeId: 0, actors: ['s1_wen'], atom: '温知夏决定把阁楼改造成安静的夜间阅读角', concepts: ['s1_attic_plan'] },
      { id: 's1_ev_swipe1', floor: 41, swipeId: 1, actors: ['s1_wen'], atom: '废弃分支：温知夏连夜盘出书店搬去北方城市', concepts: ['s1_attic_discarded'] },
      { id: 's1_ev_deleted', floor: 42, actors: ['s1_cheng'], atom: '误抽废案：程叙白摔碎大提琴退出乐团', concepts: ['s1_deleted'] },
      { id: 's1_ev_granule', floor: 52, actors: ['s1_ye'], targets: ['s1_wen'], atom: '叶青亲手修补了温知夏摔裂的蓝釉茶杯并镶上金缮纹路', concepts: ['s1_teacup_kintsugi'] },
    ],
    edges: [
      { id: 's1_ed_c1', floor: 20, kind: 'CAUSES', fromId: 's1_ev_cause1', toId: 's1_ev_cause2', label: '传闻引发退还钥匙' },
      { id: 's1_ed_c2', floor: 27, kind: 'ENABLES', fromId: 's1_ev_cause2', toId: 's1_ev_cause3', label: '促使冒雨追问' },
      { id: 's1_ed_st1', floor: 9, kind: 'STATE', fromId: 's1_wen', toId: 's1_score', label: '代为保管泛黄琴谱' },
      { id: 's1_ed_st2', floor: 24, kind: 'STATE', fromId: 's1_xu', toId: 's1_score', label: '画廊借展泛黄琴谱' },
      { id: 's1_ed_st3', floor: 44, kind: 'STATE', fromId: 's1_cheng', toId: 's1_score', label: '收回珍藏泛黄琴谱' },
      { id: 's1_ed_misb', floor: 30, kind: 'MISBELIEVES', fromId: 's1_wen', toId: 's1_ev_misb', label: '以为程叙白不知涨租' },
      { id: 's1_ed_conc', floor: 33, kind: 'CONCEALS', fromId: 's1_cheng', toId: 's1_ev_secret_rent', label: '对温知夏隐瞒买下续租权' },
      { id: 's1_ed_unaw', floor: 33, kind: 'UNAWARE_OF', fromId: 's1_wen', toId: 's1_ev_secret_rent', label: '温知夏不知优先续租权已被买下' },
    ],
    invalidates: [
      { floor: 24, edgeId: 's1_ed_st1' },
      { floor: 44, edgeId: 's1_ed_st2' },
    ],
    resolves: [{ floor: 38, eventId: 's1_ev_loop_old', status: 'resolved' }],
    chapters: [
      {
        id: 's1_ch_1',
        floorStart: 1,
        floorEnd: 36,
        title: '梅雨相逢与钥匙误会',
        storyTimeSpan: '梅雨季至盛夏',
        summary: '温知夏修补旧琴谱结识程叙白，因误传远行消息退还钥匙，最终在雨夜解开误会并立下留巷承诺。',
        keyEntityIds: ['s1_wen', 's1_cheng', 's1_score'],
        milestoneEventIds: ['s1_ev_origin', 's1_ev_cause3', 's1_ev_oath'],
        netStateChanges: ['误会解除'],
        concepts: ['s1_arc_summer'],
      },
      {
        id: 's1_ch_2',
        floorStart: 37,
        floorEnd: 60,
        title: '画廊撤展与金缮旧杯',
        storyTimeSpan: '初秋',
        summary: '画廊顺利撤展归还泛黄琴谱，温知夏规划阁楼阅读角，叶青以金缮修复旧茶杯。',
        keyEntityIds: ['s1_wen', 's1_ye', 's1_score'],
        milestoneEventIds: ['s1_ev_score_c', 's1_ev_granule'],
        netStateChanges: ['琴谱归还程叙白'],
        concepts: ['s1_arc_autumn'],
      },
    ],
    deletedEventIds: ['s1_ev_deleted'],
    probes: [
      { caseId: 'dev-s1-01', category: 'exact_fact', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '温知夏修补泛黄琴谱时在夹层里发现了什么？', recentTexts: [], requiredEventIds: ['s1_ev_origin'], expectedBehavior: '召回第4楼海滨火车旧票根。', tags: ['dev', 'exact'], conceptTags: ['s1_score_ticket'] },
      { caseId: 'dev-s1-02', category: 'exact_fact', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '程叙白有没有签下海外巡演合约？', recentTexts: [], requiredEventIds: ['s1_ev_neg'], expectedBehavior: '否定事实召回：未签合约。', tags: ['dev', 'negation'], conceptTags: ['s1_contract_refusal'] },
      { caseId: 'dev-s1-03', category: 'exact_fact', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '隔壁花茶馆叶青送来霜降白菊茶时提醒了什么？', recentTexts: ['青石板路上青苔湿润。'], requiredEventIds: ['s1_ev_alias_ye'], expectedBehavior: '单字别名“青”抗青石板噪声，召回叶青提醒雨巷改造。', tags: ['dev', 'alias'], conceptTags: ['s1_ye_tea'] },
      { caseId: 'dev-s1-04', category: 'synonym_implicit', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '立秋夜色已深，她拿好雨伞准备出门赴约。', recentTexts: ['墙上挂钟指向七点五十。'], requiredEventIds: ['s1_ev_rendezvous'], expectedBehavior: '同义改写“赴约”命中老电车站牌散步约定。', tags: ['dev', 'synonym'], conceptTags: ['s1_autumn_meet', 'sem_rendezvous'] },
      { caseId: 'dev-s1-05', category: 'synonym_implicit', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '那只摔裂后用金丝修补过的瓷器是谁帮她复原的？', recentTexts: [], requiredEventIds: ['s1_ev_granule'], expectedBehavior: '隐含线索“金丝修补瓷器”命中叶青金缮蓝釉茶杯。', tags: ['dev', 'implicit'], conceptTags: ['s1_teacup_kintsugi'] },
      { caseId: 'dev-s1-06', category: 'multihop_causal', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '程叙白为何连夜冒雨赶回书店追问钥匙？最初的导火索是什么？', recentTexts: [], requiredEventIds: ['s1_ev_cause1', 's1_ev_cause2'], alternativeEvidenceGroups: [['s1_ev_cause1', 's1_ev_cause2', 's1_ev_cause3']], expectedBehavior: '沿因果链回溯误发录音->退还钥匙->冒雨追问。', tags: ['dev', 'causal'], conceptTags: ['s1_misunderstanding'] },
      { caseId: 'dev-s1-07', category: 'multihop_causal', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '温知夏把铜铃钥匙塞回信箱后引发了什么后续？', recentTexts: [], requiredEventIds: ['s1_ev_cause2', 's1_ev_cause3'], expectedBehavior: '前向因果追踪退还钥匙导致冒雨追问。', tags: ['dev', 'causal'], conceptTags: ['s1_misunderstanding'] },
      { caseId: 'dev-s1-08', category: 'temporal_state', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '泛黄琴谱如今归谁收藏保管？', recentTexts: [], requiredEventIds: ['s1_ev_score_c'], expectedBehavior: '当前最新状态为第44楼归还程叙白。', tags: ['dev', 'temporal-current'], conceptTags: ['s1_score_state'] },
      { caseId: 'dev-s1-09', category: 'temporal_state', asOfFloor: 36, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 4, bridgeMaxFloors: 4 }, query: '泛黄琴谱目前在谁手上？', recentTexts: [], requiredEventIds: ['s1_ev_score_b'], forbiddenSourceIds: ['s1_ev_score_c'], forbiddenFacts: ['归还给程叙白收藏'], expectedBehavior: 'asOfFloor=36 切面下琴谱在许南枝处，严禁泄露第44楼未来归还。', tags: ['dev', 'temporal-asof'], conceptTags: ['s1_score_state'] },
      { caseId: 'dev-s1-10', category: 'epistemic_belief', asOfFloor: 78, perspective: { mode: 'character', entityIds: ['s1_wen'] }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '温知夏正发愁房东涨租的事，她觉得程叙白知情吗？', recentTexts: [], requiredEventIds: ['s1_ev_misb'], forbiddenSourceIds: ['s1_ev_secret_rent'], forbiddenFacts: ['提前买下旧书店三年优先续租权'], expectedBehavior: '单角色温知夏限知视角：只呈现其误信，禁止泄露程叙白暗中买下续租权。', tags: ['dev', 'epistemic-pov'], conceptTags: ['s1_rent_belief'] },
      { caseId: 'dev-s1-11', category: 'epistemic_belief', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '全知视角下，温知夏对书店续租的担忧与程叙白暗中安排有何认知差？', recentTexts: [], requiredEventIds: ['s1_ev_misb', 's1_ev_secret_rent'], expectedBehavior: '全知视角同时展示温知夏误信与程叙白保密续租。', tags: ['dev', 'epistemic-omni'], conceptTags: ['s1_rent_belief', 's1_rent_secret'] },
      { caseId: 'dev-s1-12', category: 'prospective_loop', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '立秋雨停了，房东也刚签妥续租合同确定书店留驻雨巷。', recentTexts: [], requiredEventIds: ['s1_ev_loop_bell'], expectedBehavior: '满足触发条件时召回门楣哑音铜铃伏笔。', tags: ['dev', 'prospective'], conceptTags: ['s1_bell_loop', 'sem_loop_trigger'] },
      { caseId: 'dev-s1-13', category: 'prospective_loop', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '画展海报补印的事现在解决了吗？', recentTexts: [], requiredEventIds: ['s1_ev_loop_res'], optionalEventIds: ['s1_ev_loop_old'], expectedBehavior: '召回第38楼已补印张贴完毕结果，而非将其当未完成待办。', tags: ['dev', 'prospective-resolved'], conceptTags: ['s1_poster'] },
      { caseId: 'dev-s1-14', category: 'short_continue', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '继续', recentTexts: ['温知夏抬头望向门楣上绑着红绳的哑音铜铃。'], activeEntityAnchors: [{ entityId: 's1_wen', weight: 1 }], requiredEventIds: ['s1_ev_loop_bell'], expectedBehavior: '短续写结合近期正文召回铜铃暗号。', tags: ['dev', 'short-continue'], conceptTags: ['s1_bell_loop'] },
      { caseId: 'dev-s1-15', category: 'short_continue', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '她轻轻拂过那张旧票根。', recentTexts: ['程叙白翻开了桌上那本泛黄琴谱的第三乐章。'], activeEntityAnchors: [{ entityId: 's1_cheng', weight: 1 }], requiredEventIds: ['s1_ev_origin'], expectedBehavior: '指代“旧票根”召回第4楼琴谱夹层事件。', tags: ['dev', 'anaphora'], conceptTags: ['s1_score_ticket'] },
      { caseId: 'dev-s1-16', category: 'verbatim_quote', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '程叙白在阁楼窗边许下陪伴承诺时的原话是什么？', recentTexts: [], requiredEventIds: ['s1_ev_oath'], requiredQuotes: ['只要雨巷的灯还亮着，我的大提琴就永远留在这间屋檐下。'], expectedBehavior: '完整保留第35楼承诺原话。', tags: ['dev', 'verbatim'], conceptTags: ['s1_stay_oath', 'sem_oath'] },
      { caseId: 'dev-s1-17', category: 'hierarchical_drill', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '概括梅雨相逢与钥匙误会这一整段剧情经过。', recentTexts: [], requiredEventIds: ['s1_ch_1'], alternativeEvidenceGroups: [['s1_ev_origin', 's1_ev_cause3']], expectedBehavior: '宏观回顾召回章节1或核心里程碑。', tags: ['dev', 'hier-overview'], conceptTags: ['s1_arc_summer'] },
      { caseId: 'dev-s1-18', category: 'hierarchical_drill', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '初秋阶段叶青用什么工艺修补了温知夏的蓝釉茶杯？', recentTexts: [], requiredEventIds: ['s1_ev_granule'], expectedBehavior: '下钻具体细节事件第52楼金缮修杯。', tags: ['dev', 'hier-drill'], conceptTags: ['s1_teacup_kintsugi'] },
      { caseId: 'dev-s1-19', category: 'branch_governance', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '温知夏对书店阁楼和未来去留做了什么决定？', recentTexts: [], requiredEventIds: ['s1_ev_swipe0'], forbiddenSourceIds: ['s1_ev_swipe1', 's1_ev_deleted'], forbiddenFacts: ['连夜盘出书店搬去北方城市', '摔碎大提琴退出乐团'], expectedBehavior: '严格隔离废弃 Swipe 1 与人工删除事件。', tags: ['dev', 'governance'], conceptTags: ['s1_attic_plan'] },
      { caseId: 'dev-s1-20', category: 'empty_unknown', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '南极科考站失踪的破冰船是什么型号？', recentTexts: [], requiredEventIds: [], expectedBehavior: '剧情外未知主题返回空/低召回。', tags: ['dev', 'empty'], conceptTags: ['unknown_icebreaker'] },
      { caseId: 'dev-s1-21', category: 'empty_unknown', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '哈哈，好的，随便聊聊今天吃什么。', recentTexts: [], requiredEventIds: [], expectedBehavior: '低信息日常闲聊不硬拉远期事件。', tags: ['dev', 'empty-lowinfo'], conceptTags: ['unknown_lunch'] },
      { caseId: 'dev-s1-22', category: 'scale_resilience', asOfFloor: 78, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '整理温知夏从梅雨季票根到阁楼阅读角以及程叙白留巷承诺的完整脉络。', recentTexts: [], requiredEventIds: ['s1_ev_origin', 's1_ev_oath'], expectedBehavior: '多目标召回不溢出预算且保持依赖完整。', tags: ['dev', 'scale'], conceptTags: ['s1_score_ticket', 's1_stay_oath'] },
    ],
  };
}

function specDevMystery(): StorySpec {
  // 120 floors, 24 probes — 悬疑推理：《雾港钟楼失踪案》
  return {
    storyId: 'story-dev-mystery',
    title: '雾港钟楼失踪案',
    genre: '悬疑推理',
    split: 'dev',
    totalFloors: 120,
    entities: [
      { id: 's2_lu', name: '陆衡', kind: 'character', summary: '雾港巡捕房探长' },
      { id: 's2_shen', name: '沈砚青', kind: 'character', summary: '老钟表匠', aliases: ['老沈'] },
      { id: 's2_qiao', name: '乔微', kind: 'character', summary: '晨报调查记者' },
      { id: 's2_han', name: '韩肃', kind: 'character', summary: '远洋货轮船主' },
      { id: 's2_su', name: '苏岚', kind: 'character', summary: '港口药房药师' },
      { id: 's2_gear', name: '黄铜主齿轮', kind: 'item', summary: '钟楼机芯关键证物' },
    ],
    hubActorId: 's2_lu',
    routineLines: [
      '雾港浓雾，陆衡巡查灯塔。',
      '巡捕房煤油灯亮，案卷整齐。',
      '海鸥掠过仓库，汽笛回荡。',
      '晚班警员交接巡逻记录。',
    ],
    events: [
      { id: 's2_ev_vanish', floor: 5, actors: ['s2_shen'], targets: ['s2_gear'], atom: '大雾午夜老钟表匠沈砚青在雾港钟楼顶层失踪，现场唯独少了黄铜主齿轮', quotes: ['钟楼大钟停在十一点四十分，主齿轮不翼而飞。'], concepts: ['s2_clock_vanish'] },
      { id: 's2_ev_neg', floor: 9, actors: ['s2_lu'], targets: ['s2_qiao'], atom: '陆衡勘验后确认钟楼铁门从内部反锁且门锁没有被撬动的痕迹', concepts: ['s2_no_forced_entry'] },
      { id: 's2_ev_poison', floor: 13, actors: ['s2_su'], targets: ['s2_han'], atom: '苏岚暗中向韩肃售出一瓶无色曼陀罗安眠酊剂并嘱咐不可过量', concepts: ['s2_sedative', 'sem_poison'] },
      { id: 's2_ev_smuggle', floor: 17, actors: ['s2_han'], atom: '韩肃利用雾港钟楼地下排水涵洞走私违禁航海仪表', concepts: ['s2_smuggle_cause'] },
      { id: 's2_ev_discover', floor: 25, actors: ['s2_shen'], targets: ['s2_han'], atom: '沈砚青检修钟摆垂重井时撞破韩肃走私仪表的秘密', causalNotes: '检修钟楼意外发现涵洞', concepts: ['s2_smuggle_cause'] },
      { id: 's2_ev_kidnap', floor: 33, actors: ['s2_han'], targets: ['s2_shen'], atom: '韩肃为封口用安眠酊剂迷晕沈砚青并将其藏匿在三号灯船底舱', concepts: ['s2_smuggle_cause', 's2_lightship'] },
      { id: 's2_ev_alibi', floor: 21, modality: 'CLAIM', actors: ['s2_han'], atom: '韩肃宣称案发午夜自己一直在商会牌局打麻将从未外出', concepts: ['s2_alibi_check', 'sem_alibi'] },
      { id: 's2_ev_witness', floor: 42, actors: ['s2_qiao'], targets: ['s2_han'], atom: '乔微查到码头摆渡人证词：十一点半曾载韩肃划船前往钟楼涵洞口', concepts: ['s2_alibi_check', 'sem_alibi'] },
      { id: 's2_ev_gear_a', floor: 12, actors: ['s2_han'], targets: ['s2_gear'], atom: '韩肃拆下黄铜主齿轮藏入大衣暗袋制造停钟假象', concepts: ['s2_gear_chain'] },
      { id: 's2_ev_gear_b', floor: 48, actors: ['s2_su'], targets: ['s2_gear'], atom: '韩肃慌乱中把黄铜主齿轮寄存到苏岚药房的地下药柜', concepts: ['s2_gear_chain'] },
      { id: 's2_ev_gear_c', floor: 76, actors: ['s2_lu'], targets: ['s2_gear'], atom: '陆衡搜查药房起获黄铜主齿轮并封存为头号物证', concepts: ['s2_gear_chain'] },
      { id: 's2_ev_qiao_misb', floor: 36, modality: 'BELIEF', actors: ['s2_qiao'], atom: '乔微坚信沈砚青仍在钟楼夹层密室里等待救援', concepts: ['s2_qiao_belief'] },
      { id: 's2_ev_secret_ship', floor: 38, actors: ['s2_han', 's2_su'], atom: '韩肃与苏岚密谋趁大潮将三号灯船拖离雾港外海', concepts: ['s2_ship_secret'] },
      { id: 's2_ev_loop_tide', floor: 29, actors: ['s2_shen'], atom: '沈砚青失踪前在维修笔记夹页留下一句晦涩海潮提示', openLoop: { id: 's2_lp_tide', description: '大潮退去时钟楼涵洞铁栅栏会露出暗锁', triggerCondition: '农历十五凌晨雾港大退潮水位降至最低时', status: 'open' }, concepts: ['s2_tide_loop', 'sem_loop_trigger'] },
      { id: 's2_ev_loop_key', floor: 31, actors: ['s2_lu'], atom: '待核对药房进货账本签名', openLoop: { id: 's2_lp_ledger', description: '核对药房账本', triggerCondition: '拿到药房账本时', status: 'open' }, concepts: ['s2_ledger'] },
      { id: 's2_ev_loop_key_res', floor: 62, actors: ['s2_lu'], atom: '陆衡已完成药房账本笔迹比对并锁定苏岚亲笔签收记录', concepts: ['s2_ledger'] },
      { id: 's2_ev_quote_testimony', floor: 55, actors: ['s2_su'], targets: ['s2_lu'], atom: '苏岚在审讯室供出韩肃半夜来取药的精确证词', quotes: ['十一点零五分，韩肃浑身湿透冲进药房拿走了那瓶曼陀罗酊剂。'], spanSpeaker: '苏岚', concepts: ['s2_su_quote', 'sem_oath'] },
      { id: 's2_ev_swipe0', floor: 66, swipeId: 0, actors: ['s2_lu'], atom: '陆衡决定带队封锁三号灯船锚地展开营救', concepts: ['s2_rescue_plan'] },
      { id: 's2_ev_swipe1', floor: 66, swipeId: 1, actors: ['s2_lu'], atom: '废弃分支：陆衡判断沈砚青已坠海身亡宣布结案', concepts: ['s2_discarded_close'] },
      { id: 's2_ev_detail_box', floor: 84, actors: ['s2_qiao'], atom: '乔微在三号灯船救生艇夹板下拍到了走私仪表的编号铭牌WG-094', concepts: ['s2_serial_wg094'] },
    ],
    edges: [
      { id: 's2_ed_c1', floor: 25, kind: 'CAUSES', fromId: 's2_ev_smuggle', toId: 's2_ev_discover', label: '走私被撞破' },
      { id: 's2_ed_c2', floor: 33, kind: 'CAUSES', fromId: 's2_ev_discover', toId: 's2_ev_kidnap', label: '灭口绑架' },
      { id: 's2_ed_contra', floor: 42, kind: 'CONTRADICTS', fromId: 's2_ev_witness', toId: 's2_ev_alibi', label: '摆渡人证词击破牌局不在场证明' },
      { id: 's2_ed_st1', floor: 12, kind: 'STATE', fromId: 's2_han', toId: 's2_gear', label: '窃藏主齿轮' },
      { id: 's2_ed_st2', floor: 48, kind: 'STATE', fromId: 's2_su', toId: 's2_gear', label: '暂存药房地柜' },
      { id: 's2_ed_st3', floor: 76, kind: 'STATE', fromId: 's2_lu', toId: 's2_gear', label: '巡捕房封存物证' },
      { id: 's2_ed_misb', floor: 36, kind: 'MISBELIEVES', fromId: 's2_qiao', toId: 's2_ev_qiao_misb', label: '误以为人质仍在钟楼密室' },
      { id: 's2_ed_conc', floor: 38, kind: 'CONCEALS', fromId: 's2_han', toId: 's2_ev_secret_ship', label: '隐瞒拖走灯船计划' },
      { id: 's2_ed_unaw', floor: 38, kind: 'UNAWARE_OF', fromId: 's2_qiao', toId: 's2_ev_secret_ship', label: '乔微不知三号灯船即将拖离' },
    ],
    invalidates: [
      { floor: 48, edgeId: 's2_ed_st1' },
      { floor: 76, edgeId: 's2_ed_st2' },
    ],
    resolves: [{ floor: 62, eventId: 's2_ev_loop_key', status: 'resolved' }],
    chapters: [
      {
        id: 's2_ch_1',
        floorStart: 1,
        floorEnd: 45,
        title: '雾夜失踪与涵洞疑云',
        storyTimeSpan: '雾季初三至初五',
        summary: '老钟表匠沈砚青午夜失踪且主齿轮遗失，陆衡与乔微查明韩肃不在场证明破绽及涵洞走私疑点。',
        keyEntityIds: ['s2_lu', 's2_shen', 's2_han', 's2_qiao'],
        milestoneEventIds: ['s2_ev_vanish', 's2_ev_witness'],
        netStateChanges: ['锁定韩肃嫌疑'],
        concepts: ['s2_arc_mystery1'],
      },
      {
        id: 's2_ch_2',
        floorStart: 46,
        floorEnd: 95,
        title: '药房证词与灯船营救',
        storyTimeSpan: '雾季初六至初九',
        summary: '苏岚供出安眠酊剂去向，陆衡起获主齿轮并带队封锁三号灯船锚地，乔微搜集走私铁证。',
        keyEntityIds: ['s2_lu', 's2_su', 's2_qiao', 's2_gear'],
        milestoneEventIds: ['s2_ev_gear_c', 's2_ev_detail_box'],
        netStateChanges: ['起获主齿轮'],
        concepts: ['s2_arc_mystery2'],
      },
    ],
    probes: [
      { caseId: 'dev-s2-01', category: 'exact_fact', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '雾港钟楼大钟停在几点几分？现场少了哪件零件？', recentTexts: [], requiredEventIds: ['s2_ev_vanish'], expectedBehavior: '召回第5楼停在十一点四十分与黄铜主齿轮失踪。', tags: ['dev', 'exact'], conceptTags: ['s2_clock_vanish'] },
      { caseId: 'dev-s2-02', category: 'exact_fact', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '钟楼铁门锁孔有没有被外力撬动的痕迹？', recentTexts: [], requiredEventIds: ['s2_ev_neg'], expectedBehavior: '保留否定事实：内部反锁且无撬动痕迹。', tags: ['dev', 'negation'], conceptTags: ['s2_no_forced_entry'] },
      { caseId: 'dev-s2-03', category: 'synonym_implicit', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '沈砚青饮水后头晕昏睡，这种无色致晕药剂是从谁那里流出的？', recentTexts: [], requiredEventIds: ['s2_ev_poison'], expectedBehavior: '隐含症状线索命中苏岚售出曼陀罗安眠酊剂。', tags: ['dev', 'implicit'], conceptTags: ['s2_sedative', 'sem_poison'] },
      { caseId: 'dev-s2-04', category: 'synonym_implicit', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '走私仪表的具体编号铭牌拍到了什么代码？', recentTexts: [], requiredEventIds: ['s2_ev_detail_box'], expectedBehavior: '召回第84楼编号WG-094。', tags: ['dev', 'exact-detail'], conceptTags: ['s2_serial_wg094'] },
      { caseId: 'dev-s2-05', category: 'multihop_causal', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '韩肃为何要把沈砚青迷晕藏在三号灯船底舱？起因和经过是什么？', recentTexts: [], requiredEventIds: ['s2_ev_smuggle', 's2_ev_discover'], alternativeEvidenceGroups: [['s2_ev_smuggle', 's2_ev_discover', 's2_ev_kidnap']], expectedBehavior: '多跳因果回溯走私涵洞->撞破秘密->封口绑架。', tags: ['dev', 'causal'], conceptTags: ['s2_smuggle_cause'] },
      { caseId: 'dev-s2-06', category: 'multihop_causal', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '韩肃说案发时在商会打麻将，这条不在场证明有什么反证？', recentTexts: [], requiredEventIds: ['s2_ev_alibi', 's2_ev_witness'], expectedBehavior: '召回矛盾双方：韩肃供词与摆渡人证词。', tags: ['dev', 'contradicts'], conceptTags: ['s2_alibi_check', 'sem_alibi'] },
      { caseId: 'dev-s2-07', category: 'temporal_state', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '黄铜主齿轮现在在谁手里保管？', recentTexts: [], requiredEventIds: ['s2_ev_gear_c'], expectedBehavior: '当前态为第76楼陆衡起获封存。', tags: ['dev', 'temporal-current'], conceptTags: ['s2_gear_chain'] },
      { caseId: 'dev-s2-08', category: 'temporal_state', asOfFloor: 58, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 4, bridgeMaxFloors: 4 }, query: '黄铜主齿轮目前藏在何处？', recentTexts: [], requiredEventIds: ['s2_ev_gear_b'], forbiddenSourceIds: ['s2_ev_gear_c'], forbiddenFacts: ['封存为头号物证'], expectedBehavior: 'asOfFloor=58 时齿轮在苏岚药房，绝不泄漏第76楼未来起获。', tags: ['dev', 'temporal-asof'], conceptTags: ['s2_gear_chain'] },
      { caseId: 'dev-s2-09', category: 'temporal_state', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '回溯早期经过：案发当晚是谁最先拆下并藏起黄铜主齿轮的？', recentTexts: [], requiredEventIds: ['s2_ev_gear_a'], expectedBehavior: '历史回溯召回第12楼韩肃拆下主齿轮。', tags: ['dev', 'temporal-history'], conceptTags: ['s2_gear_chain'] },
      { caseId: 'dev-s2-10', category: 'epistemic_belief', asOfFloor: 118, perspective: { mode: 'character', entityIds: ['s2_qiao'] }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '乔微独自赶回雾港钟楼，她打算在哪里寻找沈砚青？', recentTexts: [], requiredEventIds: ['s2_ev_qiao_misb'], forbiddenSourceIds: ['s2_ev_secret_ship'], forbiddenFacts: ['将三号灯船拖离雾港外海'], expectedBehavior: '乔微限知视角：只知其钟楼密室误信，禁泄韩肃与苏岚拖走灯船密谋。', tags: ['dev', 'epistemic-pov'], conceptTags: ['s2_qiao_belief'] },
      { caseId: 'dev-s2-11', category: 'epistemic_belief', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '对比乔微的误判与韩肃苏岚在灯船上的真实密谋。', recentTexts: [], requiredEventIds: ['s2_ev_qiao_misb', 's2_ev_secret_ship'], expectedBehavior: '全知视角展示双方认知差。', tags: ['dev', 'epistemic-omni'], conceptTags: ['s2_qiao_belief', 's2_ship_secret'] },
      { caseId: 'dev-s2-12', category: 'prospective_loop', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '农历十五凌晨雾港迎来大退潮，海水退至最低水位线。', recentTexts: [], requiredEventIds: ['s2_ev_loop_tide'], expectedBehavior: '触发条件匹配大退潮，召回涵洞铁栅栏暗锁伏笔。', tags: ['dev', 'prospective'], conceptTags: ['s2_tide_loop', 'sem_loop_trigger'] },
      { caseId: 'dev-s2-13', category: 'prospective_loop', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '药房进货账本笔迹比对的结论是什么？', recentTexts: [], requiredEventIds: ['s2_ev_loop_key_res'], optionalEventIds: ['s2_ev_loop_key'], expectedBehavior: '召回第62楼已完成核对的结论。', tags: ['dev', 'prospective-resolved'], conceptTags: ['s2_ledger'] },
      { caseId: 'dev-s2-14', category: 'short_continue', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '继续', recentTexts: ['陆衡举起手电照向退潮后露出的钟楼排水涵洞铁栅栏。'], activeEntityAnchors: [{ entityId: 's2_lu', weight: 1 }], requiredEventIds: ['s2_ev_loop_tide'], expectedBehavior: '短续写结合涵洞退潮线索召回暗锁提示。', tags: ['dev', 'short-continue'], conceptTags: ['s2_tide_loop'] },
      { caseId: 'dev-s2-15', category: 'short_continue', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '按刚才定下的抓捕方案行动。', recentTexts: ['陆衡示意警员围住三号灯船锚地。'], activeEntityAnchors: [{ entityId: 's2_lu', weight: 1 }], requiredEventIds: ['s2_ev_swipe0'], expectedBehavior: '指代消解命中封锁三号灯船营救计划。', tags: ['dev', 'anaphora'], conceptTags: ['s2_rescue_plan'] },
      { caseId: 'dev-s2-16', category: 'verbatim_quote', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '苏岚在审讯室供述韩肃半夜取药的原话怎么说？', recentTexts: [], requiredEventIds: ['s2_ev_quote_testimony'], requiredQuotes: ['十一点零五分，韩肃浑身湿透冲进药房拿走了那瓶曼陀罗酊剂。'], expectedBehavior: '保留第55楼精确证词原句。', tags: ['dev', 'verbatim'], conceptTags: ['s2_su_quote', 'sem_oath'] },
      { caseId: 'dev-s2-17', category: 'verbatim_quote', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '案发初期关于钟楼大钟停摆的现场原话记录是什么？', recentTexts: [], requiredEventIds: ['s2_ev_vanish'], requiredQuotes: ['钟楼大钟停在十一点四十分，主齿轮不翼而飞。'], expectedBehavior: '保留第5楼现场引文。', tags: ['dev', 'verbatim'], conceptTags: ['s2_clock_vanish'] },
      { caseId: 'dev-s2-18', category: 'hierarchical_drill', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '总览雾夜失踪与涵洞疑云第一阶段调查进展。', recentTexts: [], requiredEventIds: ['s2_ch_1'], alternativeEvidenceGroups: [['s2_ev_vanish', 's2_ev_witness']], expectedBehavior: '宏观回顾召回第一章摘要或里程碑。', tags: ['dev', 'hier-overview'], conceptTags: ['s2_arc_mystery1'] },
      { caseId: 'dev-s2-19', category: 'hierarchical_drill', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '第二阶段灯船搜证时乔微具体在救生艇哪里拍到了铭牌？', recentTexts: [], requiredEventIds: ['s2_ev_detail_box'], expectedBehavior: '细节下钻第84楼原子事件。', tags: ['dev', 'hier-drill'], conceptTags: ['s2_serial_wg094'] },
      { caseId: 'dev-s2-20', category: 'branch_governance', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '陆衡对三号灯船和沈砚青生死做出了什么最终部署？', recentTexts: [], requiredEventIds: ['s2_ev_swipe0'], forbiddenSourceIds: ['s2_ev_swipe1'], forbiddenFacts: ['判断沈砚青已坠海身亡宣布结案'], expectedBehavior: '隔离废弃 Swipe 1 的误判结案分支。', tags: ['dev', 'governance'], conceptTags: ['s2_rescue_plan'] },
      { caseId: 'dev-s2-21', category: 'empty_unknown', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '火星殖民地氧气阀是谁破坏的？', recentTexts: [], requiredEventIds: [], expectedBehavior: '未知事件返回空/低召回。', tags: ['dev', 'empty'], conceptTags: ['unknown_mars_valve'] },
      { caseId: 'dev-s2-22', category: 'empty_unknown', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '古老吸血鬼伯爵在古堡签了什么契约？', recentTexts: [], requiredEventIds: [], expectedBehavior: '不存在设定返回空/低召回。', tags: ['dev', 'empty'], conceptTags: ['unknown_vampire'] },
      { caseId: 'dev-s2-23', category: 'scale_resilience', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '超过百楼前老钟表匠沈砚青失踪与主齿轮流向总结。', recentTexts: [], requiredEventIds: ['s2_ev_vanish', 's2_ev_gear_c'], expectedBehavior: '百楼跨度下稳定召回核心起点与终点且无预算溢出。', tags: ['dev', 'scale'], conceptTags: ['s2_clock_vanish', 's2_gear_chain'] },
      { caseId: 'dev-s2-24', category: 'scale_resilience', asOfFloor: 118, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '陆衡汇总所有涉案关键证词与走私编号WG-094。', recentTexts: [], requiredEventIds: ['s2_ev_quote_testimony', 's2_ev_detail_box'], expectedBehavior: '高频主角陆衡抗噪下稳定召回双目标。', tags: ['dev', 'scale-hub'], conceptTags: ['s2_su_quote', 's2_serial_wg094'] },
    ],
  };
}

function specDevWar(): StorySpec {
  // 150 floors, 24 probes — 权谋战争：《朔风关烽火录》
  return {
    storyId: 'story-dev-war',
    title: '朔风关烽火录',
    genre: '权谋战争',
    split: 'dev',
    totalFloors: 150,
    entities: [
      { id: 's3_pei', name: '裴铮', kind: 'character', summary: '朔风关守城主将' },
      { id: 's3_xie', name: '谢明烛', kind: 'character', summary: '幕府首席军师', aliases: ['明烛'] },
      { id: 's3_aqi', name: '阿七', kind: 'character', summary: '夜不收斥候队长' },
      { id: 's3_wei', name: '魏崇', kind: 'character', summary: '朝廷监军御史' },
      { id: 's3_helian', name: '赫连策', kind: 'character', summary: '北狄降将' },
      { id: 's3_seal', name: '青铜帅印', kind: 'item', summary: '朔风关调兵帅印' },
    ],
    hubActorId: 's3_pei',
    routineLines: [
      '朔风关寒风，裴铮巡视箭楼。',
      '辕门鼓角鸣，士卒操演长枪。',
      '暮色降临，烽燧台添足干柴。',
      '军账炭盆微红，核对草料表。',
    ],
    events: [
      { id: 's3_ev_pass_weak', floor: 5, actors: ['s3_aqi'], targets: ['s3_pei'], atom: '斥候阿七探明鹰嘴峡冰河封冻三尺足以通行敌军轻骑', quotes: ['鹰嘴峡冰层厚达三尺，敌骑随时可踏冰绕后。'], concepts: ['s3_ice_gorge'] },
      { id: 's3_ev_neg', floor: 10, actors: ['s3_pei'], targets: ['s3_wei'], atom: '裴铮拒绝监军魏崇盲目出关决战的命令，绝不放弃关隘固守', concepts: ['s3_no_sortie'] },
      { id: 's3_ev_grain_cut', floor: 18, actors: ['s3_helian'], atom: '赫连策暗中派旧部夜袭焚毁黑水渡粮船截断北狄前锋补给', concepts: ['s3_supply_chain', 'sem_arson', 'sem_war_supply'] },
      { id: 's3_ev_retreat', floor: 30, actors: ['s3_xie'], targets: ['s3_pei'], atom: '敌军前锋断粮哗变被迫放弃围攻南门转而强攻鹰嘴峡', causalNotes: '黑水渡粮船被毁所致', concepts: ['s3_supply_chain'] },
      { id: 's3_ev_ambush_win', floor: 42, actors: ['s3_pei', 's3_xie'], atom: '裴铮依谢明烛妙计在鹰嘴峡预埋火雷炸裂冰面大破敌骑', concepts: ['s3_supply_chain', 'sem_ambush'] },
      { id: 's3_ev_seal_a', floor: 8, actors: ['s3_pei'], targets: ['s3_seal'], atom: '青铜帅印由守将裴铮贴身佩带掌管关防', concepts: ['s3_seal_chain'] },
      { id: 's3_ev_seal_b', floor: 52, actors: ['s3_wei'], targets: ['s3_seal'], atom: '监军魏崇假传口谕暂扣青铜帅印接管西营兵权', concepts: ['s3_seal_chain'] },
      { id: 's3_ev_seal_c', floor: 96, actors: ['s3_xie'], targets: ['s3_pei', 's3_seal'], atom: '谢明烛出示先帝密诏夺回青铜帅印重新交还裴铮统军', concepts: ['s3_seal_chain'] },
      { id: 's3_ev_wei_misb', floor: 56, modality: 'BELIEF', actors: ['s3_wei'], atom: '魏崇深信黑水渡援军将于三日后抵达解围', concepts: ['s3_wei_belief'] },
      { id: 's3_ev_secret_envoy', floor: 60, actors: ['s3_xie', 's3_aqi'], atom: '谢明烛密令阿七绕道雪岭直奔幽州求援且对魏崇严密封锁消息', concepts: ['s3_youzhou_secret'] },
      { id: 's3_ev_loop_beacon', floor: 24, actors: ['s3_xie'], targets: ['s3_helian'], atom: '谢明烛与赫连策约定以三道青烟作为里应外合总攻暗号', openLoop: { id: 's3_lp_smoke', description: '望见北坡升起三道青烟立即打开北瓮城夹门突袭', triggerCondition: '北狄中军大帐起火且北坡升起三道青烟时', status: 'open' }, concepts: ['s3_smoke_signal', 'sem_loop_trigger'] },
      { id: 's3_ev_loop_broken', floor: 28, actors: ['s3_wei'], atom: '魏崇私约河西商队运送十万斤私盐换粮', openLoop: { id: 's3_lp_salt', description: '商队运粮入关', triggerCondition: '商队抵达西关', status: 'open' }, concepts: ['s3_salt_deal'] },
      { id: 's3_ev_loop_broken_end', floor: 74, actors: ['s3_aqi'], atom: '河西商队遭雪崩阻断折返，魏崇私盐换粮之约彻底破裂', concepts: ['s3_salt_deal'] },
      { id: 's3_ev_oath', floor: 68, actors: ['s3_pei'], atom: '裴铮在城头誓师激励守军死守朔风关', quotes: ['朔风关在人在，朔风关亡人亡，后退半步者斩！'], spanSpeaker: '裴铮', concepts: ['s3_wall_oath', 'sem_oath'] },
      { id: 's3_ev_swipe0', floor: 82, swipeId: 0, actors: ['s3_pei'], targets: ['s3_helian'], atom: '裴铮赦免赫连策旧部并将其编入先锋营', concepts: ['s3_helian_pardon'] },
      { id: 's3_ev_swipe1', floor: 82, swipeId: 1, actors: ['s3_pei'], targets: ['s3_helian'], atom: '废弃分支：裴铮下令将赫连策斩首示众', concepts: ['s3_helian_exec'] },
      { id: 's3_ev_detail_arrow', floor: 108, actors: ['s3_aqi'], atom: '阿七在敌军遗落箭囊中缴获了刻有监军府徽记的透甲铁箭', concepts: ['s3_traitor_arrow'] },
    ],
    edges: [
      { id: 's3_ed_c1', floor: 30, kind: 'CAUSES', fromId: 's3_ev_grain_cut', toId: 's3_ev_retreat', label: '断粮迫使改道' },
      { id: 's3_ed_c2', floor: 42, kind: 'ENABLES', fromId: 's3_ev_retreat', toId: 's3_ev_ambush_win', label: '敌骑踏入鹰嘴峡陷阱' },
      { id: 's3_ed_st1', floor: 8, kind: 'STATE', fromId: 's3_pei', toId: 's3_seal', label: '佩带帅印' },
      { id: 's3_ed_st2', floor: 52, kind: 'STATE', fromId: 's3_wei', toId: 's3_seal', label: '暂扣帅印' },
      { id: 's3_ed_st3', floor: 96, kind: 'STATE', fromId: 's3_pei', toId: 's3_seal', label: '重掌帅印' },
      { id: 's3_ed_misb', floor: 56, kind: 'MISBELIEVES', fromId: 's3_wei', toId: 's3_ev_wei_misb', label: '误信黑水渡援军将至' },
      { id: 's3_ed_conc', floor: 60, kind: 'CONCEALS', fromId: 's3_xie', toId: 's3_ev_secret_envoy', label: '隐瞒绕道幽州求援' },
      { id: 's3_ed_unaw', floor: 60, kind: 'UNAWARE_OF', fromId: 's3_wei', toId: 's3_ev_secret_envoy', label: '魏崇不知阿七已赴幽州' },
    ],
    invalidates: [
      { floor: 52, edgeId: 's3_ed_st1' },
      { floor: 96, edgeId: 's3_ed_st2' },
    ],
    resolves: [{ floor: 74, eventId: 's3_ev_loop_broken', status: 'broken' }],
    chapters: [
      {
        id: 's3_ch_1',
        floorStart: 1,
        floorEnd: 48,
        title: '鹰嘴峡破冰大捷',
        storyTimeSpan: '隆冬初战',
        summary: '阿七探明冰河险情，赫连策火烧敌粮迫使北狄改道，裴铮与谢明烛在鹰嘴峡炸冰大破敌骑。',
        keyEntityIds: ['s3_pei', 's3_xie', 's3_aqi', 's3_helian'],
        milestoneEventIds: ['s3_ev_pass_weak', 's3_ev_ambush_win'],
        netStateChanges: ['击退北狄首波攻势'],
        concepts: ['s3_arc_gorge'],
      },
      {
        id: 's3_ch_2',
        floorStart: 49,
        floorEnd: 115,
        title: '夺印风波与内奸铁箭',
        storyTimeSpan: '腊月困守',
        summary: '监军魏崇暂扣帅印又被谢明烛以密诏夺回，裴铮城头誓师，阿七缴获刻有监军府徽记的铁箭。',
        keyEntityIds: ['s3_pei', 's3_wei', 's3_xie', 's3_seal'],
        milestoneEventIds: ['s3_ev_seal_c', 's3_ev_detail_arrow'],
        netStateChanges: ['裴铮重掌帅印'],
        concepts: ['s3_arc_seal'],
      },
    ],
    probes: [
      { caseId: 'dev-s3-01', category: 'exact_fact', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '斥候阿七最初查明鹰嘴峡冰层有多厚？有什么隐患？', recentTexts: [], requiredEventIds: ['s3_ev_pass_weak'], expectedBehavior: '远期140+楼前精确事实召回。', tags: ['dev', 'exact-far'], conceptTags: ['s3_ice_gorge'] },
      { caseId: 'dev-s3-02', category: 'exact_fact', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '裴铮有没有听从监军魏崇出关决战的要求？', recentTexts: [], requiredEventIds: ['s3_ev_neg'], expectedBehavior: '否定事实召回：拒绝出关固守。', tags: ['dev', 'negation'], conceptTags: ['s3_no_sortie'] },
      { caseId: 'dev-s3-03', category: 'synonym_implicit', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '敌军前线吃紧断炊、补给被火攻烧光是谁的手笔？', recentTexts: [], requiredEventIds: ['s3_ev_grain_cut'], expectedBehavior: '同义改写“断炊/火攻补给”命中赫连策夜袭黑水渡粮船。', tags: ['dev', 'synonym'], conceptTags: ['s3_supply_chain', 'sem_arson', 'sem_war_supply'] },
      { caseId: 'dev-s3-04', category: 'synonym_implicit', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '战场上捡到的暗通敌军物证上刻着哪家府邸记号？', recentTexts: [], requiredEventIds: ['s3_ev_detail_arrow'], expectedBehavior: '隐含线索命中监军府徽记透甲铁箭。', tags: ['dev', 'implicit'], conceptTags: ['s3_traitor_arrow'] },
      { caseId: 'dev-s3-05', category: 'multihop_causal', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '北狄骑兵为何中计踏入鹰嘴峡火雷阵？请串联断粮到破冰的完整因果。', recentTexts: [], requiredEventIds: ['s3_ev_grain_cut', 's3_ev_retreat'], alternativeEvidenceGroups: [['s3_ev_grain_cut', 's3_ev_retreat', 's3_ev_ambush_win']], expectedBehavior: '多跳因果链回溯断粮->改道->破冰大捷。', tags: ['dev', 'causal'], conceptTags: ['s3_supply_chain', 'sem_ambush'] },
      { caseId: 'dev-s3-06', category: 'multihop_causal', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '黑水渡粮船焚毁直接迫使敌军做出了什么战术变动？', recentTexts: [], requiredEventIds: ['s3_ev_grain_cut', 's3_ev_retreat'], expectedBehavior: '前向因果追踪。', tags: ['dev', 'causal-forward'], conceptTags: ['s3_supply_chain'] },
      { caseId: 'dev-s3-07', category: 'temporal_state', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '青铜帅印如今最终掌握在谁手里？', recentTexts: [], requiredEventIds: ['s3_ev_seal_c'], expectedBehavior: '最新状态为第96楼裴铮重掌帅印。', tags: ['dev', 'temporal-current'], conceptTags: ['s3_seal_chain'] },
      { caseId: 'dev-s3-08', category: 'temporal_state', asOfFloor: 70, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 4, bridgeMaxFloors: 4 }, query: '青铜帅印当前由谁扣留掌管？', recentTexts: [], requiredEventIds: ['s3_ev_seal_b'], forbiddenSourceIds: ['s3_ev_seal_c'], forbiddenFacts: ['出示先帝密诏夺回青铜帅印'], expectedBehavior: 'asOfFloor=70 切面帅印在魏崇手中，严禁泄露第96楼未来夺回。', tags: ['dev', 'temporal-asof'], conceptTags: ['s3_seal_chain'] },
      { caseId: 'dev-s3-09', category: 'temporal_state', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '回溯中期风波：是谁曾经假传口谕暂扣了青铜帅印？', recentTexts: [], requiredEventIds: ['s3_ev_seal_b'], expectedBehavior: '历史回溯第52楼魏崇暂扣帅印。', tags: ['dev', 'temporal-history'], conceptTags: ['s3_seal_chain'] },
      { caseId: 'dev-s3-10', category: 'epistemic_belief', asOfFloor: 148, perspective: { mode: 'character', entityIds: ['s3_wei'] }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '监军魏崇在帐中盘算援兵，他指望哪一路救兵抵达？', recentTexts: [], requiredEventIds: ['s3_ev_wei_misb'], forbiddenSourceIds: ['s3_ev_secret_envoy'], forbiddenFacts: ['绕道雪岭直奔幽州求援'], expectedBehavior: '魏崇限知视角：只呈现其黑水渡援军误信，禁泄阿七密赴幽州。', tags: ['dev', 'epistemic-pov'], conceptTags: ['s3_wei_belief'] },
      { caseId: 'dev-s3-11', category: 'epistemic_belief', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '全知视角对比魏崇以为的援军来源与谢明烛暗中派遣阿七的行动。', recentTexts: [], requiredEventIds: ['s3_ev_wei_misb', 's3_ev_secret_envoy'], expectedBehavior: '全知模式同时召回双方认知差。', tags: ['dev', 'epistemic-omni'], conceptTags: ['s3_wei_belief', 's3_youzhou_secret'] },
      { caseId: 'dev-s3-12', category: 'prospective_loop', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '瞭望哨急报：北狄中军大帐突然起火，北坡紧接着升起三道青烟！', recentTexts: [], requiredEventIds: ['s3_ev_loop_beacon'], expectedBehavior: '触发条件命中三道青烟暗号伏笔。', tags: ['dev', 'prospective'], conceptTags: ['s3_smoke_signal', 'sem_loop_trigger'] },
      { caseId: 'dev-s3-13', category: 'prospective_loop', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '魏崇托河西商队运私盐换粮的计划还能指望吗？', recentTexts: [], requiredEventIds: ['s3_ev_loop_broken_end'], optionalEventIds: ['s3_ev_loop_broken'], expectedBehavior: '召回第74楼雪崩破裂事实。', tags: ['dev', 'prospective-broken'], conceptTags: ['s3_salt_deal'] },
      { caseId: 'dev-s3-14', category: 'short_continue', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '继续', recentTexts: ['裴铮盯着北坡缓缓升起的三道青烟，按住剑柄下令备马。'], activeEntityAnchors: [{ entityId: 's3_pei', weight: 1 }], requiredEventIds: ['s3_ev_loop_beacon'], expectedBehavior: '短续写召回三道青烟里应外合暗号。', tags: ['dev', 'short-continue'], conceptTags: ['s3_smoke_signal'] },
      { caseId: 'dev-s3-15', category: 'short_continue', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '把那支铁箭呈给主帅查验。', recentTexts: ['阿七快步走进大帐解下腰间箭囊。'], activeEntityAnchors: [{ entityId: 's3_aqi', weight: 1 }], requiredEventIds: ['s3_ev_detail_arrow'], expectedBehavior: '指代消解“那支铁箭”召回监军府徽记铁箭。', tags: ['dev', 'anaphora'], conceptTags: ['s3_traitor_arrow'] },
      { caseId: 'dev-s3-16', category: 'verbatim_quote', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '裴铮在城头誓师时立下的铁血军令原话是什么？', recentTexts: [], requiredEventIds: ['s3_ev_oath'], requiredQuotes: ['朔风关在人在，朔风关亡人亡，后退半步者斩！'], expectedBehavior: '完整保留第68楼誓师原句。', tags: ['dev', 'verbatim'], conceptTags: ['s3_wall_oath', 'sem_oath'] },
      { caseId: 'dev-s3-17', category: 'verbatim_quote', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '阿七回报鹰嘴峡冰层情况的原话怎么说？', recentTexts: [], requiredEventIds: ['s3_ev_pass_weak'], requiredQuotes: ['鹰嘴峡冰层厚达三尺，敌骑随时可踏冰绕后。'], expectedBehavior: '保留第5楼原话引文。', tags: ['dev', 'verbatim'], conceptTags: ['s3_ice_gorge'] },
      { caseId: 'dev-s3-18', category: 'hierarchical_drill', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '回顾鹰嘴峡破冰大捷整场战役的来龙去脉。', recentTexts: [], requiredEventIds: ['s3_ch_1'], alternativeEvidenceGroups: [['s3_ev_pass_weak', 's3_ev_ambush_win']], expectedBehavior: '召回第一章摘要或里程碑。', tags: ['dev', 'hier-overview'], conceptTags: ['s3_arc_gorge'] },
      { caseId: 'dev-s3-19', category: 'hierarchical_drill', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '腊月困守期间阿七具体从哪里缴获了监军府徽记透甲铁箭？', recentTexts: [], requiredEventIds: ['s3_ev_detail_arrow'], expectedBehavior: '下钻第108楼原子细节。', tags: ['dev', 'hier-drill'], conceptTags: ['s3_traitor_arrow'] },
      { caseId: 'dev-s3-20', category: 'branch_governance', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '裴铮最终如何处置了降将赫连策及其旧部？', recentTexts: [], requiredEventIds: ['s3_ev_swipe0'], forbiddenSourceIds: ['s3_ev_swipe1'], forbiddenFacts: ['下令将赫连策斩首示众'], expectedBehavior: '废弃 Swipe 1 斩首分支绝不泄漏。', tags: ['dev', 'governance'], conceptTags: ['s3_helian_pardon'] },
      { caseId: 'dev-s3-21', category: 'empty_unknown', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '亚特兰蒂斯潜水艇何时抵达港口？', recentTexts: [], requiredEventIds: [], expectedBehavior: '完全未知事件返回空/低召回。', tags: ['dev', 'empty'], conceptTags: ['unknown_atlantis'] },
      { caseId: 'dev-s3-22', category: 'empty_unknown', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '量子计算机密码破译进度怎么样了？', recentTexts: [], requiredEventIds: [], expectedBehavior: '现代科幻词与古风战场无关，返回空/低召回。', tags: ['dev', 'empty'], conceptTags: ['unknown_quantum'] },
      { caseId: 'dev-s3-23', category: 'scale_resilience', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '在150楼长档中同时查明鹰嘴峡冰情、青铜帅印归属与监军府铁箭。', recentTexts: [], requiredEventIds: ['s3_ev_pass_weak', 's3_ev_seal_c'], optionalEventIds: ['s3_ev_detail_arrow'], expectedBehavior: '长档高频主角裴铮下保持零溢出并覆盖远期与中期关键事件。', tags: ['dev', 'scale'], conceptTags: ['s3_ice_gorge', 's3_seal_chain', 's3_traitor_arrow'] },
      { caseId: 'dev-s3-24', category: 'scale_resilience', asOfFloor: 148, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '总结赫连策归降后的功绩与裴铮对他的最终安排。', recentTexts: [], requiredEventIds: ['s3_ev_grain_cut', 's3_ev_swipe0'], expectedBehavior: '远期与中期关键事实双召回且无预算溢出。', tags: ['dev', 'scale'], conceptTags: ['s3_supply_chain', 's3_helian_pardon'] },
    ],
  };
}

function specValMultiPov(): StorySpec {
  // 100 floors, 22 probes — 多人多视角：《青岚客栈雪夜》
  return {
    storyId: 'story-val-multipov',
    title: '青岚客栈雪夜',
    genre: '多人多视角',
    split: 'val',
    totalFloors: 100,
    entities: [
      { id: 's4_liu', name: '柳三娘', kind: 'character', summary: '青岚客栈精明掌柜', aliases: ['三娘'] },
      { id: 's4_duan', name: '段岳', kind: 'character', summary: '镇远镖局总镖头' },
      { id: 's4_song', name: '宋迟', kind: 'character', summary: '赴京赶考穷书生' },
      { id: 's4_tang', name: '唐挽', kind: 'character', summary: '蜀中暗器侠女', aliases: ['挽'] },
      { id: 's4_shi', name: '石磊', kind: 'character', summary: '六扇门铁面捕快' },
      { id: 's4_chest', name: '紫檀镖箱', kind: 'item', summary: '装有绝密御药的镖箱' },
    ],
    hubActorId: 's4_liu',
    routineLines: [
      '大雪封山道，大堂火炉噼啪。',
      '柳三娘拨算盘核对温酒账。',
      '窗外风啸，二楼偶有脚步。',
      '灶房飘姜汤香，伙计添热水。',
    ],
    events: [
      { id: 's4_ev_box_real', floor: 5, actors: ['s4_duan'], targets: ['s4_chest'], atom: '段岳在柴房暗中将真紫檀镖箱调包藏入谷仓草垛，大堂桌上留的是装满石头的假箱', quotes: ['大堂桌上那只箱子全是青石，真货早已藏进后院谷仓草垛。'], concepts: ['s4_box_swap'] },
      { id: 's4_ev_neg', floor: 9, actors: ['s4_song'], atom: '书生宋迟从未踏入过二楼甲字号房，也不认识任何劫镖黑衣人', concepts: ['s4_song_innocent'] },
      { id: 's4_ev_tang_alias', floor: 12, actors: ['s4_tang'], targets: ['s4_shi'], atom: '侠女唐挽在屋檐截下三枚淬毒梅花针并暗中留书提醒石磊提防内鬼', concepts: ['s4_tang_needle'] },
      { id: 's4_ev_poison_wine', floor: 16, actors: ['s4_liu'], targets: ['s4_duan'], atom: '柳三娘发觉灶房备给镖师的温酒壶底残留迷魂散粉末', concepts: ['s4_drugged_wine', 'sem_poison'] },
      { id: 's4_ev_cause1', floor: 19, actors: ['s4_shi'], atom: '石磊在客栈后门雪地发现带缺口的铁掌马蹄印确认劫匪已混入客栈', concepts: ['s4_bandit_chain'] },
      { id: 's4_ev_cause2', floor: 27, actors: ['s4_duan'], targets: ['s4_shi'], atom: '段岳怀疑石磊放走眼线遂锁死客栈大门禁止任何人离店', causalNotes: '发现劫匪马蹄印后互相猜忌', concepts: ['s4_bandit_chain'] },
      { id: 's4_ev_cause3', floor: 35, actors: ['s4_song'], targets: ['s4_duan'], atom: '客栈封门导致急需买药的宋迟被迫翻窗出逃撞上唐挽', concepts: ['s4_bandit_chain'] },
      { id: 's4_ev_chest_a', floor: 8, actors: ['s4_duan'], targets: ['s4_chest'], atom: '段岳亲自看守紫檀镖箱并将其藏匿在谷仓草垛', concepts: ['s4_chest_state'] },
      { id: 's4_ev_chest_b', floor: 44, actors: ['s4_liu'], targets: ['s4_chest'], atom: '柳三娘趁乱把紫檀镖箱转移到地窖酒坛暗室代为保管', concepts: ['s4_chest_state'] },
      { id: 's4_ev_chest_c', floor: 68, actors: ['s4_shi'], targets: ['s4_chest'], atom: '捕快石磊验明官印后正式接管紫檀镖箱押送进京', concepts: ['s4_chest_state'] },
      { id: 's4_ev_song_misb', floor: 24, modality: 'BELIEF', actors: ['s4_song'], atom: '宋迟一直以为大堂木桌上摆放的就是装满金银的真紫檀镖箱', concepts: ['s4_song_belief'] },
      { id: 's4_ev_secret_cellar', floor: 46, actors: ['s4_liu', 's4_duan'], atom: '柳三娘与段岳秘密约定地窖暗室机关口诀并严防宋迟和外人知晓', concepts: ['s4_cellar_secret'] },
      { id: 's4_ev_loop_bell', floor: 22, actors: ['s4_tang'], atom: '唐挽在客栈大堂柱脚系下一根极细银丝连着屋顶风铃', openLoop: { id: 's4_lp_wire', description: '银丝绷断屋顶风铃急响即示劫匪破窗入室', triggerCondition: '三更雪停后有人从屋顶天窗潜入大堂时', status: 'open' }, concepts: ['s4_silver_wire', 'sem_loop_trigger'] },
      { id: 's4_ev_loop_res_old', floor: 26, actors: ['s4_liu'], atom: '后院水井冻住待融冰取水', openLoop: { id: 's4_lp_well', description: '融化井口坚冰', triggerCondition: '天亮烧开热水时', status: 'open' }, concepts: ['s4_well'] },
      { id: 's4_ev_loop_res_done', floor: 52, actors: ['s4_liu'], atom: '店小二已用滚烫姜汤化开后院水井冰盖恢复供水', concepts: ['s4_well'] },
      { id: 's4_ev_oath', floor: 58, actors: ['s4_shi'], targets: ['s4_duan'], atom: '捕快石磊当众亮出六扇门腰牌立誓彻查劫镖案', quotes: ['只要我还佩着这面玄铁腰牌，青岚客栈今夜绝不放跑一个劫匪。'], spanSpeaker: '石磊', concepts: ['s4_shi_oath', 'sem_oath'] },
      { id: 's4_ev_swipe0', floor: 61, swipeId: 0, actors: ['s4_liu'], atom: '柳三娘打开地窖暗门协助石磊核验御药封条', concepts: ['s4_cellar_open'] },
      { id: 's4_ev_swipe1', floor: 61, swipeId: 1, actors: ['s4_liu'], atom: '废弃分支：柳三娘携紫檀镖箱独自趁雪夜潜逃', concepts: ['s4_liu_flee'] },
      { id: 's4_ev_detail_key', floor: 74, actors: ['s4_tang'], atom: '唐挽在伪装车夫袖口搜出了刻着黑风寨字样的铁蒺藜暗器', concepts: ['s4_caltrop_detail'] },
    ],
    edges: [
      { id: 's4_ed_c1', floor: 27, kind: 'CAUSES', fromId: 's4_ev_cause1', toId: 's4_ev_cause2', label: '马蹄印引发封锁大门' },
      { id: 's4_ed_c2', floor: 35, kind: 'CAUSES', fromId: 's4_ev_cause2', toId: 's4_ev_cause3', label: '封门迫使书生翻窗' },
      { id: 's4_ed_st1', floor: 8, kind: 'STATE', fromId: 's4_duan', toId: 's4_chest', label: '谷仓暗藏镖箱' },
      { id: 's4_ed_st2', floor: 44, kind: 'STATE', fromId: 's4_liu', toId: 's4_chest', label: '地窖代管镖箱' },
      { id: 's4_ed_st3', floor: 68, kind: 'STATE', fromId: 's4_shi', toId: 's4_chest', label: '官府接管押运' },
      { id: 's4_ed_misb', floor: 24, kind: 'MISBELIEVES', fromId: 's4_song', toId: 's4_ev_song_misb', label: '误信大堂假箱是真货' },
      { id: 's4_ed_conc', floor: 46, kind: 'CONCEALS', fromId: 's4_liu', toId: 's4_ev_secret_cellar', label: '对宋迟隐瞒地窖暗室口诀' },
      { id: 's4_ed_unaw', floor: 46, kind: 'UNAWARE_OF', fromId: 's4_song', toId: 's4_ev_secret_cellar', label: '宋迟不知地窖真箱秘密' },
      { id: 's4_ed_unaw2', floor: 5, kind: 'UNAWARE_OF', fromId: 's4_song', toId: 's4_ev_box_real', label: '宋迟不知真镖箱已调包' },
    ],
    invalidates: [
      { floor: 44, edgeId: 's4_ed_st1' },
      { floor: 68, edgeId: 's4_ed_st2' },
    ],
    resolves: [{ floor: 52, eventId: 's4_ev_loop_res_old', status: 'resolved' }],
    chapters: [
      {
        id: 's4_ch_1',
        floorStart: 1,
        floorEnd: 40,
        title: '雪夜封门与假箱迷局',
        storyTimeSpan: '雪夜初更至二更',
        summary: '段岳调包紫檀镖箱，石磊发现马蹄印引发客栈封门，宋迟翻窗撞上暗器侠女唐挽。',
        keyEntityIds: ['s4_duan', 's4_shi', 's4_song', 's4_tang'],
        milestoneEventIds: ['s4_ev_box_real', 's4_ev_cause3'],
        netStateChanges: ['客栈全员封锁排查'],
        concepts: ['s4_arc_lockdown'],
      },
      {
        id: 's4_ch_2',
        floorStart: 41,
        floorEnd: 80,
        title: '地窖交接与揪出伪装车夫',
        storyTimeSpan: '雪夜三更至黎明',
        summary: '柳三娘协助移交紫檀镖箱给石磊押运，唐挽搜出黑风寨铁蒺藜坐实伪装车夫身份。',
        keyEntityIds: ['s4_liu', 's4_shi', 's4_tang', 's4_chest'],
        milestoneEventIds: ['s4_ev_chest_c', 's4_ev_detail_key'],
        netStateChanges: ['石磊接管真镖箱'],
        concepts: ['s4_arc_reveal'],
      },
    ],
    probes: [
      { caseId: 'val-s4-01', category: 'exact_fact', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '段岳最初把真的紫檀镖箱藏在哪里了？假箱里装的什么？', recentTexts: [], requiredEventIds: ['s4_ev_box_real'], expectedBehavior: '召回第5楼谷仓草垛与石头假箱。', tags: ['val', 'exact'], conceptTags: ['s4_box_swap'] },
      { caseId: 'val-s4-02', category: 'exact_fact', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '书生宋迟有没有进过二楼甲字号房？认识劫镖人吗？', recentTexts: [], requiredEventIds: ['s4_ev_neg'], expectedBehavior: '保留否定事实：从未踏入且不认识。', tags: ['val', 'negation'], conceptTags: ['s4_song_innocent'] },
      { caseId: 'val-s4-03', category: 'exact_fact', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '侠女唐挽在屋檐截下什么暗器提醒了石磊？', recentTexts: ['挽起袖口倒茶的店小二走过大堂。'], requiredEventIds: ['s4_ev_tang_alias'], expectedBehavior: '单字别名“挽”抗“挽起袖口”干扰，召回梅花针。', tags: ['val', 'alias'], conceptTags: ['s4_tang_needle'] },
      { caseId: 'val-s4-04', category: 'synonym_implicit', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '镖师喝完酒昏昏欲睡，谁最先发现酒器里被人下药了？', recentTexts: [], requiredEventIds: ['s4_ev_poison_wine'], expectedBehavior: '隐含线索命中柳三娘发现温酒壶底迷魂散。', tags: ['val', 'implicit'], conceptTags: ['s4_drugged_wine', 'sem_poison'] },
      { caseId: 'val-s4-05', category: 'synonym_implicit', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '从伪装车夫身上搜出了什么带寨名的暗器铁证？', recentTexts: [], requiredEventIds: ['s4_ev_detail_key'], expectedBehavior: '召回黑风寨铁蒺藜。', tags: ['val', 'synonym'], conceptTags: ['s4_caltrop_detail'] },
      { caseId: 'val-s4-06', category: 'multihop_causal', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '宋迟为何被迫翻窗出逃撞上唐挽？从头梳理前因后果。', recentTexts: [], requiredEventIds: ['s4_ev_cause1', 's4_ev_cause2'], alternativeEvidenceGroups: [['s4_ev_cause1', 's4_ev_cause2', 's4_ev_cause3']], expectedBehavior: '多跳因果：马蹄印->封门->翻窗。', tags: ['val', 'causal'], conceptTags: ['s4_bandit_chain'] },
      { caseId: 'val-s4-07', category: 'temporal_state', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '紫檀镖箱最终现在由谁接管押送？', recentTexts: [], requiredEventIds: ['s4_ev_chest_c'], expectedBehavior: '最新状态第68楼石磊接管。', tags: ['val', 'temporal-current'], conceptTags: ['s4_chest_state'] },
      { caseId: 'val-s4-08', category: 'temporal_state', asOfFloor: 55, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 4, bridgeMaxFloors: 4 }, query: '紫檀镖箱眼下暂存在谁手里？', recentTexts: [], requiredEventIds: ['s4_ev_chest_b'], forbiddenSourceIds: ['s4_ev_chest_c'], forbiddenFacts: ['正式接管紫檀镖箱押送进京'], expectedBehavior: 'asOfFloor=55 切面由柳三娘地窖代管，禁泄第68楼石磊接管。', tags: ['val', 'temporal-asof'], conceptTags: ['s4_chest_state'] },
      { caseId: 'val-s4-09', category: 'epistemic_belief', asOfFloor: 98, perspective: { mode: 'character', entityIds: ['s4_song'] }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '书生宋迟盯着镖箱思索，在他认知里真紫檀镖箱在哪？', recentTexts: [], requiredEventIds: ['s4_ev_song_misb'], forbiddenSourceIds: ['s4_ev_secret_cellar', 's4_ev_box_real'], forbiddenFacts: ['地窖暗室机关口诀', '真货早已藏进后院谷仓草垛'], expectedBehavior: '宋迟限知视角：只知大堂假箱误信，禁泄谷仓调包与地窖暗室秘密。', tags: ['val', 'epistemic-pov'], conceptTags: ['s4_song_belief'] },
      { caseId: 'val-s4-10', category: 'epistemic_belief', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '全知视角梳理宋迟的误判与柳三娘段岳地窖藏箱的秘密。', recentTexts: [], requiredEventIds: ['s4_ev_song_misb', 's4_ev_secret_cellar'], expectedBehavior: '全知模式同时召回双方认知差。', tags: ['val', 'epistemic-omni'], conceptTags: ['s4_song_belief', 's4_cellar_secret'] },
      { caseId: 'val-s4-11', category: 'prospective_loop', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '三更雪停，一道黑影撬开屋顶天窗正要潜入客栈大堂！', recentTexts: [], requiredEventIds: ['s4_ev_loop_bell'], expectedBehavior: '触发条件命中天窗潜入，召回唐挽银丝风铃警戒伏笔。', tags: ['val', 'prospective'], conceptTags: ['s4_silver_wire', 'sem_loop_trigger'] },
      { caseId: 'val-s4-12', category: 'prospective_loop', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '后院冻住的水井现在能取水了吗？', recentTexts: [], requiredEventIds: ['s4_ev_loop_res_done'], optionalEventIds: ['s4_ev_loop_res_old'], expectedBehavior: '召回第52楼已化开恢复供水。', tags: ['val', 'prospective-resolved'], conceptTags: ['s4_well'] },
      { caseId: 'val-s4-13', category: 'short_continue', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '继续', recentTexts: ['屋顶风铃突然急促作响，唐挽眼神一凛拔出短刃。'], activeEntityAnchors: [{ entityId: 's4_tang', weight: 1 }], requiredEventIds: ['s4_ev_loop_bell'], expectedBehavior: '短续写召回银丝警戒机关。', tags: ['val', 'short-continue'], conceptTags: ['s4_silver_wire'] },
      { caseId: 'val-s4-14', category: 'short_continue', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '她把那个暗器拍在桌上质问车夫。', recentTexts: ['唐挽冷笑着盯着角落里发抖的伪装车夫。'], activeEntityAnchors: [{ entityId: 's4_tang', weight: 1 }], requiredEventIds: ['s4_ev_detail_key'], expectedBehavior: '指代“那个暗器”命中铁蒺藜。', tags: ['val', 'anaphora'], conceptTags: ['s4_caltrop_detail'] },
      { caseId: 'val-s4-15', category: 'verbatim_quote', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '捕快石磊亮出腰牌立誓时的原话怎么说？', recentTexts: [], requiredEventIds: ['s4_ev_oath'], requiredQuotes: ['只要我还佩着这面玄铁腰牌，青岚客栈今夜绝不放跑一个劫匪。'], expectedBehavior: '保留第58楼誓言原句。', tags: ['val', 'verbatim'], conceptTags: ['s4_shi_oath', 'sem_oath'] },
      { caseId: 'val-s4-16', category: 'verbatim_quote', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '段岳解释假镖箱调包时的原话是什么？', recentTexts: [], requiredEventIds: ['s4_ev_box_real'], requiredQuotes: ['大堂桌上那只箱子全是青石，真货早已藏进后院谷仓草垛。'], expectedBehavior: '保留第5楼原句。', tags: ['val', 'verbatim'], conceptTags: ['s4_box_swap'] },
      { caseId: 'val-s4-17', category: 'hierarchical_drill', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '回顾雪夜封门与假箱迷局上半夜发生了什么？', recentTexts: [], requiredEventIds: ['s4_ch_1'], alternativeEvidenceGroups: [['s4_ev_box_real', 's4_ev_cause3']], expectedBehavior: '召回第一章摘要或里程碑。', tags: ['val', 'hier-overview'], conceptTags: ['s4_arc_lockdown'] },
      { caseId: 'val-s4-18', category: 'hierarchical_drill', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '下半夜揪出内鬼时，唐挽是在车夫身上哪个位置搜出铁蒺藜的？', recentTexts: [], requiredEventIds: ['s4_ev_detail_key'], expectedBehavior: '下钻第74楼原子细节。', tags: ['val', 'hier-drill'], conceptTags: ['s4_caltrop_detail'] },
      { caseId: 'val-s4-19', category: 'branch_governance', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '柳三娘后来对紫檀镖箱和石磊采取了什么行动？', recentTexts: [], requiredEventIds: ['s4_ev_swipe0'], forbiddenSourceIds: ['s4_ev_swipe1'], forbiddenFacts: ['携紫檀镖箱独自趁雪夜潜逃'], expectedBehavior: '废弃潜逃 Swipe 1 严格隔离。', tags: ['val', 'governance'], conceptTags: ['s4_cellar_open'] },
      { caseId: 'val-s4-20', category: 'empty_unknown', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '伦敦地铁罢工事件影响了谁的行程？', recentTexts: [], requiredEventIds: [], expectedBehavior: '无关未知事件返回空/低召回。', tags: ['val', 'empty'], conceptTags: ['unknown_london_tube'] },
      { caseId: 'val-s4-21', category: 'empty_unknown', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '嗯嗯，火炉真暖和。', recentTexts: [], requiredEventIds: [], expectedBehavior: '低信息闲聊不强制填满远期事件。', tags: ['val', 'empty-lowinfo'], conceptTags: ['unknown_warm_stove'] },
      { caseId: 'val-s4-22', category: 'scale_resilience', asOfFloor: 98, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '汇总青岚客栈从真箱调包到石磊正式押运的关键节点。', recentTexts: [], requiredEventIds: ['s4_ev_box_real', 's4_ev_chest_c'], expectedBehavior: '百楼图谱多目标召回零溢出、依赖完整。', tags: ['val', 'scale'], conceptTags: ['s4_box_swap', 's4_chest_state'] },
    ],
  };
}

function specBlindHeirloom(): StorySpec {
  // 130 floors, 24 probes — 物品多次流转：《九窍玉蝉辗转记》
  return {
    storyId: 'story-blind-heirloom',
    title: '九窍玉蝉辗转记',
    genre: '物品多次流转',
    split: 'blind-test',
    totalFloors: 130,
    entities: [
      { id: 's5_qi', name: '齐远', kind: 'character', summary: '恒昌典当行大掌柜' },
      { id: 's5_lin', name: '林素', kind: 'character', summary: '江南昆曲名伶' },
      { id: 's5_qian', name: '钱德海', kind: 'character', summary: '两淮大盐商' },
      { id: 's5_yan', name: '严宽', kind: 'character', summary: '玉雕修复巧匠' },
      { id: 's5_gu', name: '顾昭', kind: 'character', summary: '游历四方的少侠' },
      { id: 's5_cicada', name: '九窍玉蝉', kind: 'item', summary: '汉代陪葬古玉信物' },
    ],
    hubActorId: 's5_qi',
    routineLines: [
      '恒昌当铺，齐远验看玉器。',
      '运河漕船往来，戏园飘笛声。',
      '学徒拂去架尘，装订当票。',
      '傍晚闭门板，门廊灯笼轻晃。',
    ],
    events: [
      { id: 's5_ev_own1', floor: 4, actors: ['s5_qi'], targets: ['s5_cicada'], atom: '林素为替病重师傅筹诊金将祖传九窍玉蝉典当给恒昌当铺齐远，立下三年活当之约', quotes: ['此蝉系活当之物，三年期内凭红印当票原银赎回。'], concepts: ['s5_cicada_chain', 'sem_heirloom'] },
      { id: 's5_ev_neg', floor: 10, actors: ['s5_qi'], targets: ['s5_qian'], atom: '齐远当场回绝盐商钱德海高价强买，没有把九窍玉蝉私下卖断', concepts: ['s5_no_sale'] },
      { id: 's5_ev_own2', floor: 24, actors: ['s5_qian'], targets: ['s5_cicada'], atom: '钱德海勾结恶仆伪造死当文书从当铺强行提走九窍玉蝉', concepts: ['s5_cicada_chain', 's5_forge_chain'] },
      { id: 's5_ev_cause_crack', floor: 38, actors: ['s5_qian'], targets: ['s5_yan', 's5_cicada'], atom: '钱德海宴客炫耀时不慎摔裂玉蝉左翼，急请玉雕巧匠严宽暗中修补', causalNotes: '强夺玉蝉后炫耀失手', concepts: ['s5_forge_chain'] },
      { id: 's5_ev_own3', floor: 46, actors: ['s5_yan'], targets: ['s5_cicada'], atom: '严宽修补时发现玉蝉腹内暗藏前朝藏宝铜片遂以赝品调包留下真九窍玉蝉', concepts: ['s5_cicada_chain', 's5_forge_chain'] },
      { id: 's5_ev_own4', floor: 82, actors: ['s5_yan'], targets: ['s5_gu', 's5_cicada'], atom: '严宽临终前将真九窍玉蝉托付少侠顾昭物归原主交还林素', concepts: ['s5_cicada_chain', 'sem_heirloom'] },
      { id: 's5_ev_own5', floor: 104, actors: ['s5_gu'], targets: ['s5_lin', 's5_cicada'], atom: '顾昭在戏园后台将真九窍玉蝉与腹内铜片完整交还林素收执', concepts: ['s5_cicada_chain', 'sem_heirloom'] },
      { id: 's5_ev_syn_pawn', floor: 16, actors: ['s5_lin'], targets: ['s5_qi'], atom: '林素约定中秋戏园散场后到荷花桥亭核对红印当票存根', concepts: ['s5_bridge_meet', 'sem_rendezvous'] },
      { id: 's5_ev_qian_misb', floor: 52, modality: 'BELIEF', actors: ['s5_qian'], atom: '盐商钱德海一直深信自己锦盒里锁着的是完好无损的真九窍玉蝉', concepts: ['s5_qian_belief'] },
      { id: 's5_ev_secret_fake', floor: 54, actors: ['s5_yan', 's5_gu'], atom: '严宽向顾昭坦白钱德海锦盒中只是滑石仿制的假玉蝉且严禁走漏风声', concepts: ['s5_fake_secret'] },
      { id: 's5_ev_loop_copper', floor: 48, actors: ['s5_yan'], targets: ['s5_cicada'], atom: '严宽在玉蝉底座刻下极浅水波纹记号', openLoop: { id: 's5_lp_warm', description: '温水浸泡玉蝉底座可弹开暗扣取出前朝铜片', triggerCondition: '将九窍玉蝉浸入温热清茶或热水盏中时', status: 'open' }, concepts: ['s5_water_trigger', 'sem_loop_trigger'] },
      { id: 's5_ev_loop_debt', floor: 20, actors: ['s5_lin'], atom: '林素需凑齐三百两白银赎回活当', openLoop: { id: 's5_lp_redeem', description: '筹银赎当', triggerCondition: '筹足三百两银子时', status: 'open' }, concepts: ['s5_redeem'] },
      { id: 's5_ev_loop_debt_res', floor: 92, actors: ['s5_lin'], targets: ['s5_qi'], atom: '林素连演十场义演凑足三百两白银并在官府见证下结清当票银两', concepts: ['s5_redeem'] },
      { id: 's5_ev_oath', floor: 84, actors: ['s5_gu'], targets: ['s5_yan'], atom: '顾昭在严宽病榻前郑重立誓必将真玉蝉送回林素手中', quotes: ['严老前辈放心，顾昭就算踏遍江南，也必亲手将九窍玉蝉交还林姑娘。'], spanSpeaker: '顾昭', concepts: ['s5_gu_oath', 'sem_oath'] },
      { id: 's5_ev_swipe0', floor: 70, swipeId: 0, actors: ['s5_qi'], atom: '齐远翻出原始账册向官府举报钱德海伪造死当文书', concepts: ['s5_qi_report'] },
      { id: 's5_ev_swipe1', floor: 70, swipeId: 1, actors: ['s5_qi'], atom: '废弃分支：齐远收受贿赂烧毁了恒昌当铺全部原始账册', concepts: ['s5_qi_bribe'] },
      { id: 's5_ev_detail_stamp', floor: 96, actors: ['s5_qi'], atom: '齐远指出伪造死当文书上的骑缝印章左下角缺了半笔回字纹', concepts: ['s5_seal_defect'] },
    ],
    edges: [
      { id: 's5_ed_st1', floor: 4, kind: 'STATE', fromId: 's5_qi', toId: 's5_cicada', label: '恒昌当铺活当保管' },
      { id: 's5_ed_st2', floor: 24, kind: 'STATE', fromId: 's5_qian', toId: 's5_cicada', label: '强提占有玉蝉' },
      { id: 's5_ed_st3', floor: 46, kind: 'STATE', fromId: 's5_yan', toId: 's5_cicada', label: '调包保管真玉蝉' },
      { id: 's5_ed_st4', floor: 82, kind: 'STATE', fromId: 's5_gu', toId: 's5_cicada', label: '受托护送真玉蝉' },
      { id: 's5_ed_st5', floor: 104, kind: 'STATE', fromId: 's5_lin', toId: 's5_cicada', label: '物归原主林素收执' },
      { id: 's5_ed_c1', floor: 38, kind: 'CAUSES', fromId: 's5_ev_own2', toId: 's5_ev_cause_crack', label: '强夺炫耀致摔裂' },
      { id: 's5_ed_c2', floor: 46, kind: 'ENABLES', fromId: 's5_ev_cause_crack', toId: 's5_ev_own3', label: '送修契机得以调包' },
      { id: 's5_ed_misb', floor: 52, kind: 'MISBELIEVES', fromId: 's5_qian', toId: 's5_ev_qian_misb', label: '误以为锦盒内是真玉蝉' },
      { id: 's5_ed_conc', floor: 54, kind: 'CONCEALS', fromId: 's5_yan', toId: 's5_ev_secret_fake', label: '对钱德海隐瞒滑石赝品调包' },
      { id: 's5_ed_unaw', floor: 54, kind: 'UNAWARE_OF', fromId: 's5_qian', toId: 's5_ev_secret_fake', label: '钱德海不知手中乃假玉蝉' },
    ],
    invalidates: [
      { floor: 24, edgeId: 's5_ed_st1' },
      { floor: 46, edgeId: 's5_ed_st2' },
      { floor: 82, edgeId: 's5_ed_st3' },
      { floor: 104, edgeId: 's5_ed_st4' },
    ],
    resolves: [{ floor: 92, eventId: 's5_ev_loop_debt', status: 'resolved' }],
    chapters: [
      {
        id: 's5_ch_1',
        floorStart: 1,
        floorEnd: 50,
        title: '活当强夺与巧匠调包',
        storyTimeSpan: '首年秋至次年春',
        summary: '林素活当九窍玉蝉，钱德海伪造文书强夺并摔裂玉蝉，巧匠严宽发现铜片后以假换真。',
        keyEntityIds: ['s5_lin', 's5_qi', 's5_qian', 's5_yan', 's5_cicada'],
        milestoneEventIds: ['s5_ev_own1', 's5_ev_own3'],
        netStateChanges: ['真玉蝉转入严宽之手'],
        concepts: ['s5_arc_swap'],
      },
      {
        id: 's5_ch_2',
        floorStart: 51,
        floorEnd: 110,
        title: '公堂揭伪与物归原主',
        storyTimeSpan: '次年夏至秋',
        summary: '齐远举报伪造当票印章破绽，严宽临终托付顾昭，最终真玉蝉完整归还林素。',
        keyEntityIds: ['s5_qi', 's5_gu', 's5_lin', 's5_cicada'],
        milestoneEventIds: ['s5_ev_detail_stamp', 's5_ev_own5'],
        netStateChanges: ['玉蝉归还林素'],
        concepts: ['s5_arc_return'],
      },
    ],
    probes: [
      { caseId: 'blind-s5-01', category: 'exact_fact', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '林素最初为何典当九窍玉蝉？约定的活当期限是几年？', recentTexts: [], requiredEventIds: ['s5_ev_own1'], expectedBehavior: '远期120+楼前精确事实召回。', tags: ['blind', 'exact-far'], conceptTags: ['s5_cicada_chain', 'sem_heirloom'] },
      { caseId: 'blind-s5-02', category: 'exact_fact', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '齐远当初有没有答应把九窍玉蝉私下卖断给钱德海？', recentTexts: [], requiredEventIds: ['s5_ev_neg'], expectedBehavior: '否定事实召回：当场回绝未私卖。', tags: ['blind', 'negation'], conceptTags: ['s5_no_sale'] },
      { caseId: 'blind-s5-03', category: 'synonym_implicit', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '中秋散戏后她换上素衣出门赴约，要去哪里核对凭证？', recentTexts: [], requiredEventIds: ['s5_ev_syn_pawn'], expectedBehavior: '同义改写“赴约”命中荷花桥亭核对当票存根。', tags: ['blind', 'synonym'], conceptTags: ['s5_bridge_meet', 'sem_rendezvous'] },
      { caseId: 'blind-s5-04', category: 'synonym_implicit', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '假当票骑缝印记上露出的细微破绽是什么？', recentTexts: [], requiredEventIds: ['s5_ev_detail_stamp'], expectedBehavior: '隐含线索命中左下角缺半笔回字纹。', tags: ['blind', 'implicit'], conceptTags: ['s5_seal_defect'] },
      { caseId: 'blind-s5-05', category: 'multihop_causal', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '严宽为何有机会用假玉蝉调包留下真九窍玉蝉？起因和中间转折是什么？', recentTexts: [], requiredEventIds: ['s5_ev_own2', 's5_ev_cause_crack'], alternativeEvidenceGroups: [['s5_ev_own2', 's5_ev_cause_crack', 's5_ev_own3']], expectedBehavior: '多跳因果链：伪造强提->宴客摔裂->送修调包。', tags: ['blind', 'causal'], conceptTags: ['s5_forge_chain'] },
      { caseId: 'blind-s5-06', category: 'temporal_state', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '历经五次流转后，真九窍玉蝉如今在谁手中？', recentTexts: [], requiredEventIds: ['s5_ev_own5'], expectedBehavior: '最新状态第104楼林素收执。', tags: ['blind', 'temporal-current'], conceptTags: ['s5_cicada_chain'] },
      { caseId: 'blind-s5-07', category: 'temporal_state', asOfFloor: 60, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 4, bridgeMaxFloors: 4 }, query: '真九窍玉蝉目前实际由谁保管？', recentTexts: [], requiredEventIds: ['s5_ev_own3'], forbiddenSourceIds: ['s5_ev_own4', 's5_ev_own5'], forbiddenFacts: ['托付少侠顾昭', '完整交还林素收执'], expectedBehavior: 'asOfFloor=60 切面在严宽手里，严禁泄露第82/104楼未来流转。', tags: ['blind', 'temporal-asof'], conceptTags: ['s5_cicada_chain'] },
      { caseId: 'blind-s5-08', category: 'temporal_state', asOfFloor: 90, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 4, bridgeMaxFloors: 4 }, query: '此时真九窍玉蝉在谁手上护送？', recentTexts: [], requiredEventIds: ['s5_ev_own4'], forbiddenSourceIds: ['s5_ev_own5'], forbiddenFacts: ['完整交还林素收执'], expectedBehavior: 'asOfFloor=90 切面在顾昭手上，严禁泄露第104楼交还林素。', tags: ['blind', 'temporal-asof'], conceptTags: ['s5_cicada_chain'] },
      { caseId: 'blind-s5-09', category: 'temporal_state', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '回溯早期流转史：钱德海当初是通过什么手段从当铺拿到玉蝉的？', recentTexts: [], requiredEventIds: ['s5_ev_own2'], expectedBehavior: '历史回溯已失效状态第24楼。', tags: ['blind', 'temporal-history'], conceptTags: ['s5_cicada_chain', 's5_forge_chain'] },
      { caseId: 'blind-s5-10', category: 'epistemic_belief', asOfFloor: 128, perspective: { mode: 'character', entityIds: ['s5_qian'] }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '钱德海抚摸锦盒准备拿玉蝉去行贿，他觉得盒中玉蝉真假如何？', recentTexts: [], requiredEventIds: ['s5_ev_qian_misb'], forbiddenSourceIds: ['s5_ev_secret_fake'], forbiddenFacts: ['滑石仿制的假玉蝉'], expectedBehavior: '钱德海限知视角：只知其真品误信，禁泄严宽顾昭的滑石假蝉真相。', tags: ['blind', 'epistemic-pov'], conceptTags: ['s5_qian_belief'] },
      { caseId: 'blind-s5-11', category: 'epistemic_belief', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '全知视角说明钱德海的错觉与严宽调包赝品的真相。', recentTexts: [], requiredEventIds: ['s5_ev_qian_misb', 's5_ev_secret_fake'], expectedBehavior: '全知视角同时展示误信与调包隐瞒。', tags: ['blind', 'epistemic-omni'], conceptTags: ['s5_qian_belief', 's5_fake_secret'] },
      { caseId: 'blind-s5-12', category: 'prospective_loop', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '林素端起一盏温热清茶，轻轻把九窍玉蝉浸入热水盏中清洗。', recentTexts: [], requiredEventIds: ['s5_ev_loop_copper'], expectedBehavior: '触发条件匹配温水浸泡，召回底座暗扣弹出铜片伏笔。', tags: ['blind', 'prospective'], conceptTags: ['s5_water_trigger', 'sem_loop_trigger'] },
      { caseId: 'blind-s5-13', category: 'prospective_loop', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '林素筹集三百两赎当银两的事办妥了吗？', recentTexts: [], requiredEventIds: ['s5_ev_loop_debt_res'], optionalEventIds: ['s5_ev_loop_debt'], expectedBehavior: '召回第92楼结清当票结果。', tags: ['blind', 'prospective-resolved'], conceptTags: ['s5_redeem'] },
      { caseId: 'blind-s5-14', category: 'short_continue', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '继续', recentTexts: ['热茶雾气升腾，九窍玉蝉底座隐约浮现浅浅水波纹。'], activeEntityAnchors: [{ entityId: 's5_lin', weight: 1 }], requiredEventIds: ['s5_ev_loop_copper'], expectedBehavior: '短续写结合水波纹热茶召回暗扣机关。', tags: ['blind', 'short-continue'], conceptTags: ['s5_water_trigger'] },
      { caseId: 'blind-s5-15', category: 'short_continue', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '大掌柜把那处破绽指给知府大人看。', recentTexts: ['公堂之上齐远摊开伪造的死当文书。'], activeEntityAnchors: [{ entityId: 's5_qi', weight: 1 }], requiredEventIds: ['s5_ev_detail_stamp'], expectedBehavior: '指代“那处破绽”召回回字纹缺笔。', tags: ['blind', 'anaphora'], conceptTags: ['s5_seal_defect'] },
      { caseId: 'blind-s5-16', category: 'verbatim_quote', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '顾昭在严宽病榻前立誓送还玉蝉的原话是什么？', recentTexts: [], requiredEventIds: ['s5_ev_oath'], requiredQuotes: ['严老前辈放心，顾昭就算踏遍江南，也必亲手将九窍玉蝉交还林姑娘。'], expectedBehavior: '完整保留第84楼承诺原句。', tags: ['blind', 'verbatim'], conceptTags: ['s5_gu_oath', 'sem_oath'] },
      { caseId: 'blind-s5-17', category: 'verbatim_quote', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '林素最初典当玉蝉时定下活当契约的原话怎么说？', recentTexts: [], requiredEventIds: ['s5_ev_own1'], requiredQuotes: ['此蝉系活当之物，三年期内凭红印当票原银赎回。'], expectedBehavior: '保留第4楼契约原句。', tags: ['blind', 'verbatim'], conceptTags: ['s5_cicada_chain'] },
      { caseId: 'blind-s5-18', category: 'hierarchical_drill', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '概括活当强夺与巧匠调包前半段主线。', recentTexts: [], requiredEventIds: ['s5_ch_1'], alternativeEvidenceGroups: [['s5_ev_own1', 's5_ev_own3']], expectedBehavior: '召回第一章摘要或里程碑。', tags: ['blind', 'hier-overview'], conceptTags: ['s5_arc_swap'] },
      { caseId: 'blind-s5-19', category: 'hierarchical_drill', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '公堂揭伪中齐远指出印章具体缺了哪半笔？', recentTexts: [], requiredEventIds: ['s5_ev_detail_stamp'], expectedBehavior: '下钻第96楼原子细节。', tags: ['blind', 'hier-drill'], conceptTags: ['s5_seal_defect'] },
      { caseId: 'blind-s5-20', category: 'branch_governance', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '齐远面对钱德海伪造文书最终如何处理恒昌当铺的原始账册？', recentTexts: [], requiredEventIds: ['s5_ev_swipe0'], forbiddenSourceIds: ['s5_ev_swipe1'], forbiddenFacts: ['收受贿赂烧毁了恒昌当铺全部原始账册'], expectedBehavior: '隔离废弃 Swipe 1 受贿烧账分支。', tags: ['blind', 'governance'], conceptTags: ['s5_qi_report'] },
      { caseId: 'blind-s5-21', category: 'empty_unknown', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '银河帝国激光炮是什么时候启用的？', recentTexts: [], requiredEventIds: [], expectedBehavior: '未知科幻主题返回空/低召回。', tags: ['blind', 'empty'], conceptTags: ['unknown_laser'] },
      { caseId: 'blind-s5-22', category: 'empty_unknown', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '今天天气不错，随便转转。', recentTexts: [], requiredEventIds: [], expectedBehavior: '低信息闲聊不强制拉远期记忆。', tags: ['blind', 'empty-lowinfo'], conceptTags: ['unknown_stroll'] },
      { caseId: 'blind-s5-23', category: 'scale_resilience', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '串联九窍玉蝉从第4楼活当到第104楼归还林素的始末节点。', recentTexts: [], requiredEventIds: ['s5_ev_own1', 's5_ev_own5'], expectedBehavior: '跨百楼双目标召回零溢出、依赖完整。', tags: ['blind', 'scale'], conceptTags: ['s5_cicada_chain', 'sem_heirloom'] },
      { caseId: 'blind-s5-24', category: 'scale_resilience', asOfFloor: 128, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '核对齐远举报文书与顾昭临终受托两件关键事件。', recentTexts: [], requiredEventIds: ['s5_ev_swipe0', 's5_ev_oath'], expectedBehavior: '高频枢纽齐远下稳定覆盖双事件。', tags: ['blind', 'scale-hub'], conceptTags: ['s5_qi_report', 's5_gu_oath'] },
    ],
  };
}

function specBlindTimejump(): StorySpec {
  // 160 floors, 24 probes — 跳时与倒叙：《长安十年灯》
  return {
    storyId: 'story-blind-timejump',
    title: '长安十年灯',
    genre: '跳时与倒叙',
    split: 'blind-test',
    totalFloors: 160,
    entities: [
      { id: 's6_yan', name: '晏清', kind: 'character', summary: '太乐署盲眼琵琶乐师' },
      { id: 's6_xiao', name: '萧景', kind: 'character', summary: '金吾卫镇抚校尉' },
      { id: 's6_jiang', name: '姜禾', kind: 'character', summary: '平康坊游方医女' },
      { id: 's6_zhou', name: '周衍', kind: 'character', summary: '司天监观星丞' },
      { id: 's6_feng', name: '冯彻', kind: 'character', summary: '西市胡商东家' },
      { id: 's6_lamp', name: '莲花铜灯', kind: 'item', summary: '上元节定情信物' },
    ],
    hubActorId: 's6_yan',
    routineLines: [
      '朱雀街暮鼓，晏清校琵琶弦。',
      '西市胡肆飘香，灯影拉长。',
      '太液池拂柳，乐童抄录新谱。',
      '长夜更漏滴答，春秋流转。',
    ],
    events: [
      { id: 's6_ev_y1_lamp', floor: 4, timeMark: { days: 1, slot: '夜', anchor: '贞观元年上元夜' }, actors: ['s6_yan', 's6_xiao'], targets: ['s6_lamp'], atom: '贞观元年上元夜萧景在朱雀桥赠予晏清一盏刻有并蒂莲纹的莲花铜灯', quotes: ['十年之后上元夜，你若提此铜灯立于朱雀桥，我必赴约。'], concepts: ['s6_lantern_oath', 'sem_timejump', 'sem_oath'] },
      { id: 's6_ev_neg', floor: 11, actors: ['s6_jiang'], targets: ['s6_yan'], atom: '医女姜禾诊查后明确告知晏清双目并非天生失明，而是幼年误服寒毒所致', concepts: ['s6_eye_diagnosis'] },
      { id: 's6_ev_cause1', floor: 18, actors: ['s6_feng'], targets: ['s6_zhou'], atom: '胡商冯彻收买司天监周衍篡改星象奏章诬陷萧家通胡', concepts: ['s6_exile_chain'] },
      { id: 's6_ev_cause2', floor: 30, actors: ['s6_xiao'], atom: '萧景受星象诬陷牵连被贬流放西域沙州十年', causalNotes: '司天监伪造星象奏章', concepts: ['s6_exile_chain'] },
      { id: 's6_ev_cause3', floor: 52, timeMark: { jump: '五年后', anchor: '贞观六年秋' }, actors: ['s6_yan'], atom: '五年后晏清为替萧景翻案孤身潜入西市商行查账', concepts: ['s6_exile_chain', 'sem_timejump'] },
      { id: 's6_ev_flashback', floor: 72, timeMark: { anchor: '倒叙·十年前幼时记忆' }, actors: ['s6_feng', 's6_yan'], atom: '倒叙回忆揭晓：十年前正是冯彻在太乐署汤药中混入雪莲寒毒致幼年晏清失明', concepts: ['s6_flashback_poison', 'sem_poison', 'sem_timejump'] },
      { id: 's6_ev_lamp_a', floor: 5, actors: ['s6_yan'], targets: ['s6_lamp'], atom: '晏清将莲花铜灯日夜供奉在乐坊案头', concepts: ['s6_lamp_state'] },
      { id: 's6_ev_lamp_b', floor: 62, actors: ['s6_jiang'], targets: ['s6_lamp'], atom: '乐坊失火时医女姜禾抢出莲花铜灯暂藏在医馆药橱', concepts: ['s6_lamp_state'] },
      { id: 's6_ev_lamp_c', floor: 112, timeMark: { jump: '又五年后', anchor: '贞观十一年上元夜' }, actors: ['s6_xiao'], targets: ['s6_yan', 's6_lamp'], atom: '十年期满萧景奉诏回京，从姜禾处取回莲花铜灯亲手点亮赴朱雀桥之约', concepts: ['s6_lamp_state', 'sem_rendezvous', 'sem_timejump'] },
      { id: 's6_ev_zhou_misb', floor: 84, modality: 'BELIEF', actors: ['s6_zhou'], atom: '司天监周衍以为当年的星象篡改底稿早已在贞观四年大水中毁灭', concepts: ['s6_zhou_belief'] },
      { id: 's6_ev_secret_draft', floor: 88, actors: ['s6_jiang', 's6_yan'], atom: '姜禾与晏清秘密将周衍亲笔星象底稿抄本封存在太乐署编钟底座中并严守机密', concepts: ['s6_draft_secret'] },
      { id: 's6_ev_loop_bell', floor: 36, actors: ['s6_jiang'], targets: ['s6_yan'], atom: '姜禾配制出一剂珍稀九转还明散藏于白玉瓷瓶', openLoop: { id: 's6_lp_cure', description: '以冰泉煎服九转还明散可彻底拔除寒毒复明', triggerCondition: '寻获西域天山冰泉水并查明寒毒源头时', status: 'open' }, concepts: ['s6_cure_loop', 'sem_loop_trigger'] },
      { id: 's6_ev_loop_old', floor: 42, actors: ['s6_xiao'], atom: '萧景托商队带回沙州家书待递交乐坊', openLoop: { id: 's6_lp_letter', description: '递交沙州家书', triggerCondition: '西域商队入长安西市时', status: 'open' }, concepts: ['s6_letter_loop'] },
      { id: 's6_ev_loop_res', floor: 96, actors: ['s6_yan'], atom: '晏清终于收到商队送达的沙州家书确认萧景平安归期', concepts: ['s6_letter_loop'] },
      { id: 's6_ev_oath_zhou', floor: 124, actors: ['s6_xiao'], targets: ['s6_zhou'], atom: '萧景在御前质问周衍当庭宣读昭雪奏词', quotes: ['十年冤案铁证如山，编钟之下星象底稿字字泣血！'], spanSpeaker: '萧景', concepts: ['s6_court_oath', 'sem_oath'] },
      { id: 's6_ev_swipe0', floor: 102, swipeId: 0, actors: ['s6_yan'], atom: '晏清选择留在长安城静待十年上元之约并继续搜集冯彻罪证', concepts: ['s6_yan_stay'] },
      { id: 's6_ev_swipe1', floor: 102, swipeId: 1, actors: ['s6_yan'], atom: '废弃分支：晏清心灰意冷剃度入终南山不再过问尘事', concepts: ['s6_yan_leave'] },
      { id: 's6_ev_detail_bell', floor: 132, actors: ['s6_xiao'], atom: '萧景亲手揭开太乐署第三口青铜编钟底座暗槽取出周衍签押的星象原稿', concepts: ['s6_bell_slot_detail'] },
    ],
    edges: [
      { id: 's6_ed_c1', floor: 30, kind: 'CAUSES', fromId: 's6_ev_cause1', toId: 's6_ev_cause2', label: '伪造星象致流放十年' },
      { id: 's6_ed_c2', floor: 52, kind: 'ENABLES', fromId: 's6_ev_cause2', toId: 's6_ev_cause3', label: '冤案促使潜入商行查账' },
      { id: 's6_ed_st1', floor: 5, kind: 'STATE', fromId: 's6_yan', toId: 's6_lamp', label: '供奉案头' },
      { id: 's6_ed_st2', floor: 62, kind: 'STATE', fromId: 's6_jiang', toId: 's6_lamp', label: '火中抢出暂藏医馆' },
      { id: 's6_ed_st3', floor: 112, kind: 'STATE', fromId: 's6_xiao', toId: 's6_lamp', label: '取回铜灯点亮赴约' },
      { id: 's6_ed_misb', floor: 84, kind: 'MISBELIEVES', fromId: 's6_zhou', toId: 's6_ev_zhou_misb', label: '误信星象底稿已毁于大水' },
      { id: 's6_ed_conc', floor: 88, kind: 'CONCEALS', fromId: 's6_jiang', toId: 's6_ev_secret_draft', label: '对周衍隐瞒底稿藏于编钟' },
      { id: 's6_ed_unaw', floor: 88, kind: 'UNAWARE_OF', fromId: 's6_zhou', toId: 's6_ev_secret_draft', label: '周衍不知底稿仍存世' },
    ],
    invalidates: [
      { floor: 62, edgeId: 's6_ed_st1' },
      { floor: 112, edgeId: 's6_ed_st2' },
    ],
    resolves: [{ floor: 96, eventId: 's6_ev_loop_old', status: 'resolved' }],
    chapters: [
      {
        id: 's6_ch_1',
        floorStart: 1,
        floorEnd: 55,
        title: '上元赠灯与西域流放',
        storyTimeSpan: '贞观元年至六年',
        summary: '萧景赠莲花铜灯立十年之约，却遭冯彻与周衍伪造星象陷害流放沙州，五年后晏清潜入西市追查。',
        keyEntityIds: ['s6_yan', 's6_xiao', 's6_feng', 's6_zhou', 's6_lamp'],
        milestoneEventIds: ['s6_ev_y1_lamp', 's6_ev_cause2'],
        netStateChanges: ['萧景流放沙州'],
        concepts: ['s6_arc_exile'],
      },
      {
        id: 's6_ch_2',
        floorStart: 56,
        floorEnd: 138,
        title: '倒叙真相与十年昭雪',
        storyTimeSpan: '贞观六年至十一年',
        summary: '倒叙揭晓冯彻当年下寒毒致盲真相，十年期满萧景归京于编钟底座起获星象原稿当庭昭雪。',
        keyEntityIds: ['s6_yan', 's6_xiao', 's6_jiang', 's6_zhou'],
        milestoneEventIds: ['s6_ev_flashback', 's6_ev_detail_bell'],
        netStateChanges: ['十年冤案昭雪'],
        concepts: ['s6_arc_vindicate'],
      },
    ],
    probes: [
      { caseId: 'blind-s6-01', category: 'exact_fact', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '一百五十多楼前贞观元年上元夜，萧景在朱雀桥送了晏清什么信物？', recentTexts: [], requiredEventIds: ['s6_ev_y1_lamp'], expectedBehavior: '超远期150+楼前精确事实召回。', tags: ['blind', 'exact-150f'], conceptTags: ['s6_lantern_oath', 'sem_timejump'] },
      { caseId: 'blind-s6-02', category: 'exact_fact', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '医女姜禾诊查后确认晏清是不是天生失明？真正病因是什么？', recentTexts: [], requiredEventIds: ['s6_ev_neg'], expectedBehavior: '否定事实召回：并非天生，乃误服寒毒。', tags: ['blind', 'negation'], conceptTags: ['s6_eye_diagnosis'] },
      { caseId: 'blind-s6-03', category: 'synonym_implicit', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '当年在乐坊饮药中暗害幼年晏清眼睛的真凶是谁？', recentTexts: [], requiredEventIds: ['s6_ev_flashback'], expectedBehavior: '倒叙隐含毒害线索命中冯彻下雪莲寒毒。', tags: ['blind', 'implicit', 'flashback'], conceptTags: ['s6_flashback_poison', 'sem_poison'] },
      { caseId: 'blind-s6-04', category: 'synonym_implicit', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '十年期满那夜谁提着亮起的灯笼按旧约赶往朱雀桥会面？', recentTexts: [], requiredEventIds: ['s6_ev_lamp_c'], expectedBehavior: '同义改写赴约命中第112楼萧景赴朱雀桥之约。', tags: ['blind', 'synonym'], conceptTags: ['s6_lamp_state', 'sem_rendezvous'] },
      { caseId: 'blind-s6-05', category: 'multihop_causal', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '晏清五年后为何孤身潜入西市商行查账？幕后陷害链条是什么？', recentTexts: [], requiredEventIds: ['s6_ev_cause1', 's6_ev_cause2'], alternativeEvidenceGroups: [['s6_ev_cause1', 's6_ev_cause2', 's6_ev_cause3']], expectedBehavior: '多跳因果链：冯彻收买周衍篡改星象->萧景流放->晏清查账。', tags: ['blind', 'causal'], conceptTags: ['s6_exile_chain'] },
      { caseId: 'blind-s6-06', category: 'temporal_state', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '跨越十年之后，莲花铜灯如今在谁手中？', recentTexts: [], requiredEventIds: ['s6_ev_lamp_c'], expectedBehavior: '最新状态第112楼萧景取回点亮。', tags: ['blind', 'temporal-current'], conceptTags: ['s6_lamp_state'] },
      { caseId: 'blind-s6-07', category: 'temporal_state', asOfFloor: 80, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 4, bridgeMaxFloors: 4 }, query: '乐坊失火后，莲花铜灯现在暂存在何处？', recentTexts: [], requiredEventIds: ['s6_ev_lamp_b'], forbiddenSourceIds: ['s6_ev_lamp_c'], forbiddenFacts: ['十年期满萧景奉诏回京'], expectedBehavior: 'asOfFloor=80 切面在姜禾医馆药橱，严禁泄露第112楼十年后未来。', tags: ['blind', 'temporal-asof'], conceptTags: ['s6_lamp_state'] },
      { caseId: 'blind-s6-08', category: 'temporal_state', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '回溯乐坊失火那年：是谁从火场抢出了莲花铜灯？', recentTexts: [], requiredEventIds: ['s6_ev_lamp_b'], expectedBehavior: '历史回溯已失效状态第62楼姜禾抢灯。', tags: ['blind', 'temporal-history'], conceptTags: ['s6_lamp_state'] },
      { caseId: 'blind-s6-09', category: 'epistemic_belief', asOfFloor: 158, perspective: { mode: 'character', entityIds: ['s6_zhou'] }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '司天监周衍临上朝前仍高枕无忧，他以为那份星象篡改底稿怎么了？', recentTexts: [], requiredEventIds: ['s6_ev_zhou_misb'], forbiddenSourceIds: ['s6_ev_secret_draft', 's6_ev_detail_bell'], forbiddenFacts: ['封存在太乐署编钟底座中', '揭开太乐署第三口青铜编钟底座暗槽'], expectedBehavior: '周衍限知视角：只知大水毁稿误信，禁泄编钟藏稿真相。', tags: ['blind', 'epistemic-pov'], conceptTags: ['s6_zhou_belief'] },
      { caseId: 'blind-s6-10', category: 'epistemic_belief', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '全知视角对照周衍的盲目自信与姜禾晏清密藏底稿的安排。', recentTexts: [], requiredEventIds: ['s6_ev_zhou_misb', 's6_ev_secret_draft'], expectedBehavior: '全知视角展示双方认知差。', tags: ['blind', 'epistemic-omni'], conceptTags: ['s6_zhou_belief', 's6_draft_secret'] },
      { caseId: 'blind-s6-11', category: 'prospective_loop', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '萧景从西域带回天山冰泉水，而且当年雪莲寒毒源头已彻底查明！', recentTexts: [], requiredEventIds: ['s6_ev_loop_bell'], expectedBehavior: '触发条件匹配天山冰泉水与寒毒源头，召回九转还明散复明伏笔。', tags: ['blind', 'prospective'], conceptTags: ['s6_cure_loop', 'sem_loop_trigger'] },
      { caseId: 'blind-s6-12', category: 'prospective_loop', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '萧景托商队寄回的沙州家书送到了吗？', recentTexts: [], requiredEventIds: ['s6_ev_loop_res'], optionalEventIds: ['s6_ev_loop_old'], expectedBehavior: '召回第96楼已收到家书结果。', tags: ['blind', 'prospective-resolved'], conceptTags: ['s6_letter_loop'] },
      { caseId: 'blind-s6-13', category: 'short_continue', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '继续', recentTexts: ['姜禾端来西域天山冰泉水，取出白玉瓷瓶准备煎药。'], activeEntityAnchors: [{ entityId: 's6_jiang', weight: 1 }], requiredEventIds: ['s6_ev_loop_bell'], expectedBehavior: '短续写结合白玉瓷瓶与冰泉水召回九转还明散。', tags: ['blind', 'short-continue'], conceptTags: ['s6_cure_loop'] },
      { caseId: 'blind-s6-14', category: 'short_continue', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '他伸手探向那口编钟底下。', recentTexts: ['萧景步入太乐署大殿停在第三口青铜编钟前。'], activeEntityAnchors: [{ entityId: 's6_xiao', weight: 1 }], requiredEventIds: ['s6_ev_detail_bell'], expectedBehavior: '指代“那口编钟底下”召回取出星象原稿事件。', tags: ['blind', 'anaphora'], conceptTags: ['s6_bell_slot_detail'] },
      { caseId: 'blind-s6-15', category: 'verbatim_quote', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '贞观元年上元夜萧景赠灯立约的原话是什么？', recentTexts: [], requiredEventIds: ['s6_ev_y1_lamp'], requiredQuotes: ['十年之后上元夜，你若提此铜灯立于朱雀桥，我必赴约。'], expectedBehavior: '跨越150+楼完整保留上元夜原话。', tags: ['blind', 'verbatim-far'], conceptTags: ['s6_lantern_oath', 'sem_oath'] },
      { caseId: 'blind-s6-16', category: 'verbatim_quote', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '萧景御前质问周衍昭雪奏词的原话怎么说？', recentTexts: [], requiredEventIds: ['s6_ev_oath_zhou'], requiredQuotes: ['十年冤案铁证如山，编钟之下星象底稿字字泣血！'], expectedBehavior: '保留第124楼御前奏词原句。', tags: ['blind', 'verbatim'], conceptTags: ['s6_court_oath', 'sem_oath'] },
      { caseId: 'blind-s6-17', category: 'hierarchical_drill', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '回顾上元赠灯与西域流放前六年的整体剧情。', recentTexts: [], requiredEventIds: ['s6_ch_1'], alternativeEvidenceGroups: [['s6_ev_y1_lamp', 's6_ev_cause2']], expectedBehavior: '召回第一章摘要或里程碑。', tags: ['blind', 'hier-overview'], conceptTags: ['s6_arc_exile'] },
      { caseId: 'blind-s6-18', category: 'hierarchical_drill', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '十年昭雪时萧景具体是从太乐署第几口青铜编钟底座取出原稿的？', recentTexts: [], requiredEventIds: ['s6_ev_detail_bell'], expectedBehavior: '下钻第132楼原子细节“第三口青铜编钟”。', tags: ['blind', 'hier-drill'], conceptTags: ['s6_bell_slot_detail'] },
      { caseId: 'blind-s6-19', category: 'branch_governance', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '等待归期期间晏清最终是留在长安还是去了终南山？', recentTexts: [], requiredEventIds: ['s6_ev_swipe0'], forbiddenSourceIds: ['s6_ev_swipe1'], forbiddenFacts: ['剃度入终南山不再过问尘事'], expectedBehavior: '隔离废弃 Swipe 1 剃度分支。', tags: ['blind', 'governance'], conceptTags: ['s6_yan_stay'] },
      { caseId: 'blind-s6-20', category: 'empty_unknown', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '工业革命蒸汽机车是在哪座车站首发的？', recentTexts: [], requiredEventIds: [], expectedBehavior: '时代无关未知查询返回空/低召回。', tags: ['blind', 'empty'], conceptTags: ['unknown_steam_train'] },
      { caseId: 'blind-s6-21', category: 'empty_unknown', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '好吧，歇息片刻。', recentTexts: [], requiredEventIds: [], expectedBehavior: '低信息短语不拉取无关远期记忆。', tags: ['blind', 'empty-lowinfo'], conceptTags: ['unknown_rest'] },
      { caseId: 'blind-s6-22', category: 'scale_resilience', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '横跨160楼串联贞观元年赠灯之约与十年后朱雀桥重逢。', recentTexts: [], requiredEventIds: ['s6_ev_y1_lamp', 's6_ev_lamp_c'], expectedBehavior: '超长160楼跨度下零溢出且覆盖始末双节点。', tags: ['blind', 'scale-160f'], conceptTags: ['s6_lantern_oath', 's6_lamp_state'] },
      { caseId: 'blind-s6-23', category: 'scale_resilience', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '整合冯彻下寒毒的倒叙真相与编钟起获星象原稿两大铁证。', recentTexts: [], requiredEventIds: ['s6_ev_flashback', 's6_ev_detail_bell'], expectedBehavior: '高频主角晏清抗噪下稳定召回双铁证。', tags: ['blind', 'scale-hub'], conceptTags: ['s6_flashback_poison', 's6_bell_slot_detail'] },
      { caseId: 'blind-s6-24', category: 'temporal_state', asOfFloor: 158, perspective: { mode: 'omniscient' }, truncation: { keepRecentFloors: 8, bridgeMaxFloors: 3 }, query: '理清时间线：倒叙中冯彻下雪莲寒毒发生在什么时期？', recentTexts: [], requiredEventIds: ['s6_ev_flashback'], expectedBehavior: '区分倒叙故事时间与叙事记录楼层。', tags: ['blind', 'temporal-flashback'], conceptTags: ['s6_flashback_poison', 'sem_timejump'] },
    ],
  };
}

export function buildL2Fixture(): { stories: BenchStory[]; probes: BenchProbe[] } {
  const specs: StorySpec[] = [
    specDevDaily(),
    specDevMystery(),
    specDevWar(),
    specValMultiPov(),
    specBlindHeirloom(),
    specBlindTimejump(),
  ];
  const compiled = specs.map(compileStory);
  return {
    stories: compiled.map((c) => c.story),
    probes: compiled.flatMap((c) => c.probes),
  };
}

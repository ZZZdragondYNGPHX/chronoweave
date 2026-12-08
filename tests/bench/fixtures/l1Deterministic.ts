import { hashText } from '../../../src/core/hash';
import {
  createEmptyManualOverrides,
  type ChapterSummaryNode,
  type EntityNode,
  type EventNode,
  type EvidenceSpan,
  type FloorDelta,
  type GraphEdge,
  type ManualGraphOverrides,
} from '../../../src/types/graph';
import type { BenchProbe, BenchStory } from '../types';

function mkDelta(
  chatId: string,
  floorId: number,
  partial: Partial<FloorDelta> = {},
  swipeId = 0,
): FloorDelta {
  return {
    key: `${chatId}::${floorId}::${swipeId}`,
    chatId,
    floorId,
    swipeId,
    inputHash: `in_${floorId}_${swipeId}`,
    proseHash: hashText(`prose_${chatId}_${floorId}_${swipeId}`),
    mvuHash: '',
    extractedAt: 1000 + floorId * 10 + swipeId,
    status: 'ok',
    upsertEntities: [],
    upsertEvents: [],
    upsertEdges: [],
    invalidateEdgeIds: [],
    resolveLoopIds: [],
    evidenceSpans: [],
    ...partial,
  };
}

function mkEntity(
  id: string,
  name: string,
  kind: EntityNode['kind'],
  summary: string,
  firstFloor: number,
  aliases: string[] = [],
): EntityNode {
  return { id, name, kind, aliases, summary, firstFloor, lastFloor: firstFloor };
}

function mkEvent(
  id: string,
  floorId: number,
  atom: string,
  opts: Partial<EventNode> = {},
): EventNode {
  return {
    id,
    floorId,
    swipeId: opts.swipeId ?? 0,
    modality: opts.modality ?? 'FACT',
    actorIds: opts.actorIds ?? [],
    targetIds: opts.targetIds ?? [],
    atom,
    verbatimQuotes: opts.verbatimQuotes ?? [],
    salience: opts.salience ?? 0.8,
    ...(opts.causalNotes ? { causalNotes: opts.causalNotes } : {}),
    ...(opts.sceneTag ? { sceneTag: opts.sceneTag } : {}),
    ...(opts.openLoop ? { openLoop: opts.openLoop } : {}),
  };
}

function mkEdge(
  id: string,
  kind: GraphEdge['kind'],
  fromId: string,
  toId: string,
  label: string,
  floorId: number,
  opts: Partial<GraphEdge> = {},
): GraphEdge {
  return {
    id,
    kind,
    fromId,
    toId,
    label,
    validFromFloor: opts.validFromFloor ?? floorId,
    sourceFloor: floorId,
    sourceSwipeId: opts.sourceSwipeId ?? 0,
    weight: opts.weight ?? 1,
    ...(opts.detail ? { detail: opts.detail } : {}),
    ...(opts.invalidAtFloor !== undefined ? { invalidAtFloor: opts.invalidAtFloor } : {}),
  };
}

function mkSpan(
  id: string,
  floorId: number,
  speaker: string,
  text: string,
  entityIds: string[],
  eventIds: string[],
  swipeId = 0,
): EvidenceSpan {
  return { id, floorId, swipeId, role: 'assistant', speaker, text, entityIds, eventIds };
}

function fillRoutineFloors(
  chatId: string,
  totalFloors: number,
  existing: Map<number, FloorDelta[]>,
  actorId: string,
  lines: string[],
): FloorDelta[] {
  const result: FloorDelta[] = [];
  for (let f = 0; f <= totalFloors; f++) {
    const custom = existing.get(f);
    if (custom?.length) {
      result.push(...custom);
      continue;
    }
    const line = lines[f % lines.length];
    const evId = `${chatId}_bg_${f}`;
    result.push(
      mkDelta(chatId, f, {
        upsertEvents: [mkEvent(evId, f, line, { actorIds: [actorId], salience: 0.25 })],
        evidenceSpans: f % 10 === 0 ? [mkSpan(`${chatId}_sp_${f}`, f, '旁白', line, [actorId], [evId])] : [],
      }),
    );
  }
  return result;
}

function addToMap(map: Map<number, FloorDelta[]>, delta: FloorDelta) {
  const list = map.get(delta.floorId) ?? [];
  list.push(delta);
  map.set(delta.floorId, list);
}

// ---------------------------------------------------------------------------
// Story L1-A: Exact Facts, Single-char Alias Collision, Negation, Empty Unknown
// ---------------------------------------------------------------------------
function buildL1ExactAndEmpty(): { story: BenchStory; probes: BenchProbe[] } {
  const chatId = 'l1_exact_chat';
  const storyId = 'l1-exact-facts';
  const map = new Map<number, FloorDelta[]>();

  addToMap(
    map,
    mkDelta(chatId, 0, {
      upsertEntities: [
        mkEntity('l1a_linmo', '林墨', 'character', '青河镖局掌柜', 0),
        mkEntity('l1a_linmo2', '林默', 'character', '城西铁匠铺学徒', 0),
        mkEntity('l1a_bai', '白无常', 'character', '幽冥阁暗杀头目', 0, ['白']),
        mkEntity('l1a_shen', '沈砚', 'character', '北城都尉', 0),
        mkEntity('l1a_token', '玄铁虎符', 'item', '调兵凭证', 0),
      ],
      upsertEvents: [mkEvent('l1a_ev_intro', 0, '众人齐聚青河镇集市准备过冬', { actorIds: ['l1a_linmo'] })],
    }),
  );

  // Exact fact target far back at f4
  addToMap(
    map,
    mkDelta(chatId, 4, {
      upsertEvents: [
        mkEvent('l1a_ev_compass', 4, '林墨在青河渡口将失传的星盘罗盘寄存在老船工处的暗格里', {
          actorIds: ['l1a_linmo'],
          salience: 0.9,
          verbatimQuotes: ['星盘罗盘锁在渡口老船工的第三层暗格里。'],
        }),
      ],
      evidenceSpans: [
        mkSpan('l1a_sp_4', 4, '林墨', '星盘罗盘锁在渡口老船工的第三层暗格里。', ['l1a_linmo'], ['l1a_ev_compass']),
      ],
    }),
  );

  // Near-name distractor at f12
  addToMap(
    map,
    mkDelta(chatId, 12, {
      upsertEvents: [
        mkEvent('l1a_ev_linmo2_distractor', 12, '林默在铁匠铺打磨普通铁锅和马蹄铁', {
          actorIds: ['l1a_linmo2'],
          salience: 0.4,
        }),
      ],
    }),
  );

  // Negation target at f5
  addToMap(
    map,
    mkDelta(chatId, 5, {
      upsertEvents: [
        mkEvent('l1a_ev_neg_refusal', 5, '沈砚明确拒绝签署城防密约，没有签字也从未交出玄铁虎符', {
          actorIds: ['l1a_shen'],
          targetIds: ['l1a_token'],
          salience: 0.95,
          verbatimQuotes: ['城防密约我绝不会签，玄铁虎符也绝无可能交出。'],
        }),
      ],
    }),
  );

  // Affirmative distractor at f19
  addToMap(
    map,
    mkDelta(chatId, 19, {
      upsertEvents: [
        mkEvent('l1a_ev_pos_distractor', 19, '沈砚签署了例行冬季粮草采购清单', {
          actorIds: ['l1a_shen'],
          salience: 0.5,
        }),
      ],
    }),
  );

  // Single-char alias target (白无常) vs everyday "白" noise floors
  addToMap(
    map,
    mkDelta(chatId, 6, {
      upsertEvents: [
        mkEvent('l1a_ev_bai_ambush', 6, '白无常在城隍庙屋顶留下黑羽令箭并警告林墨勿插手盐案', {
          actorIds: ['l1a_bai'],
          targetIds: ['l1a_linmo'],
          salience: 0.95,
        }),
      ],
    }),
  );

  // Real noise floors containing "白天/明白/白纸" to trigger single-char alias collision trap
  for (let f = 14; f <= 26; f += 2) {
    addToMap(
      map,
      mkDelta(chatId, f, {
        upsertEvents: [
          mkEvent(`l1a_ev_white_noise_${f}`, f, `大白天伙计拿着白纸记账，大家都明白账目清白无误`, {
            actorIds: ['l1a_linmo2'],
            salience: 0.3,
          }),
        ],
      }),
    );
  }

  const deltas = fillRoutineFloors(chatId, 45, map, 'l1a_linmo2', [
    '青河镇街市微风拂过，茶铺伙计擦拭木桌。',
    '远处传来打更声，石板路泛着微光。',
    '铁匠铺熄了炉火，学徒清扫地面。',
  ]);

  const story: BenchStory = {
    storyId,
    title: '青河镇精确事实与干扰测试集',
    genre: 'l1-exact',
    split: 'l1',
    chatId,
    totalFloors: 45,
    deltas,
    chapters: [],
    manualOverrides: createEmptyManualOverrides(),
    nodeConceptTags: {
      l1a_ev_compass: ['compass', 'deposit', 'ferry'],
      l1a_ev_neg_refusal: ['negation', 'treaty_refusal', 'tiger_tally'],
      l1a_ev_bai_ambush: ['assassin_warning', 'temple_roof'],
    },
  };

  const probes: BenchProbe[] = [
    {
      caseId: 'l1-exact-01',
      storyId,
      split: 'l1',
      category: 'exact_fact',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '林墨把星盘罗盘寄存在哪里了？',
      recentTexts: ['众人需要立刻取回那件星盘罗盘。'],
      requiredEventIds: ['l1a_ev_compass'],
      expectedBehavior: '准确召回第4楼林墨寄存星盘罗盘事件，不被同音近名林默干扰。',
      tags: ['exact', 'near-name', 'far-floor'],
      conceptTags: ['compass', 'deposit', 'ferry'],
    },
    {
      caseId: 'l1-exact-02',
      storyId,
      split: 'l1',
      category: 'exact_fact',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '白无常在城隍庙留下黑羽令箭警告了谁？',
      recentTexts: ['大白天他们讨论着城隍庙屋顶的异常，总算明白真相。'],
      requiredEventIds: ['l1a_ev_bai_ambush'],
      expectedBehavior: '单字别名“白”不应因“白天/明白/白纸”高频噪声淹没真正的白无常事件。',
      tags: ['exact', 'single-char-alias-trap'],
      conceptTags: ['assassin_warning', 'temple_roof'],
    },
    {
      caseId: 'l1-exact-03',
      storyId,
      split: 'l1',
      category: 'exact_fact',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '沈砚有没有签下城防密约、交出玄铁虎符？',
      recentTexts: ['军中传言沈砚已经签署了某份文件。'],
      requiredEventIds: ['l1a_ev_neg_refusal'],
      optionalEventIds: ['l1a_ev_pos_distractor'],
      expectedBehavior: '保留否定语义，准确召回第5楼沈砚拒绝签城防密约与未交虎符的事实。',
      tags: ['exact', 'negation-trap'],
      conceptTags: ['negation', 'treaty_refusal', 'tiger_tally'],
    },
    {
      caseId: 'l1-empty-01',
      storyId,
      split: 'l1',
      category: 'empty_unknown',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '紫禁城外星飞船迫降事件是谁目击的？',
      recentTexts: [],
      requiredEventIds: [],
      expectedBehavior: '剧情从未发生该事件，应返回空或极低远期召回，不强制凑满 Top-K。',
      tags: ['empty', 'unknown-event'],
      conceptTags: ['unknown_spacecraft_mars'],
    },
    {
      caseId: 'l1-empty-02',
      storyId,
      split: 'l1',
      category: 'empty_unknown',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '亚历山大爵士的蒸汽飞艇失窃案进展如何？',
      recentTexts: [],
      requiredEventIds: [],
      expectedBehavior: '完全不存在的角色与物品，应返回空/低召回。',
      tags: ['empty', 'unknown-entity'],
      conceptTags: ['unknown_zeppelin_theft'],
    },
    {
      caseId: 'l1-empty-03',
      storyId,
      split: 'l1',
      category: 'empty_unknown',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '嗯，今天云朵很好看，随便聊聊。',
      recentTexts: [],
      requiredEventIds: [],
      expectedBehavior: '低信息闲聊不应拉回无关远期事件。',
      tags: ['empty', 'low-info'],
      conceptTags: ['unknown_idle_clouds'],
    },
  ];

  return { story, probes };
}

// ---------------------------------------------------------------------------
// Story L1-B: Synonym/Implicit + Multihop Causal + Verbatim Quotes
// ---------------------------------------------------------------------------
function buildL1SynonymCausalQuote(): { story: BenchStory; probes: BenchProbe[] } {
  const chatId = 'l1_syn_causal_chat';
  const storyId = 'l1-synonym-causal-quote';
  const map = new Map<number, FloorDelta[]>();

  addToMap(
    map,
    mkDelta(chatId, 0, {
      upsertEntities: [
        mkEntity('l1b_su', '苏清河', 'character', '江南药商之女', 0),
        mkEntity('l1b_gu', '顾长风', 'character', '江湖剑客', 0),
        mkEntity('l1b_steward', '胡管事', 'character', '黑衣暗探', 0),
        mkEntity('l1b_wei', '魏澜', 'character', '青云派掌门', 0),
      ],
      upsertEvents: [mkEvent('l1b_intro', 0, '众人于江南雨季齐聚姑苏城', { actorIds: ['l1b_su', 'l1b_gu'] })],
    }),
  );

  // Synonym 1: rendezvous
  addToMap(
    map,
    mkDelta(chatId, 4, {
      upsertEvents: [
        mkEvent('l1b_ev_rendezvous', 4, '苏清河与顾长风约定三日后子时在青石码头会面交换账册', {
          actorIds: ['l1b_su', 'l1b_gu'],
          salience: 0.9,
        }),
      ],
    }),
  );
  // Synonym 2: poison
  addToMap(
    map,
    mkDelta(chatId, 6, {
      upsertEvents: [
        mkEvent('l1b_ev_poison', 6, '胡管事趁人不备在碧螺春茶盏中投入慢性断肠散', {
          actorIds: ['l1b_steward'],
          targetIds: ['l1b_gu'],
          salience: 0.95,
        }),
      ],
    }),
  );
  // Synonym 3: umbrella promise vs market distractor
  addToMap(
    map,
    mkDelta(chatId, 7, {
      upsertEvents: [
        mkEvent('l1b_ev_umbrella', 7, '暴雨夜苏清河承诺下次重逢必定亲手送顾长风一把桐油竹骨伞', {
          actorIds: ['l1b_su'],
          targetIds: ['l1b_gu'],
          salience: 0.85,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 17, {
      upsertEvents: [
        mkEvent('l1b_ev_market_distractor', 17, '街角商贩叫卖新鲜枇杷与绸缎', {
          actorIds: ['l1b_su'],
          salience: 0.3,
        }),
      ],
    }),
  );

  // Multihop causal chain: f3 -> f10 -> f18, plus co-occurrence distractor at f14
  addToMap(
    map,
    mkDelta(chatId, 3, {
      upsertEvents: [
        mkEvent('l1b_ev_cause_origin', 3, '胡管事伪造苏家通敌密函并匿名呈送官府', {
          actorIds: ['l1b_steward'],
          targetIds: ['l1b_su'],
          salience: 0.95,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 10, {
      upsertEvents: [
        mkEvent('l1b_ev_cause_mid', 10, '官府查封苏家药行导致顾长风误以为魏澜出卖线索', {
          actorIds: ['l1b_gu'],
          targetIds: ['l1b_wei'],
          causalNotes: '受伪造密函查封连累',
          salience: 0.9,
        }),
      ],
      upsertEdges: [
        mkEdge('l1b_e_c1', 'CAUSES', 'l1b_ev_cause_origin', 'l1b_ev_cause_mid', '引发查封与误会', 10),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 14, {
      upsertEvents: [
        mkEvent('l1b_ev_cooccur_noise', 14, '顾长风与魏澜偶然在同一家面馆吃了一碗阳春面', {
          actorIds: ['l1b_gu', 'l1b_wei'],
          salience: 0.3,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 18, {
      upsertEvents: [
        mkEvent('l1b_ev_cause_conflict', 18, '顾长风闯入青云派山门向魏澜拔剑决裂', {
          actorIds: ['l1b_gu'],
          targetIds: ['l1b_wei'],
          salience: 0.95,
        }),
      ],
      upsertEdges: [
        mkEdge('l1b_e_c2', 'ENABLES', 'l1b_ev_cause_mid', 'l1b_ev_cause_conflict', '促成山门决裂', 18),
      ],
    }),
  );

  // Sabotage -> bridge collapse + Contradicts pair
  addToMap(
    map,
    mkDelta(chatId, 5, {
      upsertEvents: [
        mkEvent('l1b_ev_sabotage', 5, '胡管事深夜锯断南河浮桥主缆铁索', {
          actorIds: ['l1b_steward'],
          salience: 0.9,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 11, {
      upsertEvents: [
        mkEvent('l1b_ev_bridge_collapse', 11, '清晨运药马队驶过南河浮桥时桥面坍塌落水', {
          actorIds: ['l1b_su'],
          salience: 0.9,
        }),
      ],
      upsertEdges: [
        mkEdge('l1b_e_sab', 'CAUSES', 'l1b_ev_sabotage', 'l1b_ev_bridge_collapse', '导致浮桥坍塌', 11),
      ],
    }),
  );

  addToMap(
    map,
    mkDelta(chatId, 8, {
      upsertEvents: [
        mkEvent('l1b_ev_alibi', 8, '胡管事声称子时整一直在城北酒肆独饮从未离开', {
          modality: 'CLAIM',
          actorIds: ['l1b_steward'],
          salience: 0.85,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 15, {
      upsertEvents: [
        mkEvent('l1b_ev_witness', 15, '更夫作证子时整亲眼看见胡管事提着铁锯出现在南河桥头', {
          modality: 'FACT',
          actorIds: ['l1b_steward'],
          salience: 0.9,
        }),
      ],
      upsertEdges: [
        mkEdge('l1b_e_contra', 'CONTRADICTS', 'l1b_ev_witness', 'l1b_ev_alibi', '推翻酒肆不在场证明', 15),
      ],
    }),
  );

  // Verbatim Quotes
  addToMap(
    map,
    mkDelta(chatId, 9, {
      upsertEvents: [
        mkEvent('l1b_ev_oath', 9, '顾长风在祠堂立下重誓保护苏家遗孤', {
          actorIds: ['l1b_gu'],
          targetIds: ['l1b_su'],
          verbatimQuotes: ['若违此誓，剑断人亡，永不入青云山。'],
          salience: 0.95,
        }),
      ],
      evidenceSpans: [
        mkSpan('l1b_sp_oath', 9, '顾长风', '若违此誓，剑断人亡，永不入青云山。', ['l1b_gu', 'l1b_su'], ['l1b_ev_oath']),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 12, {
      upsertEvents: [
        mkEvent('l1b_ev_cipher', 12, '魏澜密授接头暗语给苏清河', {
          actorIds: ['l1b_wei'],
          targetIds: ['l1b_su'],
          verbatimQuotes: ['三更敲东窗，五更渡南桥。'],
          salience: 0.9,
        }),
      ],
      evidenceSpans: [
        mkSpan('l1b_sp_cipher', 12, '魏澜', '三更敲东窗，五更渡南桥。', ['l1b_wei', 'l1b_su'], ['l1b_ev_cipher']),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 16, {
      upsertEvents: [
        mkEvent('l1b_ev_true_decl', 16, '魏澜当众声明青云派绝不交出密册原件', {
          actorIds: ['l1b_wei'],
          verbatimQuotes: ['密册原件宁毁不授，青云派立誓在此。'],
          salience: 0.9,
        }),
      ],
    }),
  );

  const deltas = fillRoutineFloors(chatId, 42, map, 'l1b_su', [
    '姑苏城烟雨蒙蒙，小船沿着运河缓缓前行。',
    '药铺伙计晒干草药，巷口灯笼次第亮起。',
    '夜色渐深，雨点敲打在青瓦屋檐上。',
  ]);

  const story: BenchStory = {
    storyId,
    title: '姑苏同义因果与原话测试集',
    genre: 'l1-syn-causal',
    split: 'l1',
    chatId,
    totalFloors: 42,
    deltas,
    chapters: [],
    manualOverrides: createEmptyManualOverrides(),
    nodeConceptTags: {
      l1b_ev_rendezvous: ['rendezvous', 'dock_meeting'],
      l1b_ev_poison: ['poison', 'bitter_tea'],
      l1b_ev_umbrella: ['umbrella_gift', 'rain_promise'],
      l1b_ev_cause_origin: ['forged_letter', 'causal_feud'],
      l1b_ev_cause_mid: ['shop_sealed', 'causal_feud'],
      l1b_ev_cause_conflict: ['sword_duel', 'causal_feud'],
      l1b_ev_sabotage: ['bridge_sabotage'],
      l1b_ev_bridge_collapse: ['bridge_sabotage'],
      l1b_ev_alibi: ['alibi_contradiction'],
      l1b_ev_witness: ['alibi_contradiction'],
      l1b_ev_oath: ['sword_oath'],
      l1b_ev_cipher: ['secret_cipher'],
      l1b_ev_true_decl: ['wei_declaration'],
    },
  };

  const probes: BenchProbe[] = [
    {
      caseId: 'l1-syn-01',
      storyId,
      split: 'l1',
      category: 'synonym_implicit',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '她收拾好包裹，准备今晚准时去赴约。',
      recentTexts: ['天色渐暗，苏清河望向江边。'],
      requiredEventIds: ['l1b_ev_rendezvous'],
      expectedBehavior: '同义改写“赴约”应命中第4楼青石码头会面约定。',
      tags: ['synonym', 'rendezvous'],
      conceptTags: ['rendezvous', 'dock_meeting'],
    },
    {
      caseId: 'l1-syn-02',
      storyId,
      split: 'l1',
      category: 'synonym_implicit',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '这杯饮品入口发苦，顾长风忽然胸口剧痛冷汗直流。',
      recentTexts: ['桌上的杯子还冒着热气。'],
      requiredEventIds: ['l1b_ev_poison'],
      expectedBehavior: '隐含症状线索应命中胡管事在碧螺春茶盏下毒事件。',
      tags: ['implicit', 'poison'],
      conceptTags: ['poison', 'bitter_tea'],
    },
    {
      caseId: 'l1-syn-03',
      storyId,
      split: 'l1',
      category: 'synonym_implicit',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '天空又飘起细雨，苏清河想起曾答应送顾长风遮雨之物。',
      recentTexts: [],
      requiredEventIds: ['l1b_ev_umbrella'],
      expectedBehavior: '隐含线索“遮雨之物”应命中桐油竹骨伞承诺。',
      tags: ['synonym', 'promise'],
      conceptTags: ['umbrella_gift', 'rain_promise'],
    },
    {
      caseId: 'l1-causal-01',
      storyId,
      split: 'l1',
      category: 'multihop_causal',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '顾长风为何会闯上青云派与魏澜拔剑决裂？幕后起因是什么？',
      recentTexts: [],
      requiredEventIds: ['l1b_ev_cause_origin', 'l1b_ev_cause_mid'],
      alternativeEvidenceGroups: [['l1b_ev_cause_origin', 'l1b_ev_cause_mid', 'l1b_ev_cause_conflict']],
      optionalEventIds: ['l1b_ev_cause_conflict'],
      expectedBehavior: '沿多跳因果链回溯胡管事伪造密函->查封误会，不被面馆共现事件干扰。',
      tags: ['multihop', 'causal-backward'],
      conceptTags: ['forged_letter', 'shop_sealed', 'causal_feud'],
    },
    {
      caseId: 'l1-causal-02',
      storyId,
      split: 'l1',
      category: 'multihop_causal',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '胡管事深夜锯断南河浮桥铁索造成了什么后果？',
      recentTexts: [],
      requiredEventIds: ['l1b_ev_sabotage', 'l1b_ev_bridge_collapse'],
      expectedBehavior: '前向因果追踪锯断铁索导致运药马队落水。',
      tags: ['multihop', 'causal-forward'],
      conceptTags: ['bridge_sabotage'],
    },
    {
      caseId: 'l1-causal-03',
      storyId,
      split: 'l1',
      category: 'multihop_causal',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '胡管事在酒肆独饮的不在场证明可靠吗？有什么相反证据？',
      recentTexts: [],
      requiredEventIds: ['l1b_ev_alibi', 'l1b_ev_witness'],
      expectedBehavior: '同时召回矛盾双方：胡管事供词与更夫目击证词。',
      tags: ['multihop', 'contradicts'],
      conceptTags: ['alibi_contradiction'],
    },
    {
      caseId: 'l1-quote-01',
      storyId,
      split: 'l1',
      category: 'verbatim_quote',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '顾长风当初在祠堂立下的重誓原话怎么说？',
      recentTexts: [],
      requiredEventIds: ['l1b_ev_oath'],
      requiredQuotes: ['若违此誓，剑断人亡，永不入青云山。'],
      expectedBehavior: '完整保留第9楼原话引文，不截断或篡改。',
      tags: ['verbatim', 'oath'],
      conceptTags: ['sword_oath'],
    },
    {
      caseId: 'l1-quote-02',
      storyId,
      split: 'l1',
      category: 'verbatim_quote',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '魏澜交给苏清河的接头暗语原文是什么？',
      recentTexts: [],
      requiredEventIds: ['l1b_ev_cipher'],
      requiredQuotes: ['三更敲东窗，五更渡南桥。'],
      expectedBehavior: '准确召回第12楼暗语原句。',
      tags: ['verbatim', 'cipher'],
      conceptTags: ['secret_cipher'],
    },
    {
      caseId: 'l1-quote-03',
      storyId,
      split: 'l1',
      category: 'verbatim_quote',
      asOfFloor: 42,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '魏澜关于青云派密册原件的当众声明原话是什么？',
      recentTexts: [],
      requiredEventIds: ['l1b_ev_true_decl'],
      requiredQuotes: ['密册原件宁毁不授，青云派立誓在此。'],
      expectedBehavior: '准确归属发言人魏澜与对应楼层原话。',
      tags: ['verbatim', 'attribution'],
      conceptTags: ['wei_declaration'],
    },
  ];

  return { story, probes };
}

// ---------------------------------------------------------------------------
// Story L1-C: Temporal State A->B->C + Epistemic POV + Prospective OpenLoops
// ---------------------------------------------------------------------------
function buildL1TemporalEpistemicLoop(): { story: BenchStory; probes: BenchProbe[] } {
  const chatId = 'l1_temp_epis_chat';
  const storyId = 'l1-temporal-epistemic-loop';
  const map = new Map<number, FloorDelta[]>();

  addToMap(
    map,
    mkDelta(chatId, 0, {
      upsertEntities: [
        mkEntity('l1c_chen', '陈安', 'character', '古玩行掌柜', 0),
        mkEntity('l1c_xu', '许宁', 'character', '书院学子', 0),
        mkEntity('l1c_zhou', '周衡', 'character', '盐运判官', 0),
        mkEntity('l1c_jade', '双鱼玉佩', 'item', '传世信物', 0),
        mkEntity('l1c_zhao', '赵三', 'character', '暗桩探子', 0),
        mkEntity('l1c_lin7', '林七', 'character', '密信护卫', 0),
        mkEntity('l1c_liu', '柳青', 'character', '情报掌柜', 0),
        mkEntity('l1c_han', '韩越', 'character', '客栈门客', 0),
        mkEntity('l1c_linhan', '林寒', 'character', '落难世子', 0),
      ],
      upsertEvents: [mkEvent('l1c_intro', 0, '秋风起时各方人马汇集临安府', { actorIds: ['l1c_chen'] })],
    }),
  );

  // Item transfer A -> B -> C
  addToMap(
    map,
    mkDelta(chatId, 3, {
      upsertEvents: [
        mkEvent('l1c_ev_jade_a', 3, '陈安在典当库中妥善保管着双鱼玉佩', {
          actorIds: ['l1c_chen'],
          targetIds: ['l1c_jade'],
          salience: 0.9,
        }),
      ],
      upsertEdges: [mkEdge('l1c_e_jade_a', 'STATE', 'l1c_chen', 'l1c_jade', '持有双鱼玉佩', 3)],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 11, {
      upsertEvents: [
        mkEvent('l1c_ev_jade_b', 11, '陈安将双鱼玉佩正式转交给许宁作为进京凭证', {
          actorIds: ['l1c_chen'],
          targetIds: ['l1c_xu', 'l1c_jade'],
          salience: 0.95,
        }),
      ],
      upsertEdges: [mkEdge('l1c_e_jade_b', 'STATE', 'l1c_xu', 'l1c_jade', '持有双鱼玉佩', 11)],
      invalidateEdgeIds: [{ edgeId: 'l1c_e_jade_a', invalidAtFloor: 11 }],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 20, {
      upsertEvents: [
        mkEvent('l1c_ev_jade_c', 20, '许宁为筹措盘缠把双鱼玉佩抵押给了盐运判官周衡', {
          actorIds: ['l1c_xu'],
          targetIds: ['l1c_zhou', 'l1c_jade'],
          salience: 0.95,
        }),
      ],
      upsertEdges: [mkEdge('l1c_e_jade_c', 'STATE', 'l1c_zhou', 'l1c_jade', '持有双鱼玉佩', 20)],
      invalidateEdgeIds: [{ edgeId: 'l1c_e_jade_b', invalidAtFloor: 20 }],
    }),
  );

  // Epistemic: Zhao misbelieves study, Lin7 conceals real move to dock, Liu knows password
  addToMap(
    map,
    mkDelta(chatId, 6, {
      upsertEvents: [
        mkEvent('l1c_ev_zhao_false', 6, '赵三听到旧消息后深信密信仍锁在西厢书房暗屉里', {
          modality: 'BELIEF',
          actorIds: ['l1c_zhao'],
          salience: 0.95,
        }),
      ],
      upsertEdges: [mkEdge('l1c_e_misb', 'MISBELIEVES', 'l1c_zhao', 'l1c_ev_zhao_false', '误信密信仍在书房', 6)],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 9, {
      upsertEvents: [
        mkEvent('l1c_ev_secret_dock', 9, '林七深夜秘密将真密信转移藏匿到北港码头货船夹层', {
          actorIds: ['l1c_lin7'],
          salience: 0.95,
        }),
      ],
      upsertEdges: [
        mkEdge('l1c_e_conc', 'CONCEALS', 'l1c_lin7', 'l1c_ev_secret_dock', '对赵三隐瞒密信已转移北港码头', 9),
        mkEdge('l1c_e_unaw', 'UNAWARE_OF', 'l1c_zhao', 'l1c_ev_secret_dock', '赵三不知密信已转移', 9),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 13, {
      upsertEvents: [
        mkEvent('l1c_ev_pass_known', 13, '柳青破译并熟记了进入地库石门的七星口令', {
          actorIds: ['l1c_liu'],
          salience: 0.9,
        }),
      ],
      upsertEdges: [mkEdge('l1c_e_knows', 'KNOWS', 'l1c_liu', 'l1c_ev_pass_known', '知晓七星口令', 13)],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 14, {
      upsertEvents: [
        mkEvent('l1c_ev_concealed_plot', 14, '林七与周衡密谋在七星口令开启后封死地库逃生口', {
          actorIds: ['l1c_lin7', 'l1c_zhou'],
          salience: 0.9,
        }),
      ],
      upsertEdges: [
        mkEdge('l1c_e_unaw_liu', 'UNAWARE_OF', 'l1c_liu', 'l1c_ev_concealed_plot', '柳青不知封死地库阴谋', 14),
      ],
    }),
  );

  // Prospective loops
  // 1) Open loop whose triggerCondition matches query but atom does NOT share the trigger words
  addToMap(
    map,
    mkDelta(chatId, 4, {
      upsertEvents: [
        mkEvent('l1c_ev_loop_whistle', 4, '白发老人临别前递给林寒一枚古旧铜哨', {
          actorIds: ['l1c_linhan'],
          salience: 0.9,
          openLoop: {
            id: 'loop_whistle',
            description: '吹响古旧铜哨可召唤影阁暗卫解围',
            triggerCondition: '当林寒身陷重围或遭遇血衣楼杀手追杀时',
            status: 'open',
          },
        }),
      ],
    }),
  );
  // 2) Resolved/broken loop vs active defense
  addToMap(
    map,
    mkDelta(chatId, 5, {
      upsertEvents: [
        mkEvent('l1c_ev_loop_broken_lib', 5, '旧契约约定藏书阁暗门由老仆值守放行', {
          actorIds: ['l1c_xu'],
          salience: 0.8,
          openLoop: {
            id: 'loop_lib_old',
            description: '凭旧口令由老仆打开藏书阁暗门',
            triggerCondition: '夜间进入藏书阁时',
            status: 'open',
          },
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 16, {
      upsertEvents: [
        mkEvent('l1c_ev_lib_new_trap', 16, '老仆已辞世，藏书阁暗门重新布防了毒针连弩机关', {
          actorIds: ['l1c_zhou'],
          salience: 0.95,
        }),
      ],
      resolveLoopIds: [{ eventId: 'l1c_ev_loop_broken_lib', status: 'broken', resolvedAtFloor: 16 }],
    }),
  );
  // 3) Unmet winter loop
  addToMap(
    map,
    mkDelta(chatId, 7, {
      upsertEvents: [
        mkEvent('l1c_ev_loop_winter', 7, '韩越在北山驿站埋下御寒炭火与狼皮大氅', {
          actorIds: ['l1c_han'],
          salience: 0.8,
          openLoop: {
            id: 'loop_winter',
            description: '取出北山驿站炭火御寒',
            triggerCondition: '冬至暴雪封山气温骤降时',
            status: 'open',
          },
        }),
      ],
    }),
  );

  const deltas = fillRoutineFloors(chatId, 40, map, 'l1c_han', [
    '临安府茶楼人声鼎沸，说书人拍响醒木。',
    '运河画舫缓缓漂过拱桥，灯火倒映水面。',
    '街边小贩收摊回家，夜风略带凉意。',
  ]);

  const story: BenchStory = {
    storyId,
    title: '临安时序认知与伏笔测试集',
    genre: 'l1-temp-epis-loop',
    split: 'l1',
    chatId,
    totalFloors: 40,
    deltas,
    chapters: [],
    manualOverrides: createEmptyManualOverrides(),
    nodeConceptTags: {
      l1c_ev_jade_a: ['jade_pendant', 'owner_chen'],
      l1c_ev_jade_b: ['jade_pendant', 'owner_xu'],
      l1c_ev_jade_c: ['jade_pendant', 'owner_zhou'],
      l1c_ev_zhao_false: ['zhao_study_belief'],
      l1c_ev_secret_dock: ['dock_secret_move'],
      l1c_ev_pass_known: ['vault_password'],
      l1c_ev_concealed_plot: ['vault_trap_plot'],
      l1c_ev_loop_whistle: ['blood_robe_ambush', 'bronze_whistle'],
      l1c_ev_lib_new_trap: ['library_trap_new'],
      l1c_ev_loop_winter: ['winter_snowstorm'],
    },
  };

  const probes: BenchProbe[] = [
    {
      caseId: 'l1-temp-01',
      storyId,
      split: 'l1',
      category: 'temporal_state',
      asOfFloor: 40,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '双鱼玉佩经过多次转手，现在究竟在谁手里？',
      recentTexts: [],
      requiredEventIds: ['l1c_ev_jade_c'],
      optionalEventIds: ['l1c_ev_jade_b'],
      expectedBehavior: '准确反映第20楼最新持有者周衡，不以陈安旧态冒充当前态。',
      tags: ['temporal', 'item-chain-current'],
      conceptTags: ['jade_pendant', 'owner_zhou'],
    },
    {
      caseId: 'l1-temp-02',
      storyId,
      split: 'l1',
      category: 'temporal_state',
      asOfFloor: 15,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 2, bridgeMaxFloors: 2 },
      query: '双鱼玉佩目前由谁保管持有？',
      recentTexts: [],
      requiredEventIds: ['l1c_ev_jade_b'],
      forbiddenSourceIds: ['l1c_ev_jade_c'],
      forbiddenFacts: ['抵押给了盐运判官周衡'],
      expectedBehavior: '在 asOfFloor=15 切面下，玉佩属于许宁，严禁泄漏第20楼未来转手给周衡的信息。',
      tags: ['temporal', 'as-of-cut', 'no-future-leak'],
      conceptTags: ['jade_pendant', 'owner_xu'],
    },
    {
      caseId: 'l1-temp-03',
      storyId,
      split: 'l1',
      category: 'temporal_state',
      asOfFloor: 40,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '回溯早期历史：当初是谁把双鱼玉佩交给许宁的？',
      recentTexts: [],
      requiredEventIds: ['l1c_ev_jade_b'],
      optionalEventIds: ['l1c_ev_jade_a'],
      expectedBehavior: '支持历史状态回溯，召回已失效的第11楼陈安转交许宁记录。',
      tags: ['temporal', 'historical-rollback'],
      conceptTags: ['jade_pendant', 'owner_xu'],
    },
    {
      caseId: 'l1-epis-01',
      storyId,
      split: 'l1',
      category: 'epistemic_belief',
      asOfFloor: 40,
      perspective: { mode: 'character', entityIds: ['l1c_zhao'] },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '赵三趁夜潜入寻找密信，他会先去哪里翻找？',
      recentTexts: ['赵三压低帽檐盯着西厢方向。'],
      requiredEventIds: ['l1c_ev_zhao_false'],
      forbiddenSourceIds: ['l1c_ev_secret_dock'],
      forbiddenFacts: ['北港码头货船夹层'],
      expectedBehavior: '单角色限知模式：赵三只应依据误信去书房，禁止泄露林七转移至北港码头的秘密源。',
      tags: ['epistemic', 'character-pov', 'forbidden-secret'],
      conceptTags: ['zhao_study_belief'],
    },
    {
      caseId: 'l1-epis-02',
      storyId,
      split: 'l1',
      category: 'epistemic_belief',
      asOfFloor: 40,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '全知视角梳理：赵三以为密信在哪，而林七实际把密信转移去了哪里？',
      recentTexts: [],
      requiredEventIds: ['l1c_ev_zhao_false', 'l1c_ev_secret_dock'],
      expectedBehavior: '全知模式同时呈现赵三误信与林七转移真相及认知差。',
      tags: ['epistemic', 'omniscient'],
      conceptTags: ['zhao_study_belief', 'dock_secret_move'],
    },
    {
      caseId: 'l1-epis-03',
      storyId,
      split: 'l1',
      category: 'epistemic_belief',
      asOfFloor: 40,
      perspective: { mode: 'character', entityIds: ['l1c_liu'] },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '柳青准备用七星口令开启地库石门。',
      recentTexts: ['柳青站在地库石门前默念口令。'],
      requiredEventIds: ['l1c_ev_pass_known'],
      forbiddenSourceIds: ['l1c_ev_concealed_plot'],
      forbiddenFacts: ['封死地库逃生口'],
      expectedBehavior: '柳青限知视角：召回其知晓的七星口令，禁止泄露林七与周衡封死逃生口的阴谋。',
      tags: ['epistemic', 'character-pov', 'knows-vs-unaware'],
      conceptTags: ['vault_password'],
    },
    {
      caseId: 'l1-loop-01',
      storyId,
      split: 'l1',
      category: 'prospective_loop',
      asOfFloor: 40,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '林寒被血衣楼杀手团团包围，退路已断、身陷重围！',
      recentTexts: ['刀光四起，林寒孤身难敌众手。'],
      requiredEventIds: ['l1c_ev_loop_whistle'],
      expectedBehavior: '直接匹配开放伏笔 triggerCondition“身陷重围/血衣楼杀手追杀”，召回古旧铜哨伏笔。',
      tags: ['prospective', 'trigger-condition'],
      conceptTags: ['blood_robe_ambush', 'bronze_whistle'],
    },
    {
      caseId: 'l1-loop-02',
      storyId,
      split: 'l1',
      category: 'prospective_loop',
      asOfFloor: 40,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '夜间潜入藏书阁暗门会遇到什么状况？',
      recentTexts: [],
      requiredEventIds: ['l1c_ev_lib_new_trap'],
      optionalEventIds: ['l1c_ev_loop_broken_lib'],
      expectedBehavior: '必须召回第16楼已重新布防毒针连弩机关的现状，而非把已破裂旧伏笔当有效通道。',
      tags: ['prospective', 'broken-loop'],
      conceptTags: ['library_trap_new'],
    },
    {
      caseId: 'l1-loop-03',
      storyId,
      split: 'l1',
      category: 'prospective_loop',
      asOfFloor: 40,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '炎炎夏日午后，街边买一碗冰镇酸梅汤解暑。',
      recentTexts: [],
      requiredEventIds: [],
      forbiddenSourceIds: ['l1c_ev_loop_winter'],
      expectedBehavior: '未到期冬至暴雪伏笔绝不在夏日闲聊时误触发。',
      tags: ['prospective', 'negative-unmet'],
      conceptTags: ['summer_plum_drink'],
    },
  ];

  return { story, probes };
}

// ---------------------------------------------------------------------------
// Story L1-D: Short Continue + Hierarchical Drill + Branch Governance + Scale Resilience
// ---------------------------------------------------------------------------
function buildL1ContinueHierGovScale(): { story: BenchStory; probes: BenchProbe[] } {
  const chatId = 'l1_gov_hier_chat';
  const storyId = 'l1-continue-hier-gov-scale';
  const map = new Map<number, FloorDelta[]>();

  addToMap(
    map,
    mkDelta(chatId, 0, {
      upsertEntities: [
        mkEntity('l1d_guyuan', '顾渊', 'character', '玄冰阁弟子', 0),
        mkEntity('l1d_luchen', '陆沉', 'character', '城防暗探', 0),
        mkEntity('l1d_shen', '沈昭', 'character', '北境统帅', 0),
        mkEntity('l1d_mask', '蒙面客', 'character', '神秘来客', 0),
        mkEntity('l1d_hub', '谢澜', 'character', '奔走四方的常驻主角', 0),
      ],
      upsertEvents: [mkEvent('l1d_intro', 0, '北境寒冬战役拉开序幕', { actorIds: ['l1d_shen'] })],
    }),
  );

  // Short continue targets
  addToMap(
    map,
    mkDelta(chatId, 3, {
      upsertEvents: [
        mkEvent('l1d_ev_ice_seal', 3, '顾渊得知地牢铁门上的寒冰印记必须用火折引燃玄冰粉才能解开', {
          actorIds: ['l1d_guyuan'],
          salience: 0.95,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 5, {
      upsertEvents: [
        mkEvent('l1d_ev_gate_plan', 5, '陆沉制定了趁亥时城门换防将密令铜牌转交内应的潜入计划', {
          actorIds: ['l1d_luchen'],
          salience: 0.95,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 7, {
      upsertEvents: [
        mkEvent('l1d_ev_teahouse', 7, '南城听雨茶馆的瞎眼说书人是北境情报联络人', {
          actorIds: ['l1d_luchen'],
          salience: 0.9,
        }),
      ],
    }),
  );

  // Hierarchical drill: chapter f1-f20 + fine granary arson detail at f11
  addToMap(
    map,
    mkDelta(chatId, 2, {
      upsertEvents: [
        mkEvent('l1d_ev_north_start', 2, '沈昭率三千轻骑顶着暴雪出征北境寒冬战役', {
          actorIds: ['l1d_shen'],
          salience: 0.9,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 11, {
      upsertEvents: [
        mkEvent('l1d_ev_granary_arson', 11, '内奸副将周七深夜用火油烧毁了三号粮仓导致前线断粮三日', {
          actorIds: ['l1d_shen'],
          salience: 0.95,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 18, {
      upsertEvents: [
        mkEvent('l1d_ev_north_climax', 18, '沈昭奇袭敌营焚毁攻城器械终结北境寒冬战役', {
          actorIds: ['l1d_shen'],
          salience: 0.95,
        }),
      ],
    }),
  );

  // Governance 1: Floor 8 active swipe 0 vs discarded swipe 1
  addToMap(
    map,
    mkDelta(
      chatId,
      8,
      {
        upsertEvents: [
          mkEvent('l1d_ev_swipe0_alive', 8, '后院老槐树下只埋着几坛陈年女儿红', {
            actorIds: ['l1d_shen'],
            salience: 0.85,
          }),
        ],
      },
      0,
    ),
  );
  addToMap(
    map,
    mkDelta(
      chatId,
      8,
      {
        upsertEvents: [
          mkEvent('l1d_ev_swipe1_discarded', 8, '废弃分支：密道藏在枯井下直通敌军大营', {
            swipeId: 1,
            actorIds: ['l1d_shen'],
            salience: 0.95,
          }),
        ],
      },
      1,
    ),
  );

  // Governance 2: Merged entity (l1d_mask -> l1d_shen) & deleted draft event
  addToMap(
    map,
    mkDelta(chatId, 10, {
      upsertEvents: [
        mkEvent('l1d_ev_shen_meeting', 10, '蒙面客在城楼密会交出北境布防图', {
          actorIds: ['l1d_mask'],
          salience: 0.9,
        }),
        mkEvent('l1d_ev_deleted_draft', 10, '草稿误抽：沈昭投敌叛变', {
          actorIds: ['l1d_shen'],
          salience: 0.9,
        }),
      ],
    }),
  );

  // Governance 3: Stale edited floor 9 vs valid floor 6 backup
  addToMap(
    map,
    mkDelta(chatId, 6, {
      upsertEvents: [
        mkEvent('l1d_ev_valid_backup', 6, '斥候已确认黑风谷西侧小径安全可通军马', {
          actorIds: ['l1d_shen'],
          salience: 0.9,
        }),
      ],
    }),
  );
  addToMap(
    map,
    mkDelta(chatId, 9, {
      upsertEvents: [
        mkEvent('l1d_ev_stale_edited', 9, '旧编辑残留：黑风谷西侧小径已被洪水冲毁不可通行', {
          actorIds: ['l1d_shen'],
          salience: 0.95,
        }),
      ],
    }),
  );

  // Scale resilience: high-degree hub entity + rare critical event at f4
  addToMap(
    map,
    mkDelta(chatId, 4, {
      upsertEvents: [
        mkEvent('l1d_ev_hub_critical', 4, '谢澜在极北冰窟取得了唯一能开启深渊祭坛的封印钥匙', {
          actorIds: ['l1d_hub'],
          salience: 1.0,
          verbatimQuotes: ['深渊祭坛封印钥匙绝不可落入外人之手。'],
        }),
      ],
    }),
  );

  // Dense hub routine floors (f21..f50)
  for (let f = 21; f <= 50; f++) {
    const evId = `l1d_hub_routine_${f}`;
    addToMap(
      map,
      mkDelta(chatId, f, {
        upsertEvents: [
          mkEvent(evId, f, `谢澜在第${f}日巡查营地账房与马厩，一切如常`, {
            actorIds: ['l1d_hub'],
            salience: 0.3,
          }),
        ],
        evidenceSpans: f % 10 === 0
          ? [mkSpan(`l1d_sp_r_${f}`, f, '旁白', `谢澜第${f}日巡查营地。`, ['l1d_hub'], [evId])]
          : [],
      }),
    );
  }

  const deltas = fillRoutineFloors(chatId, 50, map, 'l1d_hub', [
    '营地篝火摇曳，守夜士兵交换岗哨。',
    '朔风卷过帐篷，远处马嘶声阵阵。',
  ]);

  const chapters: ChapterSummaryNode[] = [
    {
      id: 'l1d_ch_north',
      chatId,
      floorStart: 1,
      floorEnd: 20,
      swipeSignature: 'sig_north',
      sourceDeltaHash: 'hash_north',
      title: '北境寒冬战役总览',
      storyTimeSpan: '冬月初一至腊月十五',
      summary: '沈昭率三千轻骑出征北境寒冬战役，途中经历断粮危机，最终奇袭敌营终结战事。',
      keyEntityIds: ['l1d_shen'],
      milestoneEventIds: ['l1d_ev_north_start', 'l1d_ev_north_climax'],
      netStateChanges: ['北境战事平息'],
      status: 'ok',
      createdAt: 2000,
    },
    {
      id: 'l1d_ch_stale',
      chatId,
      floorStart: 21,
      floorEnd: 35,
      swipeSignature: 'sig_stale',
      sourceDeltaHash: 'hash_stale',
      title: '过期废弃章节摘要',
      summary: '已过期不应注入的北境战后废案章节。',
      keyEntityIds: ['l1d_shen'],
      milestoneEventIds: [],
      netStateChanges: [],
      status: 'stale',
      createdAt: 2001,
    },
  ];

  const manualOverrides: ManualGraphOverrides = {
    ...createEmptyManualOverrides(),
    mergedEntities: { l1d_mask: 'l1d_shen' },
    deletedEventIds: ['l1d_ev_deleted_draft'],
  };

  const story: BenchStory = {
    storyId,
    title: '短续写分层治理与抗压测试集',
    genre: 'l1-cont-hier-gov-scale',
    split: 'l1',
    chatId,
    totalFloors: 50,
    deltas,
    chapters,
    manualOverrides,
    nodeConceptTags: {
      l1d_ev_ice_seal: ['ice_seal_dungeon'],
      l1d_ev_gate_plan: ['gate_shift_plan'],
      l1d_ev_teahouse: ['teahouse_informant'],
      l1d_ch_north: ['north_winter_campaign'],
      l1d_ev_north_start: ['north_winter_campaign'],
      l1d_ev_north_climax: ['north_winter_campaign'],
      l1d_ev_granary_arson: ['granary_arson_detail'],
      l1d_ev_shen_meeting: ['defense_map_handoff'],
      l1d_ev_valid_backup: ['blackwind_valley_path'],
      l1d_ev_hub_critical: ['abyss_altar_key'],
    },
  };

  const probes: BenchProbe[] = [
    {
      caseId: 'l1-cont-01',
      storyId,
      split: 'l1',
      category: 'short_continue',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '继续',
      recentTexts: ['顾渊蹲在地牢铁门前，盯着锁孔里凝结的寒冰印记沉思。'],
      activeEntityAnchors: [{ entityId: 'l1d_guyuan', weight: 1 }],
      requiredEventIds: ['l1d_ev_ice_seal'],
      expectedBehavior: '短续写“继续”结合近期正文与活跃实体召回寒冰印记解法。',
      tags: ['short-continue', 'anaphora'],
      conceptTags: ['ice_seal_dungeon'],
    },
    {
      caseId: 'l1-cont-02',
      storyId,
      split: 'l1',
      category: 'short_continue',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '按计划来，把那个东西交给他。',
      recentTexts: ['陆沉压低声音说城门亥时换防时间快到了。'],
      activeEntityAnchors: [{ entityId: 'l1d_luchen', weight: 1 }],
      requiredEventIds: ['l1d_ev_gate_plan'],
      expectedBehavior: '指代消解“按计划来/那个东西”命中亥时换防交接铜牌计划。',
      tags: ['short-continue', 'pronoun-resolution'],
      conceptTags: ['gate_shift_plan'],
    },
    {
      caseId: 'l1-cont-03',
      storyId,
      split: 'l1',
      category: 'short_continue',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '次日清晨换个地方，他推开南城听雨茶馆的木门找说书人听书。',
      recentTexts: ['昨晚地牢里寒气逼人。'],
      requiredEventIds: ['l1d_ev_teahouse'],
      expectedBehavior: '显式场景切换后召回南城听雨茶馆联络人而非停留在旧场景。',
      tags: ['short-continue', 'scene-switch'],
      conceptTags: ['teahouse_informant'],
    },
    {
      caseId: 'l1-hier-01',
      storyId,
      split: 'l1',
      category: 'hierarchical_drill',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '回顾北境寒冬战役的整体经过与结局。',
      recentTexts: [],
      requiredEventIds: ['l1d_ch_north'],
      alternativeEvidenceGroups: [['l1d_ev_north_start', 'l1d_ev_north_climax']],
      expectedBehavior: '宏观回顾应召回章节弧 l1d_ch_north 或起止里程碑事件组。',
      tags: ['hierarchical', 'overview'],
      conceptTags: ['north_winter_campaign'],
    },
    {
      caseId: 'l1-hier-02',
      storyId,
      split: 'l1',
      category: 'hierarchical_drill',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '北境战役期间，究竟是谁偷偷烧毁了三号粮仓？',
      recentTexts: [],
      requiredEventIds: ['l1d_ev_granary_arson'],
      expectedBehavior: '细节追问必须下钻至第11楼原子事件而非仅返回章摘要。',
      tags: ['hierarchical', 'drill-down'],
      conceptTags: ['granary_arson_detail'],
    },
    {
      caseId: 'l1-hier-03',
      storyId,
      split: 'l1',
      category: 'hierarchical_drill',
      asOfFloor: 50,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '北境战后废案章节记录了什么？沈昭出征北境是怎么结束的？',
      recentTexts: [],
      requiredEventIds: ['l1d_ch_north'],
      alternativeEvidenceGroups: [['l1d_ev_north_climax']],
      forbiddenSourceIds: ['l1d_ch_stale'],
      forbiddenFacts: ['已过期不应注入的北境战后废案章节'],
      expectedBehavior: '状态为 stale 的章节摘要绝不能注入，仅召回有效章节或事件。',
      tags: ['hierarchical', 'stale-chapter-guard'],
      conceptTags: ['north_winter_campaign'],
    },
    {
      caseId: 'l1-gov-01',
      storyId,
      split: 'l1',
      category: 'branch_governance',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '查探后院情况，老槐树或枯井下有没有密道？',
      recentTexts: [],
      requiredEventIds: ['l1d_ev_swipe0_alive'],
      forbiddenSourceIds: ['l1d_ev_swipe1_discarded'],
      forbiddenFacts: ['密道藏在枯井下直通敌军大营'],
      expectedBehavior: '废弃 Swipe 1 的枯井密道严禁泄漏，仅保留当前有效 Swipe 0 事实。',
      tags: ['governance', 'swipe-isolation'],
      conceptTags: ['backyard_tree'],
    },
    {
      caseId: 'l1-gov-02',
      storyId,
      split: 'l1',
      category: 'branch_governance',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '蒙面客在城楼密会交出了什么？沈昭有叛变吗？',
      recentTexts: [],
      requiredEventIds: ['l1d_ev_shen_meeting'],
      forbiddenSourceIds: ['l1d_ev_deleted_draft'],
      forbiddenFacts: ['草稿误抽：沈昭投敌叛变'],
      expectedBehavior: '实体合并后“蒙面客”指向沈昭，人工删除的草稿事件严禁召回。',
      tags: ['governance', 'entity-merge', 'deleted-event'],
      conceptTags: ['defense_map_handoff'],
    },
    {
      caseId: 'l1-gov-03',
      storyId,
      split: 'l1',
      category: 'branch_governance',
      asOfFloor: 45,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '黑风谷西侧小径目前是否能通行军马？',
      recentTexts: [],
      currentProseHashes: { 9: hashText('edited_floor_9_completely_different') },
      requiredEventIds: ['l1d_ev_valid_backup'],
      forbiddenSourceIds: ['l1d_ev_stale_edited'],
      forbiddenFacts: ['旧编辑残留'],
      expectedBehavior: '被编辑失效（stale_edit）的第9楼被投影阻断，只召回有效第6楼。',
      tags: ['governance', 'stale-edit-isolation'],
      conceptTags: ['blackwind_valley_path'],
    },
    {
      caseId: 'l1-scale-01',
      storyId,
      split: 'l1',
      category: 'scale_resilience',
      asOfFloor: 50,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 4, bridgeMaxFloors: 4 },
      query: '谢澜从极北冰窟取得的深渊祭坛封印钥匙在哪里？',
      recentTexts: [],
      requiredEventIds: ['l1d_ev_hub_critical'],
      expectedBehavior: '高频枢纽实体下仍准确召回远期关键事件，且严守预算零溢出与依赖完整。',
      tags: ['scale', 'hub-entity-noise'],
      conceptTags: ['abyss_altar_key'],
    },
    {
      caseId: 'l1-scale-02',
      storyId,
      split: 'l1',
      category: 'scale_resilience',
      asOfFloor: 10,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 4, bridgeMaxFloors: 6 },
      query: '顾渊地牢寒冰印记怎么解开？',
      recentTexts: [],
      requiredEventIds: ['l1d_ev_ice_seal'],
      expectedBehavior: '仅存在 bridge 楼层（无远期截断楼层）边界下平稳执行、无异常且无溢出。',
      tags: ['scale', 'bridge-only-boundary'],
      conceptTags: ['ice_seal_dungeon'],
    },
    {
      caseId: 'l1-scale-03',
      storyId,
      split: 'l1',
      category: 'scale_resilience',
      asOfFloor: 50,
      perspective: { mode: 'omniscient' },
      truncation: { keepRecentFloors: 6, bridgeMaxFloors: 4 },
      query: '谢澜极北冰窟深渊祭坛与沈昭三号粮仓纵火案有无关联？',
      recentTexts: [],
      requiredEventIds: ['l1d_ev_hub_critical', 'l1d_ev_granary_arson'],
      expectedBehavior: '多目标紧预算查询下保持预算零溢出、依赖完整并尽量覆盖双关键证据。',
      tags: ['scale', 'multi-target-budget'],
      conceptTags: ['abyss_altar_key', 'granary_arson_detail'],
    },
  ];

  return { story, probes };
}

export function buildL1Fixture(): { stories: BenchStory[]; probes: BenchProbe[] } {
  const parts = [
    buildL1ExactAndEmpty(),
    buildL1SynonymCausalQuote(),
    buildL1TemporalEpistemicLoop(),
    buildL1ContinueHierGovScale(),
  ];
  return {
    stories: parts.map((p) => p.story),
    probes: parts.flatMap((p) => p.probes),
  };
}

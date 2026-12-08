import { hashText } from '../../../src/core/hash';
import { projectGraph } from '../../../src/core/ledger';
import {
  createEmptyManualOverrides,
  type ChapterSummaryNode,
  type EntityNode,
  type FloorDelta,
  type ProjectedGraph,
} from '../../../src/types/graph';
import type { TruncationPlan } from '../../../src/types/recall';
import type { ScaleFloorCount } from '../types';

export interface ScaleQuerySpec {
  id: string;
  query: string;
  recentTexts: string[];
  activeEntityAnchors?: Array<{ entityId: string; weight: number }>;
}

export interface ScaleFixture {
  floors: ScaleFloorCount;
  chatId: string;
  deltas: FloorDelta[];
  chapters: ChapterSummaryNode[];
  truncationPlan: TruncationPlan;
  queries: ScaleQuerySpec[];
  project: () => ProjectedGraph;
}

const ROUTINE_LOCATIONS = ['星港码头', '青石长街', '北岭驿站', '玄霜茶肆', '古钟书院', '南城药坊'];
const ROUTINE_ACTIONS = [
  '清点商队行囊并核对路引文书',
  '沿街巡视夜更并留意来往客商',
  '整理旧档案并在灯下抄录纪要',
  '与掌柜寒暄打听近日城中风声',
  '检修马车车轴并备足干粮清水',
];

export function generateScaleFixture(floors: ScaleFloorCount, seed = 20260401): ScaleFixture {
  const chatId = `scale_${floors}_${seed}`;
  const entityCap = Math.min(240, Math.max(24, Math.floor(floors / 5)));
  const deltas: FloorDelta[] = [];
  const chapters: ChapterSummaryNode[] = [];

  for (let f = 0; f < floors; f++) {
    const upsertEntities: EntityNode[] = [];
    if (f < entityCap) {
      upsertEntities.push({
        id: `sc_ent_${f}`,
        name: f === 0 ? '林越' : f === 1 ? '沈霜' : `人物${f}`,
        kind: f % 5 === 4 ? 'item' : f % 5 === 3 ? 'location' : 'character',
        aliases: f === 0 ? ['阿越'] : f === 1 ? ['霜姑娘'] : [`别称${f}`],
        summary: f === 0 ? '常驻主角旅行者' : f === 1 ? '关键同伴机关师' : `第${f}号关联角色`,
        firstFloor: f,
        lastFloor: f,
      });
    }

    const loc = ROUTINE_LOCATIONS[(f + seed) % ROUTINE_LOCATIONS.length];
    const act = ROUTINE_ACTIONS[(f * 3 + seed) % ROUTINE_ACTIONS.length];
    const secActor = `sc_ent_${(f % Math.max(2, entityCap - 1)) + 1}`;
    const isMilestone1 = f === Math.floor(floors * 0.08);
    const isMilestone2 = f === Math.floor(floors * 0.35);
    const isMilestone3 = f === Math.floor(floors * 0.65);

    const atom0 = isMilestone1
      ? '林越在星港暗库发现了镌刻古星图的黑曜石密钥并立下护送誓言'
      : isMilestone2
        ? '沈霜破译古星图暗纹确认黑曜石密钥可开启北岭玄冰遗迹石门'
        : isMilestone3
          ? '神秘商团截断北岭驿站粮道迫使林越与沈霜改走悬崖栈道'
          : `林越在${loc}${act}`;

    const ev0Id = `sc_ev_${f}_0`;
    const ev1Id = `sc_ev_${f}_1`;

    const upsertEvents = [
      {
        id: ev0Id,
        floorId: f,
        swipeId: 0,
        modality: 'FACT' as const,
        actorIds: ['sc_ent_0', ...(f >= 1 ? ['sc_ent_1'] : [])],
        targetIds: f >= 2 && f < entityCap ? [`sc_ent_${f}`] : [],
        atom: atom0,
        verbatimQuotes: isMilestone1 ? ['黑曜石密钥绝不可落入商团之手。'] : [],
        salience: isMilestone1 || isMilestone2 || isMilestone3 ? 1.0 : 0.3,
        ...(isMilestone1 || f % 47 === 11
          ? {
              openLoop: {
                id: `sc_lp_${f}`,
                description: isMilestone1 ? '护送黑曜石密钥开启北岭遗迹' : `待核实第${f}楼线索`,
                triggerCondition: isMilestone1 ? '抵达北岭玄冰遗迹石门前时' : `重返${loc}时`,
                status: 'open' as const,
              },
            }
          : {}),
      },
      {
        id: ev1Id,
        floorId: f,
        swipeId: 0,
        modality: 'FACT' as const,
        actorIds: f >= entityCap ? [secActor] : [`sc_ent_${f}`],
        targetIds: [],
        atom: `${loc}第${f}日夜色渐深，众人休整并核对次日行程`,
        verbatimQuotes: [],
        salience: 0.2,
      },
    ];

    const prevEv = f > 0 ? `sc_ev_${f - 1}_0` : ev0Id;
    const upsertEdges = [
      {
        id: `sc_ed_${f}_0`,
        kind: (f % 7 === 0 ? 'STATE' : 'CAUSES') as 'STATE' | 'CAUSES',
        fromId: f % 7 === 0 ? 'sc_ent_0' : prevEv,
        toId: ev0Id,
        label: f % 7 === 0 ? `停驻${loc}` : '剧情推进',
        validFromFloor: f,
        sourceFloor: f,
        sourceSwipeId: 0,
        weight: 1,
        ...(f % 7 === 0 && f + 7 < floors ? { invalidAtFloor: f + 7 } : {}),
      },
      {
        id: `sc_ed_${f}_1`,
        kind: (f % 11 === 0 ? 'KNOWS' : 'ENABLES') as 'KNOWS' | 'ENABLES',
        fromId: f >= 1 ? 'sc_ent_1' : 'sc_ent_0',
        toId: ev0Id,
        label: f % 11 === 0 ? '知晓现场详情' : '辅助条件',
        validFromFloor: f,
        sourceFloor: f,
        sourceSwipeId: 0,
        weight: 0.9,
      },
      {
        id: `sc_ed_${f}_2`,
        kind: 'CAUSES' as const,
        fromId: ev0Id,
        toId: ev1Id,
        label: '后续休整',
        validFromFloor: f,
        sourceFloor: f,
        sourceSwipeId: 0,
        weight: 0.8,
      },
    ];

    const evidenceSpans = [
      {
        id: `sc_sp_${f}_0`,
        floorId: f,
        swipeId: 0,
        role: 'assistant' as const,
        speaker: '旁白',
        text: atom0,
        entityIds: ['sc_ent_0'],
        eventIds: [ev0Id],
      },
    ];

    deltas.push({
      key: `${chatId}::${f}::0`,
      chatId,
      floorId: f,
      swipeId: 0,
      inputHash: `in_${f}`,
      proseHash: hashText(`scale_prose_${f}`),
      mvuHash: '',
      extractedAt: 1000 + f,
      status: 'ok',
      upsertEntities,
      upsertEvents,
      upsertEdges,
      invalidateEdgeIds: [],
      resolveLoopIds: [],
      evidenceSpans,
    });

    if (f > 0 && f % 50 === 0 && f < floors - 20) {
      const start = f - 49;
      chapters.push({
        id: `sc_ch_${f}`,
        chatId,
        floorStart: start,
        floorEnd: f,
        swipeSignature: `sig_${f}`,
        sourceDeltaHash: `h_${f}`,
        title: `第${Math.floor(f / 50)}卷·${loc}纪事`,
        summary: `第${start}至${f}楼林越与沈霜在${loc}一带奔走追查黑曜石密钥与商团线索。`,
        keyEntityIds: ['sc_ent_0', 'sc_ent_1'],
        milestoneEventIds: [`sc_ev_${start}_0`, `sc_ev_${f}_0`],
        netStateChanges: [`行至${loc}`],
        status: 'ok',
        createdAt: 5000 + f,
      });
    }
  }

  const keepRecent = 8;
  const bridgeMax = 8;
  const sentStart = Math.max(1, floors - keepRecent);
  const sentFloorIds = [0, ...Array.from({ length: floors - sentStart }, (_, i) => sentStart + i)];
  const sentSet = new Set(sentFloorIds);
  const truncatedFloorIds = Array.from({ length: floors }, (_, f) => f).filter((f) => !sentSet.has(f));
  const bridgeFloorIds = truncatedFloorIds.slice(-bridgeMax);
  const farTruncatedFloorIds = truncatedFloorIds.slice(0, Math.max(0, truncatedFloorIds.length - bridgeMax));

  const truncationPlan: TruncationPlan = {
    totalFloors: floors,
    sentFloorIds,
    truncatedFloorIds,
    bridgeFloorIds,
    farTruncatedFloorIds,
    hiddenFloorIds: [],
    alwaysKeptFloor0: true,
  };

  const activePaths = Array.from({ length: floors }, (_, floorId) => ({ floorId, swipeId: 0 }));
  const queries: ScaleQuerySpec[] = [
    {
      id: 'q_cold_milestone',
      query: '林越在星港暗库发现的黑曜石密钥有什么誓言与用途？',
      recentTexts: ['二人准备动身前往北岭。'],
      activeEntityAnchors: [{ entityId: 'sc_ent_0', weight: 1 }],
    },
    {
      id: 'q_warm_decipher',
      query: '沈霜破译古星图暗纹后确认能开启哪里？',
      recentTexts: [],
      activeEntityAnchors: [{ entityId: 'sc_ent_1', weight: 1 }],
    },
    {
      id: 'q_warm_supply',
      query: '神秘商团截断北岭驿站粮道迫使他们改走哪条路？',
      recentTexts: [],
    },
    {
      id: 'q_warm_loop',
      query: '他们终于抵达北岭玄冰遗迹石门前！',
      recentTexts: ['林越摸出怀中沉重的黑曜石密钥。'],
      activeEntityAnchors: [{ entityId: 'sc_ent_0', weight: 1 }],
    },
    {
      id: 'q_warm_continue',
      query: '继续',
      recentTexts: ['沈霜对着北岭遗迹石门上的古星图凹槽陷入沉思。'],
      activeEntityAnchors: [{ entityId: 'sc_ent_1', weight: 1 }],
    },
    {
      id: 'q_warm_unknown',
      query: '太平洋海底火山喷发监测报告结果是什么？',
      recentTexts: [],
    },
  ];

  return {
    floors,
    chatId,
    deltas,
    chapters,
    truncationPlan,
    queries,
    project: () => projectGraph(chatId, activePaths, deltas, createEmptyManualOverrides()),
  };
}

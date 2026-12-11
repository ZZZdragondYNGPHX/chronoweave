import type {
  EdgeKind,
  EntityKind,
  EventModality,
  EventNode,
  FloorDeltaStatus,
  FloorZone,
  ProjectedGraph,
  SimulationInjectStyle,
  SimulationItemStatus,
  SimulationMode,
  SimulationModulesConfig,
  SimulationSensitivity,
  SimulationVisibility,
  TagAction,
  TensionReason,
  ThinkingEffort,
} from '../../types';

export const ENTITY_KIND_LABELS: Record<EntityKind, string> = {
  character: '人物',
  item: '物品',
  location: '地点',
  faction: '势力',
  concept: '概念',
};

export const EVENT_MODALITY_LABELS: Record<EventModality, string> = {
  FACT: '既定事实',
  CLAIM: '口头宣称',
  BELIEF: '主观认知',
  PLAN: '计划意图',
};

export const EDGE_KIND_LABELS: Record<EdgeKind, string> = {
  STATE: '状态演化',
  CAUSES: '直接因果',
  ENABLES: '前提促成',
  FULFILLS: '伏笔回收',
  CONTRADICTS: '矛盾冲突',
  KNOWS: '知情',
  UNAWARE_OF: '不知情',
  MISBELIEVES: '误解',
  CONCEALS: '隐瞒',
  SYNONYM: '同义别名',
};

export const TOM_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>([
  'UNAWARE_OF',
  'MISBELIEVES',
  'CONCEALS',
  'KNOWS',
]);

export const TOM_GAP_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>([
  'UNAWARE_OF',
  'MISBELIEVES',
  'CONCEALS',
]);

export const FLOOR_ZONE_LABELS: Record<FloorZone, string> = {
  active: '活跃发送窗',
  bridge: '截断桥接区',
  far: '远期图谱区',
  hidden: '已隐藏楼层',
};

export const DELTA_STATUS_LABELS: Record<FloorDeltaStatus, string> = {
  unextracted: '未抽取',
  pending: '抽取中',
  ok: '已入图',
  stale_mvu: '已入图',
  stale_edit: '楼层移位·待重抽',
  error: '抽取失败',
};

export const TAG_ACTION_LABELS: Record<TagAction, string> = {
  drop_block: '整块排除',
  unwrap_keep: '去壳保留正文',
  extract_channel: '分流至专用通道',
};

export const THINKING_EFFORT_LABELS: Record<ThinkingEffort, string> = {
  auto: 'auto（尊重默认）',
  minimal: 'minimal（极简）',
  low: 'low（轻度）',
  medium: 'medium（适中）',
  high: 'high（深度）',
  xhigh: 'xhigh（超高）',
  max: 'max（极限）',
};

export const JOB_STAGE_LABELS: Record<string, string> = {
  queued: '排队中',
  waiting_mvu: '等待 MVU',
  cleaning: '清洗标签',
  calling_llm: '副模型抽取中',
  embedding: '计算向量',
  saving: '保存数据',
};

export const SIM_JOB_STAGE_LABELS: Record<string, string> = {
  queued: '排队中',
  evaluating: '评估局势',
  calling_llm: '世界推演中',
  saving: '写入状态',
};

export const SIM_MODE_LABELS: Record<SimulationMode | 'idle', string> = {
  idle: '暂稳静默',
  pulse: '轻脉搏',
  ripple: '局部连锁',
  epoch: '时光跃迁',
};

export const SIM_VISIBILITY_LABELS: Record<SimulationVisibility, string> = {
  latent: '暗流',
  rumor: '风声',
  surfaced: '浮现',
};

export const SIM_VISIBILITY_HINTS: Record<SimulationVisibility, string> = {
  latent: '藏在幕后，不发给正文 AI',
  rumor: '化作侧面传闻或蛛丝马迹',
  surfaced: '已浮出水面，可被直接察觉',
};

export const SIM_STATUS_LABELS: Record<SimulationItemStatus, string> = {
  active: '活跃',
  resolved: '已结',
  diverged: '已偏离',
  vetoed: '已否决',
};

export const SIM_SENSITIVITY_THRESHOLD: Record<SimulationSensitivity, number> = {
  calm: 100,
  balanced: 100,
  keen: 100,
};

export const SIM_SENSITIVITY_OPTIONS: ReadonlyArray<{
  id: SimulationSensitivity;
  label: string;
  tag: string;
  threshold: number;
  summary: string;
}> = [
  {
    id: 'calm',
    label: '沉静',
    tag: '节点触发',
    threshold: 100,
    summary: '日常不蓄能，只在跨日、离场、反转或导演指令时推进。',
  },
  {
    id: 'balanced',
    label: '均衡',
    tag: '幕后蓄能',
    threshold: 100,
    summary: '前台慢蓄能，全员在场时静默，有离场、跨日或暗线再推。',
  },
  {
    id: 'keen',
    label: '敏锐',
    tag: '涟漪联动',
    threshold: 100,
    summary: '势力与暗线均会联动，短冷却，后台变化更活跃。',
  },
];

export const SIM_INJECT_STYLE_OPTIONS: ReadonlyArray<{
  id: SimulationInjectStyle;
  label: string;
  tag: string;
  summary: string;
}> = [
  {
    id: 'silent',
    label: '静默记录',
    tag: '零注入',
    summary: '只做后台演进与沙盘查看，不向正文模型注入任何推演文本。',
  },
  {
    id: 'subtle',
    label: '克制暗线',
    tag: '推荐',
    summary: '仅在场景自然相关时轻描淡写给出风声与迹象，不抢主线戏份。',
  },
  {
    id: 'proactive',
    label: '主动推动',
    tag: '强临场',
    summary: '更积极把已浮现的世界动向编织进眼前环境，仍保留玩家决定权。',
  },
];

export const SIM_MODULE_ITEMS: ReadonlyArray<{
  key: keyof SimulationModulesConfig;
  label: string;
  desc: string;
}> = [
  {
    key: 'causalRipple',
    label: '因果涟漪',
    desc: '承接剧情关键转折，推演事件向周围扩散的连锁后果。',
  },
  {
    key: 'npcAutonomy',
    label: '人物自主行为',
    desc: '追踪离场或配角人物的暗中打算与外部可察觉动向。',
  },
  {
    key: 'factionDynamics',
    label: '势力演化',
    desc: '刻画组织、阵营之间的态度推移与格局变动。',
  },
  {
    key: 'dynamicEvents',
    label: '动态事件',
    desc: '维护幕后事件倒计时与推进刻度，酝酿自然发生的变局。',
  },
  {
    key: 'timeProgression',
    label: '时间推进',
    desc: '联动世界时钟与时光跃迁，在跨日或跳过长时段后更新世事。',
  },
];

export const TENSION_KIND_LABELS: Record<TensionReason['kind'], string> = {
  causal: '因果',
  time: '时间',
  resonance: '回响',
  seed: '指令',
  cooldown: '冷却',
  routine: '日常',
};

export function buildManualLoopPatch(
  graph: ProjectedGraph,
  event: EventNode,
  status: 'open' | 'resolved' | 'broken',
): Partial<EventNode> {
  const loop = event.openLoop;
  if (!loop) {
    throw new Error(`Event ${event.id} has no openLoop`);
  }
  if (status === 'open') {
    return {
      openLoop: {
        id: loop.id,
        description: loop.description,
        triggerCondition: loop.triggerCondition,
        status: 'open',
      },
    };
  }
  let resolvedAtFloor = event.floorId;
  for (const p of graph.activeFloorSwipes) {
    const deltaStatus = graph.floorDeltaStatus.get(p.floorId);
    if ((deltaStatus === 'ok' || deltaStatus === 'stale_mvu') && p.floorId > resolvedAtFloor) {
      resolvedAtFloor = p.floorId;
    }
  }
  return {
    openLoop: {
      id: loop.id,
      description: loop.description,
      triggerCondition: loop.triggerCondition,
      status,
      resolvedAtFloor,
    },
  };
}

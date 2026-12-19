import type {
  ActiveCovenantOpportunity,
  ContinuityAlertDetector,
  ContinuityAlertKind,
  ContinuityAlertRecommendedAction,
  ContinuityAlertResolution,
  ContinuityAlertReviewVerdict,
  ContinuityAlertSeverity,
  ContinuityAlertTier,
  CovenantKind,
  CovenantKnowledgeStatus,
  CovenantLifecycle,
  CovenantOutcomeKind,
  EdgeKind,
  EntityKind,
  EpistemicGuardMode,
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
  SwipeBranchDiffReport,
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
    summary: '仅跨日、离场或反转时推进',
  },
  {
    id: 'balanced',
    label: '均衡',
    tag: '幕后蓄能',
    threshold: 100,
    summary: '缓慢蓄能，节点变化时推进',
  },
  {
    id: 'keen',
    label: '敏锐',
    tag: '涟漪联动',
    threshold: 100,
    summary: '短冷却，势力与暗线联动',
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
    summary: '仅后台演进，不注入正文',
  },
  {
    id: 'subtle',
    label: '克制暗线',
    tag: '推荐',
    summary: '相关时轻度提示风声迹象',
  },
  {
    id: 'proactive',
    label: '主动推动',
    tag: '强临场',
    summary: '主动融入已浮现动向',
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
    desc: '推演关键转折的连锁后果',
  },
  {
    key: 'npcAutonomy',
    label: '人物自主行为',
    desc: '追踪离场与配角幕后动向',
  },
  {
    key: 'factionDynamics',
    label: '势力演化',
    desc: '推演组织阵营关系变动',
  },
  {
    key: 'dynamicEvents',
    label: '动态事件',
    desc: '维护幕后事件倒计时进度',
  },
  {
    key: 'timeProgression',
    label: '时间推进',
    desc: '跨日或跃迁时更新世事',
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

export const COVENANT_KIND_LABELS: Record<CovenantKind, string> = {
  secret_signal: '私密暗号',
  shared_ritual: '共同仪式',
  private_pact: '专属约定',
  taboo_boundary: '禁忌边界',
  code_phrase: '暗语口令',
};

export const COVENANT_LIFECYCLE_LABELS: Record<CovenantLifecycle, string> = {
  dormant: '静默',
  armed: '待机可触发',
  awaiting_response: '等待回应',
  answered: '已获回应',
  intercepted: '已被第三方接手',
  missed: '已错过',
  broken: '已破裂',
  retired: '已封存',
};

export const COVENANT_KNOWLEDGE_LABELS: Record<CovenantKnowledgeStatus, string> = {
  originator: '原缔结者',
  learned: '后续习得',
  observed_signal: '仅见信号',
  suspected: '心生疑虑',
  misunderstood: '误解含义',
  revoked: '已遗忘/退出',
};

export const COVENANT_OUTCOME_LABELS: Record<CovenantOutcomeKind, string> = {
  initiated: '主动发起',
  answered: '默契回应',
  intercepted: '第三方接手',
  missed: '错过未应',
  refused: '当场回避',
  modified: '改写约定',
  observed_signal: '目击信号',
  learned: '习得暗号',
  revoked: '解除默契',
};

export const COVENANT_ORIGINATOR_AWARENESS_LABELS: Record<
  'unaware' | 'suspected' | 'known',
  string
> = {
  unaware: '尚未察觉',
  suspected: '有所怀疑',
  known: '已知晓',
};

export const COVENANT_OPPORTUNITY_MODE_LABELS: Record<
  ActiveCovenantOpportunity['mode'],
  string
> = {
  initiate: '主动发起契机',
  respond: '待回应默契',
  intercept: '第三方截胡契机',
  aftermath_intercepted: '默契被截胡余波',
  aftermath_missed: '默契落空余波',
};

export const ALERT_KIND_LABELS: Record<ContinuityAlertKind, string> = {
  epistemic_leak: '认知越权穿帮',
  canon_contradiction: '既成事实吃书',
  covenant_breach: '默契越权回应',
  covenant_missed: '默契发出未回应',
  timeline_paradox: '时间线/结案异常',
};

export const ALERT_SEVERITY_LABELS: Record<ContinuityAlertSeverity, string> = {
  high: '高危',
  medium: '中危',
  low: '低危',
};

export const ALERT_RESOLUTION_LABELS: Record<ContinuityAlertResolution, string> = {
  open: '待裁决',
  confirmed_retcon: '确认为新设定',
  marked_guess: '标为角色猜测',
  dismissed: '忽略误报',
  resolved: '已手动修正',
};

export const ALERT_TIER_LABELS: Record<ContinuityAlertTier, string> = {
  tier1a: 'Tier 1A 快检',
  tier1b: 'Tier 1B 审计',
  tier2: 'Tier 2 语义裁判',
};

export const ALERT_DETECTOR_LABELS: Record<ContinuityAlertDetector, string> = {
  fast_lex: '生成后快检',
  sequential_audit: '顺序认知审计',
  stale_state: '过时状态跳跃',
  identity_leak: '身份/易容泄密',
  covenant_breach: '默契越权',
  vector_paraphrase: '向量语义改写',
  semantic_judge: '副模型语义裁判',
  canon_contradiction: '事实冲突',
  covenant_missed: '默契未回应',
  timeline_paradox: '时间线异常',
};

export const ALERT_REVIEW_VERDICT_LABELS: Record<ContinuityAlertReviewVerdict, string> = {
  confirmed: '确认穿帮',
  false_positive: '判定误报',
  uncertain: '存疑待定',
};

export const ALERT_REVIEW_ACTION_LABELS: Record<ContinuityAlertRecommendedAction, string> = {
  dismiss: '忽略误报',
  reroll_or_fix: '重 Roll / 修正',
  marked_guess: '标为角色猜测',
  confirmed_retcon: '确认已知情 / 新设定',
  keep_open: '保持待裁决',
};

export const EPISTEMIC_GUARD_MODE_OPTIONS: Record<
  EpistemicGuardMode,
  { label: string; tag: string; desc: string }
> = {
  off: {
    label: '关闭',
    tag: '无约束',
    desc: '不限制视角',
  },
  advisory_affirmative: {
    label: '温和正向防护',
    tag: '正向提示',
    desc: '仅注入正向已知摘要',
  },
  scene_partitioned: {
    label: '单卡多角色分仓',
    tag: '推荐默认',
    desc: '场外隔离，场内并集召回并按角色分仓',
  },
  strict_speaker: {
    label: '严格发言者隔离',
    tag: '单角色硬隔离',
    desc: '仅限单角色卡或群聊，按单一发言者硬隔离',
  },
};

export const SWIPE_DIFF_DIMENSION_LABELS: Record<
  SwipeBranchDiffReport['divergences'][number],
  string
> = {
  facts: '事实',
  epistemic: '认知差',
  states: '状态',
  covenants: '默契',
  simulation: '推演',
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

import type {
  EdgeKind,
  EntityKind,
  EventModality,
  EventNode,
  FloorDeltaStatus,
  FloorZone,
  ProjectedGraph,
  TagAction,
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
  CONTRADICTS: '矛盾证伪',
  KNOWS: '心智·知情',
  UNAWARE_OF: '心智·不知情',
  MISBELIEVES: '心智·误解',
  CONCEALS: '心智·隐瞒',
  SYNONYM: '同义共指',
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
  stale_mvu: 'MVU 已变·待同步',
  stale_edit: '正文已改·待同步',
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
  saving: '写入手稿账本',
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

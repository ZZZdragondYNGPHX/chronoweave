import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  ExternalLink,
  Loader2,
  Play,
  RefreshCw,
  Scissors,
  Square,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  ExtractionJobInfo,
  FloorChronicleItem,
  FloorZone,
  MemoGraphController,
  TruncationPlan,
} from '../../types';
import { DELTA_STATUS_LABELS, FLOOR_ZONE_LABELS, JOB_STAGE_LABELS } from './labels';

interface ChronicleViewProps {
  chronicle: FloorChronicleItem[];
  truncationPlan: TruncationPlan | null;
  activeJobs: ExtractionJobInfo[];
  extractUserFloors: boolean;
  includeFloor0InGraph: boolean;
  controller: MemoGraphController;
}

const PAGE_SIZE = 50;

export function ChronicleView({
  chronicle,
  truncationPlan,
  activeJobs,
  extractUserFloors,
  includeFloor0InGraph,
  controller,
}: ChronicleViewProps) {
  const [zoneFilter, setZoneFilter] = useState<FloorZone | 'all'>('all');
  const [onlyNeedsAction, setOnlyNeedsAction] = useState(false);
  const [syncingRegex, setSyncingRegex] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [page, setPage] = useState(1);
  const [jumpInput, setJumpInput] = useState('');
  const [jumpFeedback, setJumpFeedback] = useState<string | null>(null);
  const [highlightedFloorId, setHighlightedFloorId] = useState<number | null>(null);

  const listTopRef = useRef<HTMLDivElement>(null);
  const floorCardRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const pendingScrollFloorRef = useRef<number | null>(null);
  const pendingJumpAfterResetRef = useRef<number | null>(null);

  const activeJobByFloor = useMemo(() => {
    const map = new Map<number, ExtractionJobInfo>();
    for (const j of activeJobs) {
      map.set(j.floorId, j);
    }
    return map;
  }, [activeJobs]);

  const isUserAutoMerged = (item: FloorChronicleItem) =>
    item.role === 'user' && !extractUserFloors && item.status === 'unextracted';

  const isFloor0Excluded = (item: FloorChronicleItem) =>
    item.floorId === 0 && !includeFloor0InGraph && item.status === 'unextracted';

  const isAutoSkipped = (item: FloorChronicleItem) =>
    isUserAutoMerged(item) || isFloor0Excluded(item);

  const metrics = useMemo(() => {
    let active = 0;
    let bridge = 0;
    let far = 0;
    let extracted = 0;
    let staleMvu = 0;
    let pendingNeedsWork = 0;

    for (const item of chronicle) {
      if (item.zone === 'active') active += 1;
      else if (item.zone === 'bridge') bridge += 1;
      else if (item.zone === 'far') far += 1;

      if (item.status === 'ok') extracted += 1;
      if (item.status === 'stale_mvu' || item.mvuChangedSinceExtract) staleMvu += 1;

      const eligibleForBatch =
        (item.floorId !== 0 || includeFloor0InGraph) &&
        (item.role !== 'user' || extractUserFloors);

      if (
        !isAutoSkipped(item) &&
        eligibleForBatch &&
        (item.status === 'unextracted' ||
          item.status === 'stale_mvu' ||
          item.status === 'stale_edit' ||
          item.status === 'error')
      ) {
        pendingNeedsWork += 1;
      }
    }

    return {
      total: chronicle.length,
      active: truncationPlan ? truncationPlan.sentFloorIds.length : active,
      bridge: truncationPlan ? truncationPlan.bridgeFloorIds.length : bridge,
      far: truncationPlan ? truncationPlan.farTruncatedFloorIds.length : far,
      extracted,
      staleMvu,
      pendingNeedsWork,
    };
  }, [chronicle, truncationPlan, extractUserFloors, includeFloor0InGraph]);

  const filteredFloors = useMemo(() => {
    return chronicle
      .filter((item) => {
        if (zoneFilter !== 'all' && item.zone !== zoneFilter) return false;
        if (onlyNeedsAction) {
          if (isAutoSkipped(item)) return false;
          return (
            item.status !== 'ok' ||
            item.mvuChangedSinceExtract
          );
        }
        return true;
      })
      .slice()
      .reverse(); // Latest floors on top for convenient operations
  }, [chronicle, zoneFilter, onlyNeedsAction, extractUserFloors, includeFloor0InGraph]);

  const totalPages = Math.max(1, Math.ceil(filteredFloors.length / PAGE_SIZE));
  const currentPage = Math.min(Math.max(1, page), totalPages);

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    } else if (page < 1) {
      setPage(1);
    }
  }, [page, totalPages]);

  const paginatedFloors = useMemo(() => {
    const start = (currentPage - 1) * PAGE_SIZE;
    return filteredFloors.slice(start, start + PAGE_SIZE);
  }, [filteredFloors, currentPage]);

  // Complete jump after resetting filters when target floor existed in another zone
  useEffect(() => {
    const targetFloor = pendingJumpAfterResetRef.current;
    if (targetFloor === null) return;
    const idx = filteredFloors.findIndex((item) => item.floorId === targetFloor);
    if (idx === -1) return;
    pendingJumpAfterResetRef.current = null;
    const targetPage = Math.floor(idx / PAGE_SIZE) + 1;
    pendingScrollFloorRef.current = targetFloor;
    setPage(targetPage);
    setHighlightedFloorId(targetFloor);
  }, [filteredFloors]);

  // Scroll jumped floor into view and clear highlight after brief emphasis
  useEffect(() => {
    if (highlightedFloorId === null) return;
    if (pendingScrollFloorRef.current === highlightedFloorId) {
      const el = floorCardRefs.current.get(highlightedFloorId);
      if (el) {
        pendingScrollFloorRef.current = null;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
    const timer = window.setTimeout(() => {
      setHighlightedFloorId((curr) => (curr === highlightedFloorId ? null : curr));
    }, 2600);
    return () => window.clearTimeout(timer);
  }, [highlightedFloorId, currentPage, paginatedFloors]);

  const goToPage = (nextPage: number, scrollToTop = false) => {
    const clamped = Math.min(Math.max(1, nextPage), totalPages);
    setPage(clamped);
    setJumpFeedback(null);
    if (scrollToTop && listTopRef.current) {
      listTopRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const handleJumpToFloor = (e?: Event) => {
    e?.preventDefault();
    const raw = jumpInput.trim().replace(/^#/, '');
    if (!raw || !/^\d+$/.test(raw)) {
      setJumpFeedback('请输入有效楼层号');
      return;
    }
    const targetFloor = Number.parseInt(raw, 10);
    const idx = filteredFloors.findIndex((item) => item.floorId === targetFloor);
    if (idx !== -1) {
      const targetPage = Math.floor(idx / PAGE_SIZE) + 1;
      setJumpFeedback(null);
      pendingScrollFloorRef.current = targetFloor;
      setPage(targetPage);
      setHighlightedFloorId(targetFloor);
      if (targetPage === currentPage) {
        const el = floorCardRefs.current.get(targetFloor);
        if (el) {
          pendingScrollFloorRef.current = null;
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
      return;
    }

    const existsInChronicle = chronicle.some((item) => item.floorId === targetFloor);
    if (existsInChronicle) {
      setJumpFeedback(null);
      pendingJumpAfterResetRef.current = targetFloor;
      setZoneFilter('all');
      setOnlyNeedsAction(false);
      return;
    }

    setJumpFeedback(`未找到 #${targetFloor} 楼`);
  };

  const handleBatchExtract = async () => {
    setBatchRunning(true);
    try {
      await controller.extractPendingFloors();
    } finally {
      setBatchRunning(false);
    }
  };

  const handleSyncRegex = async () => {
    setSyncingRegex(true);
    try {
      await controller.syncTruncationRegexNow();
    } finally {
      setSyncingRegex(false);
    }
  };

  const renderStatusBadge = (item: FloorChronicleItem) => {
    const liveJob = activeJobByFloor.get(item.floorId);
    if (liveJob || item.status === 'pending') {
      return (
        <span class="mg-badge mg-badge--loop">
          <Loader2 size={11} class="mg-spin" />
          {liveJob ? JOB_STAGE_LABELS[liveJob.stage] ?? '处理中' : '抽取中'}
        </span>
      );
    }
    if (item.status === 'stale_mvu' || item.mvuChangedSinceExtract) {
      return (
        <span class="mg-badge mg-badge--warning">
          <AlertTriangle size={11} />
          MVU 已变更·待重抽
        </span>
      );
    }
    if (item.status === 'stale_edit') {
      return (
        <span class="mg-badge mg-badge--warning">
          <AlertTriangle size={11} />
          正文已改·待同步
        </span>
      );
    }
    if (item.status === 'error') {
      return (
        <span class="mg-badge mg-badge--danger" title={item.errorMessage}>
          <AlertCircle size={11} />
          抽取失败
        </span>
      );
    }
    if (item.status === 'ok') {
      return (
        <span class="mg-badge mg-badge--success">
          <CheckCircle2 size={11} />
          已入图
        </span>
      );
    }
    if (isUserAutoMerged(item)) {
      return (
        <span
          class="mg-badge mg-badge--muted"
          title="默认不单抽用户楼层，随下一楼 AI 回复合抽；也可点击右侧手动单抽"
        >
          随下轮合抽
        </span>
      );
    }
    if (isFloor0Excluded(item)) {
      return (
        <span
          class="mg-badge mg-badge--muted"
          title="已在设置中关闭第 0 楼入图"
        >
          未纳入图谱
        </span>
      );
    }
    return <span class="mg-badge">{DELTA_STATUS_LABELS[item.status]}</span>;
  };

  const renderZoneBadge = (zone: FloorZone) => {
    if (zone === 'active') {
      return <span class="mg-badge mg-badge--entity">{FLOOR_ZONE_LABELS[zone]}</span>;
    }
    if (zone === 'bridge') {
      return <span class="mg-badge mg-badge--loop">{FLOOR_ZONE_LABELS[zone]}</span>;
    }
    if (zone === 'far') {
      return <span class="mg-badge mg-badge--event">{FLOOR_ZONE_LABELS[zone]}</span>;
    }
    return <span class="mg-badge">{FLOOR_ZONE_LABELS[zone]}</span>;
  };

  return (
    <div class="mg-page">
      {/* Top Summary Metrics */}
      <div class="mg-metrics-grid">
        <div class="mg-metric-card">
          <span class="mg-metric-label">总楼层</span>
          <span class="mg-metric-value">{metrics.total}</span>
        </div>
        <div class="mg-metric-card">
          <span class="mg-metric-label" style={{ color: 'var(--mg-entity)' }}>
            活跃发送窗
          </span>
          <span class="mg-metric-value" style={{ color: 'var(--mg-entity)' }}>
            {metrics.active}
          </span>
        </div>
        <div class="mg-metric-card">
          <span class="mg-metric-label" style={{ color: 'var(--mg-loop)' }}>
            截断桥接区
          </span>
          <span class="mg-metric-value" style={{ color: 'var(--mg-loop)' }}>
            {metrics.bridge}
          </span>
        </div>
        <div class="mg-metric-card">
          <span class="mg-metric-label" style={{ color: 'var(--mg-event)' }}>
            远期图谱区
          </span>
          <span class="mg-metric-value" style={{ color: 'var(--mg-event)' }}>
            {metrics.far}
          </span>
        </div>
        <div class="mg-metric-card">
          <span class="mg-metric-label" style={{ color: 'var(--mg-success)' }}>
            已抽取入图
          </span>
          <span class="mg-metric-value" style={{ color: 'var(--mg-success)' }}>
            {metrics.extracted}
          </span>
        </div>
        <div class="mg-metric-card">
          <span class="mg-metric-label" style={{ color: 'var(--mg-warning)' }}>
            MVU 变更待刷新
          </span>
          <span class="mg-metric-value" style={{ color: 'var(--mg-warning)' }}>
            {metrics.staleMvu}
          </span>
        </div>
      </div>

      {/* Batch Actions & Zone Filters */}
      <div class="mg-toolbar">
        <div class="mg-toolbar-group">
          <button
            type="button"
            class="mg-btn mg-btn--accent"
            disabled={batchRunning || metrics.pendingNeedsWork === 0}
            onClick={handleBatchExtract}
          >
            {batchRunning ? <Loader2 size={14} class="mg-spin" /> : <Play size={14} />}
            抽取全部未处理/已变脏 ({metrics.pendingNeedsWork})
          </button>

          {activeJobs.length > 0 && (
            <button
              type="button"
              class="mg-btn mg-btn--danger"
              onClick={() => controller.cancelActiveJobs()}
            >
              <Square size={13} />
              取消进行中任务 ({activeJobs.length})
            </button>
          )}

          <button
            type="button"
            class="mg-btn"
            disabled={syncingRegex}
            onClick={handleSyncRegex}
          >
            <Scissors size={14} />
            {syncingRegex ? '同步中…' : '一键同步截断正则'}
          </button>
        </div>

        <div class="mg-toolbar-group">
          {(['all', 'active', 'bridge', 'far', 'hidden'] as const).map((z) => (
            <button
              key={z}
              type="button"
              class={`mg-chip ${zoneFilter === z ? 'mg-chip--active' : ''}`}
              onClick={() => {
                setZoneFilter(z);
                setPage(1);
                setJumpFeedback(null);
              }}
            >
              {z === 'all' ? '全部分区' : FLOOR_ZONE_LABELS[z]}
            </button>
          ))}
          <button
            type="button"
            class={`mg-chip ${onlyNeedsAction ? 'mg-chip--event-active' : ''}`}
            onClick={() => {
              setOnlyNeedsAction((v) => !v);
              setPage(1);
              setJumpFeedback(null);
            }}
          >
            仅看待处理
          </button>
        </div>
      </div>

      {/* Chronicle List */}
      {filteredFloors.length === 0 ? (
        <div class="mg-card" style={{ padding: '40px 24px', textAlign: 'center' }}>
          <div class="mg-serif" style={{ fontSize: '16px', fontWeight: 700, marginBottom: '6px' }}>
            {chronicle.length === 0 ? '当前对话暂无楼层记录' : '当前筛选条件下无匹配楼层'}
          </div>
          <div class="mg-hint">
            {chronicle.length === 0
              ? '在 SillyTavern 打开任意对话后，楼层手记与截断区间将自动在此呈现。'
              : '可切换上方分区筛选或取消「仅看待处理」。'}
          </div>
        </div>
      ) : (
        <>
          {/* Top Pagination & Floor Jump Bar */}
          <div class="mg-pagination-bar" ref={listTopRef}>
            <div class="mg-pagination-nav">
              <button
                type="button"
                class="mg-btn mg-btn--sm"
                disabled={currentPage <= 1}
                onClick={() => goToPage(currentPage - 1)}
              >
                <ChevronLeft size={14} />
                上一页
              </button>
              <span class="mg-pagination-info mg-mono">
                第 {currentPage} / {totalPages} 页（共 {filteredFloors.length} 楼）
              </span>
              <button
                type="button"
                class="mg-btn mg-btn--sm"
                disabled={currentPage >= totalPages}
                onClick={() => goToPage(currentPage + 1)}
              >
                下一页
                <ChevronRight size={14} />
              </button>
            </div>

            <form class="mg-pagination-jump" onSubmit={handleJumpToFloor}>
              <label class="mg-hint" for="mg-floor-jump-input">
                直达楼层 #
              </label>
              <input
                id="mg-floor-jump-input"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                class="mg-input mg-mono mg-pagination-jump-input"
                placeholder="楼层号"
                value={jumpInput}
                onInput={(e) => {
                  setJumpInput((e.target as HTMLInputElement).value);
                  if (jumpFeedback) setJumpFeedback(null);
                }}
              />
              <button type="submit" class="mg-btn mg-btn--sm">
                <CornerDownRight size={13} />
                跳转
              </button>
              {jumpFeedback && (
                <span class="mg-hint" style={{ color: 'var(--mg-warning)' }}>
                  {jumpFeedback}
                </span>
              )}
            </form>
          </div>

          <div class="mg-chronicle-list">
            {paginatedFloors.map((item) => {
              const isBusy = activeJobByFloor.has(item.floorId) || item.status === 'pending';
              const userAutoMerged = isUserAutoMerged(item);
              const floor0Excluded = isFloor0Excluded(item);
              const isHighlighted = highlightedFloorId === item.floorId;
              return (
                <div
                  key={`${item.floorId}-${item.swipeId}`}
                  ref={(el) => {
                    if (el) {
                      floorCardRefs.current.set(item.floorId, el);
                    } else {
                      floorCardRefs.current.delete(item.floorId);
                    }
                  }}
                  class={`mg-floor-card mg-floor-card--${item.zone} ${isHighlighted ? 'mg-floor-card--highlight' : ''}`}
                >
                  <div class="mg-floor-main">
                    <div class="mg-floor-top">
                      <span class="mg-mono" style={{ fontWeight: 700, fontSize: '13px' }}>
                        #{item.floorId}
                      </span>
                      <span class="mg-hint mg-mono">Swipe #{item.swipeId}</span>
                      <strong style={{ fontSize: '13px' }}>{item.speaker}</strong>
                      <span class="mg-badge">
                        {item.role === 'user' ? '用户' : '角色/AI'}
                      </span>
                      {renderZoneBadge(item.zone)}
                      {renderStatusBadge(item)}
                      {item.hasMvuData && (
                        <span class="mg-badge mg-mono" title="该楼层检测到 MVU 变量快照">
                          MVU
                        </span>
                      )}
                      {(item.entityCount > 0 || item.eventCount > 0 || item.edgeCount > 0) && (
                        <span class="mg-hint mg-mono mg-floor-counts">
                          实体 {item.entityCount} · 事件 {item.eventCount} · 边 {item.edgeCount}
                        </span>
                      )}
                    </div>

                    <div class="mg-floor-preview">
                      {item.previewText || '（空白正文或已被完全隐藏）'}
                    </div>

                    {item.errorMessage && (
                      <div class="mg-hint" style={{ color: 'var(--mg-danger)' }}>
                        错误详情：{item.errorMessage}
                      </div>
                    )}
                  </div>

                  <div class="mg-floor-actions">
                    <button
                      type="button"
                      class={userAutoMerged ? 'mg-btn mg-btn--sm mg-btn--ghost' : 'mg-btn mg-btn--sm'}
                      disabled={isBusy || floor0Excluded}
                      title={
                        floor0Excluded
                          ? '已在设置中关闭第 0 楼入图'
                          : userAutoMerged
                            ? '默认不单抽用户楼层，随下一楼 AI 回复合抽；点击可手动单抽'
                            : item.status === 'ok'
                              ? '重新抽取此楼层'
                              : '抽取此楼层进入记忆图谱'
                      }
                      onClick={() =>
                        item.status === 'ok'
                          ? controller.reextractFloor(item.floorId)
                          : controller.extractFloor(item.floorId)
                      }
                    >
                      <RefreshCw size={13} class={isBusy ? 'mg-spin' : ''} />
                      {item.status === 'ok' ? '重抽' : userAutoMerged ? '手动单抽' : '抽取'}
                    </button>
                    <button
                      type="button"
                      class="mg-icon-btn"
                      title="跳转到 SillyTavern 对应楼层"
                      onClick={() => controller.jumpToFloor(item.floorId)}
                    >
                      <ExternalLink size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Bottom Pagination Bar */}
          {totalPages > 1 && (
            <div class="mg-pagination-bar">
              <div class="mg-pagination-nav">
                <button
                  type="button"
                  class="mg-btn mg-btn--sm"
                  disabled={currentPage <= 1}
                  onClick={() => goToPage(currentPage - 1, true)}
                >
                  <ChevronLeft size={14} />
                  上一页
                </button>
                <span class="mg-pagination-info mg-mono">
                  第 {currentPage} / {totalPages} 页（共 {filteredFloors.length} 楼）
                </span>
                <button
                  type="button"
                  class="mg-btn mg-btn--sm"
                  disabled={currentPage >= totalPages}
                  onClick={() => goToPage(currentPage + 1, true)}
                >
                  下一页
                  <ChevronRight size={14} />
                </button>
              </div>
              <span class="mg-hint mg-mono">每页 {PAGE_SIZE} 楼 · 最新楼层在前</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

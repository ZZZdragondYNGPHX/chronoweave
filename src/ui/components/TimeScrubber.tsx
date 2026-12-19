import { ChevronDown, ChevronUp, Pause, Play, RotateCw } from 'lucide-preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { FloorChronicleItem, ProjectedGraph, TruncationPlan } from '../../types';

interface TimeScrubberProps {
  chronicle: FloorChronicleItem[];
  truncationPlan: TruncationPlan | null;
  graph: ProjectedGraph | null;
  value: number | null;
  onChange: (floor: number | null) => void;
  hasInspectorOpen: boolean;
}

export function TimeScrubber({
  chronicle,
  truncationPlan,
  graph,
  value,
  onChange,
  hasInspectorOpen,
}: TimeScrubberProps) {
  const [playing, setPlaying] = useState(false);
  const [mobileExpanded, setMobileExpanded] = useState(false);

  const bounds = useMemo(() => {
    let minFloor = 0;
    let maxFloor = 0;
    if (chronicle.length > 0) {
      minFloor = chronicle[0].floorId;
      maxFloor = chronicle[chronicle.length - 1].floorId;
    } else if (graph && graph.events.size > 0) {
      const floors = Array.from(graph.events.values()).map((e) => e.floorId);
      minFloor = Math.min(...floors);
      maxFloor = Math.max(...floors);
    }
    return { minFloor, maxFloor };
  }, [chronicle, graph]);

  const currentFloor = value ?? bounds.maxFloor;

  // Playback timer to watch memory network evolve floor-by-floor
  useEffect(() => {
    if (!playing) return;
    if (bounds.maxFloor <= bounds.minFloor) {
      setPlaying(false);
      return;
    }
    const timer = window.setInterval(() => {
      const cur = value ?? bounds.minFloor;
      if (cur >= bounds.maxFloor) {
        setPlaying(false);
        onChange(null);
      } else {
        onChange(cur + 1);
      }
    }, 850);
    return () => window.clearInterval(timer);
  }, [playing, value, bounds.minFloor, bounds.maxFloor, onChange]);

  // Compute zone ratios for the archival three-color ruler
  const zonePercents = useMemo(() => {
    if (!truncationPlan || truncationPlan.totalFloors <= 0) {
      return { far: 0, bridge: 0, active: 100 };
    }
    const total = Math.max(
      1,
      truncationPlan.farTruncatedFloorIds.length +
        truncationPlan.bridgeFloorIds.length +
        truncationPlan.sentFloorIds.length,
    );
    return {
      far: (truncationPlan.farTruncatedFloorIds.length / total) * 100,
      bridge: (truncationPlan.bridgeFloorIds.length / total) * 100,
      active: (truncationPlan.sentFloorIds.length / total) * 100,
    };
  }, [truncationPlan]);

  // Slice statistics at currentFloor
  const sliceCounts = useMemo(() => {
    if (!graph) return { activeEdges: 0, invalidatedEdges: 0, events: 0 };
    let activeEdges = 0;
    let invalidatedEdges = 0;
    for (const edge of graph.edges.values()) {
      if (edge.validFromFloor > currentFloor || edge.sourceFloor > currentFloor) continue;
      if (edge.invalidAtFloor !== undefined && edge.invalidAtFloor <= currentFloor) {
        invalidatedEdges += 1;
      } else {
        activeEdges += 1;
      }
    }
    let events = 0;
    for (const ev of graph.events.values()) {
      if (ev.floorId <= currentFloor) events += 1;
    }
    return { activeEdges, invalidatedEdges, events };
  }, [graph, currentFloor]);

  if (bounds.maxFloor <= bounds.minFloor && chronicle.length === 0) {
    return null;
  }

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (value === null || value >= bounds.maxFloor) {
      onChange(bounds.minFloor);
    }
    setPlaying(true);
  };

  const isScrubbingHistory = value !== null && value < bounds.maxFloor;

  return (
    <div
      class={`mg-scrubber ${hasInspectorOpen ? 'mg-scrubber--with-drawer' : ''} ${
        mobileExpanded ? 'mg-scrubber--mobile-expanded' : ''
      }`}
    >
      {/* Mobile Compact Collapsible Bar (<= 768px) */}
      <div class="mg-scrubber-mobile-bar">
        <button
          type="button"
          class="mg-icon-btn mg-scrubber-mobile-play"
          title={playing ? '暂停时间轴演化' : '逐步回放图谱生长与状态失效'}
          disabled={bounds.maxFloor <= bounds.minFloor}
          onClick={togglePlay}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>

        <button
          type="button"
          class="mg-scrubber-mobile-summary"
          aria-expanded={mobileExpanded}
          onClick={() => setMobileExpanded((v) => !v)}
        >
          <span class="mg-mono mg-scrubber-mobile-title">
            历史切面 #{currentFloor} / {isScrubbingHistory ? `#${bounds.maxFloor}` : '全部'}
          </span>
          {isScrubbingHistory && <span class="mg-scrubber-mobile-dot" />}
        </button>

        {isScrubbingHistory && (
          <button
            type="button"
            class="mg-btn mg-btn--xs mg-scrubber-mobile-reset"
            title="回到最新楼层"
            onClick={() => {
              setPlaying(false);
              onChange(null);
            }}
          >
            <RotateCw size={11} />
            最新
          </button>
        )}

        <button
          type="button"
          class="mg-icon-btn mg-scrubber-mobile-toggle"
          title={mobileExpanded ? '收起时间轴滑块' : '展开三色时间轴滑块'}
          aria-label={mobileExpanded ? '收起时间轴滑块' : '展开三色时间轴滑块'}
          aria-expanded={mobileExpanded}
          onClick={() => setMobileExpanded((v) => !v)}
        >
          {mobileExpanded ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
        </button>
      </div>

      {/* Desktop Play Button */}
      <button
        type="button"
        class="mg-icon-btn mg-scrubber-desktop-play"
        title={playing ? '暂停时间轴演化' : '逐步回放图谱生长与状态失效'}
        disabled={bounds.maxFloor <= bounds.minFloor}
        onClick={togglePlay}
      >
        {playing ? <Pause size={14} /> : <Play size={14} />}
      </button>

      <div class="mg-scrubber-track-wrap">
        <div class="mg-scrubber-meta">
          <div class="mg-row mg-scrubber-meta-left" style={{ gap: '10px' }}>
            <span class="mg-mono mg-scrubber-desktop-title" style={{ color: 'var(--mg-ink)', fontWeight: 600 }}>
              楼层时间切面 #{currentFloor} / #{bounds.maxFloor}
            </span>
            {isScrubbingHistory && (
              <span class="mg-badge mg-badge--loop mg-scrubber-desktop-badge">历史回溯中</span>
            )}
            <span class="mg-hint">
              事件 <strong class="mg-mono">{sliceCounts.events}</strong> · 有效边{' '}
              <strong class="mg-mono">{sliceCounts.activeEdges}</strong> · 已失效{' '}
              <strong class="mg-mono">{sliceCounts.invalidatedEdges}</strong>
            </span>
          </div>

          <div class="mg-row mg-scrubber-legends" style={{ gap: '10px', fontSize: '11px' }}>
            <span class="mg-legend-item">
              <span class="mg-legend-dot" style={{ background: 'var(--mg-event)' }} />
              远期图谱区
            </span>
            <span class="mg-legend-item">
              <span class="mg-legend-dot" style={{ background: 'var(--mg-loop)' }} />
              截断桥接区
            </span>
            <span class="mg-legend-item">
              <span class="mg-legend-dot" style={{ background: 'var(--mg-entity)' }} />
              活跃发送窗
            </span>
          </div>
        </div>

        <div class="mg-scrubber-zones" title="三色楼层分区：远期图谱 | 截断桥接 | 活跃发送窗">
          <div class="mg-zone-bar--far" style={{ width: `${zonePercents.far}%` }} />
          <div class="mg-zone-bar--bridge" style={{ width: `${zonePercents.bridge}%` }} />
          <div class="mg-zone-bar--active" style={{ width: `${zonePercents.active}%` }} />
        </div>

        <div class="mg-scrubber-slider-row">
          <input
            type="range"
            class="mg-range"
            min={bounds.minFloor}
            max={bounds.maxFloor}
            step={1}
            value={currentFloor}
            aria-label="楼层演化时间轴"
            onInput={(e) => {
              const next = Number((e.target as HTMLInputElement).value);
              setPlaying(false);
              onChange(next >= bounds.maxFloor ? null : next);
            }}
          />
        </div>
      </div>

      {isScrubbingHistory && (
        <button
          type="button"
          class="mg-btn mg-btn--xs mg-scrubber-desktop-reset"
          title="回到最新楼层"
          onClick={() => {
            setPlaying(false);
            onChange(null);
          }}
        >
          <RotateCw size={12} />
          最新
        </button>
      )}
    </div>
  );
}

// Reference totalSpan helper cleanly if extended
export type { TimeScrubberProps };

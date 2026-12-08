import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  CornerDownRight,
  ExternalLink,
  Loader2,
  Play,
  RefreshCw,
  Scissors,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  ChapterSummaryNode,
  ExtractionJobInfo,
  FloorChronicleItem,
  FloorTimeMark,
  FloorZone,
  MemoGraphController,
  TimeSlot,
  TruncationPlan,
} from '../../types';
import { DELTA_STATUS_LABELS, FLOOR_ZONE_LABELS, JOB_STAGE_LABELS } from './labels';

interface ChronicleViewProps {
  chatId: string | null;
  chronicle: FloorChronicleItem[];
  truncationPlan: TruncationPlan | null;
  activeJobs: ExtractionJobInfo[];
  chapters: ChapterSummaryNode[];
  compactingChapter: boolean;
  extractUserFloors: boolean;
  includeFloor0InGraph: boolean;
  controller: MemoGraphController;
}

const PAGE_SIZE = 50;
const TIME_SLOTS: readonly TimeSlot[] = ['晨', '午', '暮', '夜'];

export function ChronicleView({
  chatId,
  chronicle,
  truncationPlan,
  activeJobs,
  chapters,
  compactingChapter,
  extractUserFloors,
  includeFloor0InGraph,
  controller,
}: ChronicleViewProps) {
  const [zoneFilter, setZoneFilter] = useState<FloorZone | 'all'>('all');
  const [onlyNeedsAction, setOnlyNeedsAction] = useState(false);
  const [syncingRegex, setSyncingRegex] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchKeeping, setBatchKeeping] = useState(false);
  const [keepingFloorId, setKeepingFloorId] = useState<number | null>(null);
  const [batchFloorStart, setBatchFloorStart] = useState('');
  const [batchFloorEnd, setBatchFloorEnd] = useState('');
  const [batchFeedback, setBatchFeedback] = useState<{
    level: 'success' | 'info' | 'warning' | 'error';
    text: string;
  } | null>(null);
  const [page, setPage] = useState(1);
  const [jumpInput, setJumpInput] = useState('');
  const [jumpFeedback, setJumpFeedback] = useState<string | null>(null);
  const [highlightedFloorId, setHighlightedFloorId] = useState<number | null>(null);
  const [editingTimeTarget, setEditingTimeTarget] = useState<{
    key: string;
    floorId: number;
    swipeId: number;
    role: FloorChronicleItem['role'];
    speaker: string;
    rawText: string;
  } | null>(null);
  const editingTimeKey = editingTimeTarget?.key ?? null;
  const [timeDaysInput, setTimeDaysInput] = useState('');
  const [timeSlotInput, setTimeSlotInput] = useState<TimeSlot | ''>('');
  const [timeJumpInput, setTimeJumpInput] = useState('');
  const [timeAnchorInput, setTimeAnchorInput] = useState('');
  const [timeMarkSaving, setTimeMarkSaving] = useState(false);
  const [timeMarkError, setTimeMarkError] = useState<string | null>(null);

  const resetTimeMarkEditor = () => {
    setEditingTimeTarget(null);
    setTimeDaysInput('');
    setTimeSlotInput('');
    setTimeJumpInput('');
    setTimeAnchorInput('');
    setTimeMarkError(null);
    setTimeMarkSaving(false);
  };

  useEffect(() => {
    resetTimeMarkEditor();
  }, [chatId]);

  useEffect(() => {
    if (!editingTimeTarget) return;
    const current = chronicle.find(
      (item) =>
        item.floorId === editingTimeTarget.floorId && item.swipeId === editingTimeTarget.swipeId,
    );
    if (
      !current ||
      (current.status !== 'ok' && current.status !== 'stale_mvu') ||
      current.role !== editingTimeTarget.role ||
      current.speaker !== editingTimeTarget.speaker ||
      current.rawText !== editingTimeTarget.rawText
    ) {
      resetTimeMarkEditor();
    }
  }, [chronicle, editingTimeTarget]);

  const [chaptersExpanded, setChaptersExpanded] = useState(true);
  const [rangeTouched, setRangeTouched] = useState(false);
  const [regeneratingChapterId, setRegeneratingChapterId] = useState<string | null>(null);
  const [deletingChapterId, setDeletingChapterId] = useState<string | null>(null);
  const [chapterFeedback, setChapterFeedback] = useState<{
    level: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  const sortedChapters = useMemo(
    () =>
      [...chapters].sort(
        (a, b) => a.floorStart - b.floorStart || a.floorEnd - b.floorEnd,
      ),
    [chapters],
  );

  const suggestedChapterRange = useMemo(() => {
    if (chronicle.length === 0) return { start: 0, end: 0 };
    let minFloor = chronicle[0].floorId;
    let maxFloor = chronicle[0].floorId;
    for (const item of chronicle) {
      if (item.floorId < minFloor) minFloor = item.floorId;
      if (item.floorId > maxFloor) maxFloor = item.floorId;
    }
    const maxCoveredEnd = chapters.reduce(
      (acc, ch) => Math.max(acc, ch.floorEnd),
      minFloor - 1,
    );
    const start = Math.min(maxFloor, Math.max(minFloor, maxCoveredEnd + 1));
    const end = Math.min(maxFloor, start + 39);
    return { start, end };
  }, [chronicle, chapters]);

  const [chapterStartInput, setChapterStartInput] = useState(() =>
    String(suggestedChapterRange.start),
  );
  const [chapterEndInput, setChapterEndInput] = useState(() =>
    String(suggestedChapterRange.end),
  );

  useEffect(() => {
    if (!rangeTouched) {
      setChapterStartInput(String(suggestedChapterRange.start));
      setChapterEndInput(String(suggestedChapterRange.end));
    }
  }, [suggestedChapterRange.start, suggestedChapterRange.end, rangeTouched]);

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
    let keepableStaleEdit = 0;

    for (const item of chronicle) {
      if (item.zone === 'active') active += 1;
      else if (item.zone === 'bridge') bridge += 1;
      else if (item.zone === 'far') far += 1;

      if (item.status === 'ok') extracted += 1;
      if (item.status === 'stale_mvu' || item.mvuChangedSinceExtract) staleMvu += 1;
      if (item.status === 'stale_edit' && item.canKeepAsIs) keepableStaleEdit += 1;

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
      keepableStaleEdit,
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

  const hasBatchRangeInput = batchFloorStart.trim() !== '' || batchFloorEnd.trim() !== '';

  const parseBatchRange = ():
    | { ok: true; range?: { floorStart?: number; floorEnd?: number } }
    | { ok: false } => {
    const startRaw = batchFloorStart.trim();
    const endRaw = batchFloorEnd.trim();

    if (startRaw === '' && endRaw === '') {
      return { ok: true, range: undefined };
    }

    const parsedStart = startRaw === '' ? undefined : Number(startRaw);
    const parsedEnd = endRaw === '' ? undefined : Number(endRaw);
    if (
      (parsedStart !== undefined && (!Number.isInteger(parsedStart) || parsedStart < 0)) ||
      (parsedEnd !== undefined && (!Number.isInteger(parsedEnd) || parsedEnd < 0))
    ) {
      setBatchFeedback({
        level: 'error',
        text: '起止楼层须为非负整数（留空表示不限制）',
      });
      return { ok: false };
    }
    if (parsedStart !== undefined && parsedEnd !== undefined && parsedStart > parsedEnd) {
      setBatchFeedback({
        level: 'error',
        text: '起始楼层不能大于结束楼层',
      });
      return { ok: false };
    }
    return { ok: true, range: { floorStart: parsedStart, floorEnd: parsedEnd } };
  };

  const handleBatchExtract = async () => {
    const parsed = parseBatchRange();
    if (!parsed.ok) return;
    const { range } = parsed;

    setBatchRunning(true);
    setBatchFeedback(null);
    try {
      const res = await controller.extractPendingFloors(range);
      const skipped = res.skipped ?? 0;
      const cancelled = Boolean(res.cancelled);
      const rangeTag = range
        ? `（f${range.floorStart ?? 0} ~ ${range.floorEnd !== undefined ? `f${range.floorEnd}` : '末楼'}）`
        : '';

      if (cancelled) {
        setBatchFeedback({
          level: 'warning',
          text: `区间补抽已中止${rangeTag}：成功 ${res.processed} · 跳过 ${skipped} · 失败 ${res.failed}（可保持同区间再次点击继续断点续抽）`,
        });
      } else if (res.failed > 0) {
        setBatchFeedback({
          level: res.processed > 0 ? 'warning' : 'error',
          text: `批量补抽结束${rangeTag}：成功 ${res.processed} · 跳过 ${skipped} · 失败 ${res.failed}`,
        });
      } else if (res.processed > 0) {
        setBatchFeedback({
          level: 'success',
          text: `批量补抽完成${rangeTag}：成功 ${res.processed} · 跳过 ${skipped} · 失败 0`,
        });
      } else {
        setBatchFeedback({
          level: 'info',
          text: `本次无可补抽楼层${rangeTag}：成功 0 · 跳过 ${skipped} · 失败 0`,
        });
      }
    } catch (err) {
      setBatchFeedback({
        level: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBatchRunning(false);
    }
  };

  const handleKeepFloorAsIs = async (floorId: number) => {
    setKeepingFloorId(floorId);
    setBatchFeedback(null);
    try {
      const res = await controller.keepFloorAsIs(floorId);
      if (res.kept > 0) {
        const downstreamText =
          res.restoredDownstream > 0
            ? `，并联动恢复 ${res.restoredDownstream} 个下游楼层`
            : '';
        setBatchFeedback({
          level: 'success',
          text: `已保留 #${floorId} 楼原有记忆${downstreamText}`,
        });
      } else {
        setBatchFeedback({
          level: 'info',
          text: `#${floorId} 楼当前无可保留的待同步记录`,
        });
      }
    } catch (err) {
      setBatchFeedback({
        level: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setKeepingFloorId(null);
    }
  };

  const handleBatchKeepAsIs = async () => {
    const parsed = parseBatchRange();
    if (!parsed.ok) return;
    const { range } = parsed;

    setBatchKeeping(true);
    setBatchFeedback(null);
    try {
      const res = await controller.keepStaleFloorsAsIs(range);
      const rangeTag = range
        ? `（f${range.floorStart ?? 0} ~ ${range.floorEnd !== undefined ? `f${range.floorEnd}` : '末楼'}）`
        : '';
      if (res.kept > 0) {
        setBatchFeedback({
          level: 'success',
          text: `已批量保持不变${rangeTag}：共保留 ${res.kept} 个楼层原有记忆`,
        });
      } else {
        setBatchFeedback({
          level: 'info',
          text: `区间内无可保留的待同步楼层${rangeTag}`,
        });
      }
    } catch (err) {
      setBatchFeedback({
        level: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBatchKeeping(false);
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

  const handleGenerateChapter = async (e?: Event) => {
    e?.preventDefault();
    const startRaw = chapterStartInput.trim();
    const endRaw = chapterEndInput.trim();
    const start = Number(startRaw);
    const end = Number(endRaw);
    if (
      startRaw === '' ||
      endRaw === '' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start > end
    ) {
      setChapterFeedback({
        level: 'error',
        text: '请输入有效的起止楼层（起始楼层须为非负整数且不大于结束楼层）',
      });
      return;
    }
    setChapterFeedback(null);
    try {
      const chapter = await controller.generateChapterSummary(start, end);
      if (chapter) {
        setRangeTouched(false);
        setChapterFeedback({
          level: 'success',
          text: `已生成章节弧「${chapter.title}」（f${chapter.floorStart} ~ f${chapter.floorEnd}）`,
        });
      } else {
        setChapterFeedback({
          level: 'info',
          text: '章节弧生成已取消或期间楼层状态发生变化',
        });
      }
    } catch (err) {
      setChapterFeedback({
        level: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleRegenerateChapter = async (ch: ChapterSummaryNode) => {
    setRegeneratingChapterId(ch.id);
    setChapterFeedback(null);
    try {
      const updated = await controller.generateChapterSummary(ch.floorStart, ch.floorEnd, {
        force: true,
      });
      if (updated) {
        setChapterFeedback({
          level: 'success',
          text: `已重生成章节弧「${updated.title}」（f${updated.floorStart} ~ f${updated.floorEnd}）`,
        });
      } else {
        setChapterFeedback({
          level: 'info',
          text: '章节弧重生成已取消或期间楼层状态发生变化',
        });
      }
    } catch (err) {
      setChapterFeedback({
        level: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRegeneratingChapterId(null);
    }
  };

  const handleDeleteChapter = async (ch: ChapterSummaryNode) => {
    setDeletingChapterId(ch.id);
    setChapterFeedback(null);
    try {
      await controller.deleteChapterSummary(ch.id);
      setRangeTouched(false);
      setChapterFeedback({
        level: 'info',
        text: `已删除章节弧「${ch.title}」（f${ch.floorStart} ~ f${ch.floorEnd}）`,
      });
    } catch (err) {
      setChapterFeedback({
        level: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDeletingChapterId(null);
    }
  };

  const matchesEditingTarget = (item: FloorChronicleItem) =>
    editingTimeTarget !== null &&
    editingTimeTarget.key === `${chatId ?? ''}:${item.floorId}:${item.swipeId}` &&
    editingTimeTarget.role === item.role &&
    editingTimeTarget.speaker === item.speaker &&
    editingTimeTarget.rawText === item.rawText;

  const toggleTimeMarkEditor = (item: FloorChronicleItem) => {
    const key = `${chatId ?? ''}:${item.floorId}:${item.swipeId}`;
    if (editingTimeKey === key) {
      resetTimeMarkEditor();
      return;
    }
    setEditingTimeTarget({
      key,
      floorId: item.floorId,
      swipeId: item.swipeId,
      role: item.role,
      speaker: item.speaker,
      rawText: item.rawText,
    });
    setTimeDaysInput(item.timeMark?.days !== undefined ? String(item.timeMark.days) : '');
    setTimeSlotInput(item.timeMark?.slot ?? '');
    setTimeJumpInput(item.timeMark?.jump ?? '');
    setTimeAnchorInput(item.timeMark?.anchor ?? '');
    setTimeMarkError(null);
  };

  const handleSaveTimeMark = async (item: FloorChronicleItem, e?: Event) => {
    e?.preventDefault();
    if (!matchesEditingTarget(item)) {
      resetTimeMarkEditor();
      return;
    }
    const jump = timeJumpInput.trim();
    const anchor = timeAnchorInput.trim();
    const daysRaw = timeDaysInput.trim();
    const mark: FloorTimeMark = {};

    if (!jump && daysRaw !== '') {
      if (!/^[1-9]\d*$/.test(daysRaw)) {
        setTimeMarkError('推进天数须为正整数（留空表示同日）');
        return;
      }
      mark.days = Number.parseInt(daysRaw, 10);
    }
    if (timeSlotInput) {
      mark.slot = timeSlotInput;
    }
    if (jump) {
      mark.jump = jump;
    }
    if (anchor) {
      mark.anchor = anchor;
    }

    setTimeMarkSaving(true);
    setTimeMarkError(null);
    try {
      await controller.applyManualOverride({
        type: 'set_floor_time_mark',
        floorId: item.floorId,
        swipeId: item.swipeId,
        mark: Object.keys(mark).length > 0 ? mark : null,
      });
      resetTimeMarkEditor();
    } catch (err) {
      setTimeMarkError(err instanceof Error ? err.message : String(err));
    } finally {
      setTimeMarkSaving(false);
    }
  };

  const handleClearTimeMark = async (item: FloorChronicleItem) => {
    if (!matchesEditingTarget(item)) {
      resetTimeMarkEditor();
      return;
    }
    setTimeMarkSaving(true);
    setTimeMarkError(null);
    try {
      await controller.applyManualOverride({
        type: 'set_floor_time_mark',
        floorId: item.floorId,
        swipeId: item.swipeId,
        mark: null,
      });
      resetTimeMarkEditor();
    } catch (err) {
      setTimeMarkError(err instanceof Error ? err.message : String(err));
    } finally {
      setTimeMarkSaving(false);
    }
  };

  const handleResetTimeMark = async (item: FloorChronicleItem) => {
    if (!matchesEditingTarget(item)) {
      resetTimeMarkEditor();
      return;
    }
    setTimeMarkSaving(true);
    setTimeMarkError(null);
    try {
      await controller.applyManualOverride({
        type: 'clear_floor_time_override',
        floorId: item.floorId,
        swipeId: item.swipeId,
      });
      resetTimeMarkEditor();
    } catch (err) {
      setTimeMarkError(err instanceof Error ? err.message : String(err));
    } finally {
      setTimeMarkSaving(false);
    }
  };

  const renderClockBadge = (item: FloorChronicleItem) => {
    if (item.storyClock) {
      const hasMark = Boolean(item.timeMark);
      const titleParts = [
        hasMark ? `时间标桩：${item.storyClock}` : `楼层时钟：${item.storyClock}`,
        item.timeMark?.anchor ? `历法注脚：${item.timeMark.anchor}` : null,
        item.timeMarkOverridden ? (hasMark ? '已人工修正' : '已人工清空标桩') : null,
      ].filter(Boolean);
      return (
        <span
          class={`mg-badge mg-mono mg-floor-clock${hasMark ? ' mg-floor-clock--mark' : ''}${item.timeMarkOverridden ? ' mg-floor-clock--overridden' : ''}`}
          title={titleParts.join(' · ')}
        >
          <Clock size={11} />
          <span>{item.storyClock}</span>
          {item.timeMarkOverridden && <span class="mg-floor-clock-tag">已修正</span>}
        </span>
      );
    }
    if (item.timeMarkOverridden) {
      return (
        <span
          class="mg-badge mg-badge--muted mg-floor-clock mg-floor-clock--overridden"
          title="已人工清空本楼时间标桩，可点击「标桩」重新设置或恢复默认"
        >
          <Clock size={11} />
          <span>标桩已清 · 已修正</span>
        </span>
      );
    }
    return null;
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
          <div class="mg-batch-range" aria-label="批量补抽楼层区间">
            <span class="mg-hint">区间</span>
            <label class="mg-row" style={{ gap: '4px' }}>
              <span class="mg-mono mg-hint">f</span>
              <input
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                placeholder="起"
                aria-label="补抽起始楼层"
                class="mg-input mg-mono mg-batch-range-input"
                value={batchFloorStart}
                disabled={batchRunning || batchKeeping}
                onInput={(e) => setBatchFloorStart((e.target as HTMLInputElement).value)}
              />
            </label>
            <span class="mg-mono mg-hint">~</span>
            <label class="mg-row" style={{ gap: '4px' }}>
              <span class="mg-mono mg-hint">f</span>
              <input
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                placeholder="止"
                aria-label="补抽结束楼层"
                class="mg-input mg-mono mg-batch-range-input"
                value={batchFloorEnd}
                disabled={batchRunning || batchKeeping}
                onInput={(e) => setBatchFloorEnd((e.target as HTMLInputElement).value)}
              />
            </label>
          </div>

          <button
            type="button"
            class="mg-btn mg-btn--accent"
            disabled={
              batchRunning ||
              batchKeeping ||
              chronicle.length === 0 ||
              (metrics.pendingNeedsWork === 0 && !hasBatchRangeInput)
            }
            onClick={handleBatchExtract}
          >
            {batchRunning ? <Loader2 size={14} class="mg-spin" /> : <Play size={14} />}
            {batchRunning
              ? '补抽运行中…'
              : hasBatchRangeInput
                ? '按区间补抽未同步楼层'
                : `批量补抽未提取楼层 (${metrics.pendingNeedsWork})`}
          </button>

          {metrics.keepableStaleEdit > 0 && (
            <button
              type="button"
              class="mg-btn"
              disabled={batchRunning || batchKeeping || activeJobs.length > 0 || keepingFloorId !== null}
              title="忽略正文小改，批量保留待同步楼层的原有记忆"
              onClick={handleBatchKeepAsIs}
            >
              {batchKeeping ? <Loader2 size={14} class="mg-spin" /> : <CheckCheck size={14} />}
              {batchKeeping
                ? '保持不变中…'
                : hasBatchRangeInput
                  ? '按区间保持不变'
                  : `全部保持不变 (${metrics.keepableStaleEdit})`}
            </button>
          )}

          {(batchRunning || activeJobs.length > 0) && (
            <button
              type="button"
              class="mg-btn mg-btn--danger mg-batch-cancel-btn"
              onClick={() => controller.cancelActiveJobs()}
            >
              <Square size={13} />
              暂停/取消{activeJobs.length > 0 ? ` (${activeJobs.length})` : ''}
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

        <div class="mg-toolbar-note">
          <div class="mg-hint">
            留空补抽全部未同步楼层；填起止楼层可按区间分批补抽，中止后再次点击同区间自动跳过已同步楼层实现断点续抽
          </div>
          {batchFeedback && (
            <div
              class={`mg-alert ${
                batchFeedback.level === 'error'
                  ? 'mg-alert--danger'
                  : batchFeedback.level === 'warning'
                    ? 'mg-alert--warning'
                    : batchFeedback.level === 'success'
                      ? 'mg-alert--success'
                      : 'mg-alert--info'
              }`}
              style={{ padding: '7px 11px', fontSize: '12px' }}
            >
              <span>{batchFeedback.text}</span>
            </div>
          )}
        </div>
      </div>

      {/* Chapter Arc Archive Card (Append-only) */}
      <div class="mg-card mg-chapter-panel">
        <button
          type="button"
          class="mg-chapter-header"
          aria-expanded={chaptersExpanded}
          onClick={() => setChaptersExpanded((v) => !v)}
        >
          <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
            <BookOpen size={15} style={{ color: 'var(--mg-loop)', flexShrink: 0 }} />
            <span class="mg-serif" style={{ fontSize: '14.5px', fontWeight: 700 }}>
              章节弧汇总（只增不毁）
            </span>
            <span class="mg-badge mg-mono">{sortedChapters.length} 章</span>
            {sortedChapters.some((ch) => ch.status === 'stale') && (
              <span class="mg-badge mg-badge--warning">
                含已过期 ({sortedChapters.filter((ch) => ch.status === 'stale').length})
              </span>
            )}
            {compactingChapter && (
              <span class="mg-badge mg-badge--loop">
                <Loader2 size={11} class="mg-spin" />
                正在生成章节弧…
              </span>
            )}
          </div>
          <span class="mg-row mg-hint" style={{ gap: '4px', flexShrink: 0 }}>
            <span>{chaptersExpanded ? '收起' : '展开'}</span>
            {chaptersExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </span>
        </button>

        {chaptersExpanded && (
          <div class="mg-chapter-body">
            {/* Manual Generation Bar */}
            <form class="mg-chapter-generator" onSubmit={handleGenerateChapter}>
              <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                <span class="mg-hint">楼层区间</span>
                <label class="mg-row" style={{ gap: '4px' }}>
                  <span class="mg-mono mg-hint">f</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    inputMode="numeric"
                    aria-label="起始楼层"
                    class="mg-input mg-mono mg-chapter-range-input"
                    value={chapterStartInput}
                    disabled={compactingChapter || chronicle.length === 0}
                    onInput={(e) => {
                      setChapterStartInput((e.target as HTMLInputElement).value);
                      setRangeTouched(true);
                    }}
                  />
                </label>
                <span class="mg-mono mg-hint">~</span>
                <label class="mg-row" style={{ gap: '4px' }}>
                  <span class="mg-mono mg-hint">f</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    inputMode="numeric"
                    aria-label="结束楼层"
                    class="mg-input mg-mono mg-chapter-range-input"
                    value={chapterEndInput}
                    disabled={compactingChapter || chronicle.length === 0}
                    onInput={(e) => {
                      setChapterEndInput((e.target as HTMLInputElement).value);
                      setRangeTouched(true);
                    }}
                  />
                </label>
                {chronicle.length > 0 && (
                  <span class="mg-hint mg-mono">
                    建议：f{suggestedChapterRange.start} ~ f{suggestedChapterRange.end}
                  </span>
                )}
              </div>

              <button
                type="submit"
                class="mg-btn mg-btn--sm mg-btn--accent"
                disabled={compactingChapter || chronicle.length === 0}
              >
                {compactingChapter ? (
                  <Loader2 size={13} class="mg-spin" />
                ) : (
                  <Sparkles size={13} />
                )}
                {compactingChapter ? '生成中…' : '生成章节弧'}
              </button>
            </form>

            {chapterFeedback && (
              <div
                class={`mg-alert ${
                  chapterFeedback.level === 'error'
                    ? 'mg-alert--danger'
                    : chapterFeedback.level === 'success'
                      ? 'mg-alert--success'
                      : 'mg-alert--info'
                }`}
                style={{ padding: '8px 11px', fontSize: '12px' }}
              >
                <span>{chapterFeedback.text}</span>
              </div>
            )}

            {/* Chapter List */}
            {sortedChapters.length === 0 ? (
              <div class="mg-hint" style={{ padding: '4px 2px' }}>
                暂未生成章节弧归档；章节弧仅作为远期宏观索引增量写入，不会删除任何原始楼层或事件。
              </div>
            ) : (
              <div class="mg-chapter-list">
                {sortedChapters.map((ch) => {
                  const isDeleting = deletingChapterId === ch.id;
                  const isRegenerating = regeneratingChapterId === ch.id;
                  return (
                    <div
                      key={ch.id}
                      class={`mg-chapter-card ${
                        ch.status === 'stale' ? 'mg-chapter-card--stale' : ''
                      }`}
                    >
                      <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
                        <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                          <strong class="mg-serif" style={{ fontSize: '14px' }}>
                            {ch.title}
                          </strong>
                          <span class="mg-badge mg-badge--loop mg-mono">
                            f{ch.floorStart} ~ f{ch.floorEnd}
                          </span>
                          {ch.storyTimeSpan && (
                            <span class="mg-badge">
                              <Clock size={11} />
                              {ch.storyTimeSpan}
                            </span>
                          )}
                          {ch.status === 'ok' ? (
                            <span class="mg-badge mg-badge--success">
                              <CheckCircle2 size={11} />
                              已同步
                            </span>
                          ) : (
                            <span class="mg-badge mg-badge--warning">
                              <AlertTriangle size={11} />
                              已过期
                            </span>
                          )}
                        </div>

                        <div class="mg-row" style={{ gap: '6px' }}>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={compactingChapter || isDeleting}
                            onClick={() => handleRegenerateChapter(ch)}
                          >
                            <RefreshCw
                              size={12}
                              class={isRegenerating ? 'mg-spin' : ''}
                            />
                            重生成
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--danger"
                            disabled={compactingChapter || isDeleting}
                            onClick={() => handleDeleteChapter(ch)}
                          >
                            {isDeleting ? (
                              <Loader2 size={12} class="mg-spin" />
                            ) : (
                              <Trash2 size={12} />
                            )}
                            删除
                          </button>
                        </div>
                      </div>

                      <p class="mg-chapter-summary">{ch.summary}</p>

                      {ch.netStateChanges.length > 0 && (
                        <div>
                          <div class="mg-hint" style={{ marginBottom: '4px' }}>
                            净状态变化
                          </div>
                          <ul class="mg-chapter-changes">
                            {ch.netStateChanges.map((change, idx) => (
                              <li key={`${ch.id}-change-${idx}`}>{change}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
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
              const canEditTimeMark = item.status === 'ok' || item.status === 'stale_mvu';
              const isEditingTimeMark = canEditTimeMark && matchesEditingTarget(item);
              const hasJumpInput = timeJumpInput.trim() !== '';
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
                      {renderClockBadge(item)}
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

                    {isEditingTimeMark && (
                      <form
                        class="mg-time-mark-editor"
                        onSubmit={(e) => handleSaveTimeMark(item, e)}
                      >
                        <div class="mg-time-mark-grid">
                          <label class="mg-time-mark-field">
                            <span class="mg-time-mark-label">跨日（+天）</span>
                            <input
                              type="number"
                              min={1}
                              step={1}
                              inputMode="numeric"
                              class="mg-input mg-mono mg-time-mark-input"
                              placeholder={hasJumpInput ? '已忽略' : '同日留空'}
                              title={
                                hasJumpInput
                                  ? '已填写大跨度，天数将被自动忽略'
                                  : '相对上一时钟推进的正整数天数，留空表示同日'
                              }
                              value={timeDaysInput}
                              disabled={timeMarkSaving || hasJumpInput}
                              onInput={(e) => {
                                setTimeDaysInput((e.target as HTMLInputElement).value);
                                if (timeMarkError) setTimeMarkError(null);
                              }}
                            />
                          </label>
                          <label class="mg-time-mark-field">
                            <span class="mg-time-mark-label">时段</span>
                            <select
                              class="mg-select mg-time-mark-input"
                              value={timeSlotInput}
                              disabled={timeMarkSaving}
                              onChange={(e) => {
                                setTimeSlotInput(
                                  (e.target as HTMLSelectElement).value as TimeSlot | '',
                                );
                                if (timeMarkError) setTimeMarkError(null);
                              }}
                            >
                              <option value="">未指定</option>
                              {TIME_SLOTS.map((slot) => (
                                <option key={slot} value={slot}>
                                  {slot}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label class="mg-time-mark-field mg-time-mark-field--wide">
                            <span class="mg-time-mark-label">大跨度（填此项忽略天数）</span>
                            <input
                              type="text"
                              class="mg-input mg-time-mark-input"
                              placeholder="如：数月后"
                              value={timeJumpInput}
                              disabled={timeMarkSaving}
                              onInput={(e) => {
                                setTimeJumpInput((e.target as HTMLInputElement).value);
                                if (timeMarkError) setTimeMarkError(null);
                              }}
                            />
                          </label>
                          <label class="mg-time-mark-field mg-time-mark-field--wide">
                            <span class="mg-time-mark-label">历法注脚（可选）</span>
                            <input
                              type="text"
                              class="mg-input mg-time-mark-input"
                              placeholder="如：崇祯七年七月初一"
                              value={timeAnchorInput}
                              disabled={timeMarkSaving}
                              onInput={(e) => {
                                setTimeAnchorInput((e.target as HTMLInputElement).value);
                                if (timeMarkError) setTimeMarkError(null);
                              }}
                            />
                          </label>
                        </div>

                        {timeMarkError && (
                          <div class="mg-time-mark-error">{timeMarkError}</div>
                        )}

                        <div class="mg-time-mark-actions">
                          <button
                            type="submit"
                            class="mg-btn mg-btn--xs mg-btn--primary"
                            disabled={timeMarkSaving}
                          >
                            {timeMarkSaving ? '保存中…' : '保存'}
                          </button>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs"
                            disabled={timeMarkSaving}
                            onClick={() => handleClearTimeMark(item)}
                          >
                            清空标桩
                          </button>
                          {item.timeMarkOverridden && (
                            <button
                              type="button"
                              class="mg-btn mg-btn--xs"
                              disabled={timeMarkSaving}
                              onClick={() => handleResetTimeMark(item)}
                            >
                              恢复默认
                            </button>
                          )}
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--ghost"
                            disabled={timeMarkSaving}
                            onClick={() => {
                              resetTimeMarkEditor();
                            }}
                          >
                            取消
                          </button>
                        </div>
                      </form>
                    )}
                  </div>

                  <div class="mg-floor-actions">
                    {canEditTimeMark && (
                      <button
                        type="button"
                        class={`mg-btn mg-btn--sm${isEditingTimeMark ? ' mg-btn--xray' : ''}`}
                        disabled={isBusy}
                        aria-expanded={isEditingTimeMark}
                        title={item.timeMark ? '微调本楼时间标桩' : '设置本楼时间跳转标桩'}
                        onClick={() => toggleTimeMarkEditor(item)}
                      >
                        <Clock size={13} />
                        标桩
                      </button>
                    )}
                    {item.status === 'stale_edit' && item.canKeepAsIs && (
                      <button
                        type="button"
                        class="mg-btn mg-btn--sm"
                        disabled={isBusy || batchRunning || batchKeeping || keepingFloorId !== null}
                        title="忽略本次正文小改，保留原有记忆并联动恢复受波及的下游楼层"
                        onClick={() => handleKeepFloorAsIs(item.floorId)}
                      >
                        {keepingFloorId === item.floorId ? (
                          <Loader2 size={13} class="mg-spin" />
                        ) : (
                          <Check size={13} />
                        )}
                        {keepingFloorId === item.floorId ? '处理中…' : '保持不变'}
                      </button>
                    )}
                    <button
                      type="button"
                      class={userAutoMerged ? 'mg-btn mg-btn--sm mg-btn--ghost' : 'mg-btn mg-btn--sm'}
                      disabled={isBusy || floor0Excluded || batchKeeping || keepingFloorId === item.floorId}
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

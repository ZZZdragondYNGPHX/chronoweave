import type { FloorClockInfo, FloorDelta, FloorTimeMark, ProjectedGraph, ProjectedTimeline, TimeSlot } from '../types/graph';
import { isFloorDeltaValid } from './ledger';

export const TIME_SLOTS: readonly TimeSlot[] = ['晨', '午', '暮', '夜'];

function dayIncrement(days: unknown) {
  return typeof days === 'string' && /^\d+$/.test(days.trim()) ? Number(days) : days;
}

export function normalizeFloorTimeMark(raw: unknown, context?: { targetDayKey?: string; currentAnchor?: string; currentAnchorLabel?: string; dropRedundantLabel?: boolean }): FloorTimeMark | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const mark: FloorTimeMark = {};
  if (TIME_SLOTS.includes(value.slot as TimeSlot)) mark.slot = value.slot as TimeSlot;
  if (typeof value.jump === 'string' && value.jump.trim()) mark.jump = value.jump.trim();
  if (typeof value.anchor === 'string') {
    const rawAnchor = value.anchor.trim();
    let mismatchedPrefix = false;
    const anchor = rawAnchor.replace(/^(?:(?:P\d+\s*·\s*)?D\d+\s*=\s*)+/, prefixes => {
      mismatchedPrefix = !!context?.targetDayKey && prefixes.split('=').slice(0, -1).some(prefix => prefix.replace(/\s/g, '') !== context.targetDayKey);
      return '';
    }).trim();
    if (anchor && !(context?.currentAnchor && rawAnchor === context.currentAnchor) && !mismatchedPrefix && !(context?.dropRedundantLabel && context.currentAnchorLabel && anchor === context.currentAnchorLabel)) mark.anchor = anchor;
  }
  const days = dayIncrement(value.days);
  if (!mark.jump && typeof days === 'number' && Number.isSafeInteger(days) && days >= 1) mark.days = days;
  return Object.keys(mark).length ? mark : undefined;
}

export function parseFloorTimeMark(raw: unknown, timeline?: ProjectedTimeline): FloorTimeMark | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw) || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) throw new Error('抽取 timeMark 必须是普通对象');
  const value = raw as Record<string, unknown>;
  const days = dayIncrement(value.days);
  if (days != null && !(typeof days === 'number' && Number.isSafeInteger(days) && days >= 0)) throw new Error('抽取 timeMark.days 必须为非负整数');
  if (value.slot != null && !(typeof value.slot === 'string' && !value.slot.trim()) && !TIME_SLOTS.includes(value.slot as TimeSlot)) throw new Error('抽取 timeMark.slot 必须为晨、午、暮或夜');
  for (const key of ['jump', 'anchor']) if (value[key] != null && typeof value[key] !== 'string') throw new Error(`抽取 timeMark.${key} 必须为字符串`);
  if (!timeline) return normalizeFloorTimeMark(value);
  const clock = timeline.active ? timeline.currentClock?.match(/^(?:P(\d+)·)?D(\d+)/) : undefined;
  const phase = Number(clock?.[1] ?? 1), day = Number(clock?.[2] ?? 1);
  const jump = typeof value.jump === 'string' && value.jump.trim();
  const targetDayKey = jump ? formatClock(phase + 1, 1) : formatClock(phase, day + (typeof days === 'number' ? days : 0));
  return normalizeFloorTimeMark(value, { targetDayKey, currentAnchor: timeline.currentAnchor, currentAnchorLabel: timeline.currentAnchorLabel, dropRedundantLabel: true });
}

export function formatClock(phase: number, day: number, slot?: TimeSlot): string {
  return `${phase > 1 ? `P${phase}·` : ''}D${day}${slot ? `·${slot}` : ''}`;
}

export function replayTimeline(
  activeFloorSwipes: ProjectedGraph['activeFloorSwipes'],
  deltaByPath: ReadonlyMap<string, Pick<FloorDelta, 'status' | 'proseHash' | 'timeMark'>>,
  blockedFloors: ReadonlySet<number>,
  entityOnlyFloors: ReadonlySet<number> = new Set(),
  manualMarks: Record<string, FloorTimeMark | null> = {},
): ProjectedTimeline {
  const timeline: ProjectedTimeline = { active: false, floorClocks: new Map(), milestones: [] };
  const preActiveFloors: Array<{ floorId: number; overridden: boolean }> = [];
  let phase = 1, day = 1, slot: TimeSlot | undefined;
  for (const { floorId, swipeId } of [...activeFloorSwipes].sort((a, b) => a.floorId - b.floorId)) {
    const key = `${floorId}:${swipeId}`, delta = deltaByPath.get(key);
    if (!isFloorDeltaValid(delta) || blockedFloors.has(floorId) || entityOnlyFloors.has(floorId)) continue;
    const overridden = Object.hasOwn(manualMarks, key);
    const rawMark = overridden ? manualMarks[key] : delta.timeMark;
    const movement = normalizeFloorTimeMark(rawMark);
    const nextPhase = movement?.jump ? phase + 1 : phase;
    const nextDay = movement?.jump ? 1 : day + (movement?.days ?? 0);
    const targetDayKey = formatClock(nextPhase, nextDay);
    const mark = normalizeFloorTimeMark(rawMark, { targetDayKey, currentAnchor: timeline.currentAnchor, ...(!overridden ? { currentAnchorLabel: timeline.currentAnchorLabel, dropRedundantLabel: true } : {}) });
    if (!timeline.active && !mark) { preActiveFloors.push({ floorId, overridden }); continue; }
    const prevLabel = formatClock(phase, day, slot);
    const first = !timeline.active;
    if (first) {
      timeline.active = true;
      for (const pending of preActiveFloors) timeline.floorClocks.set(pending.floorId, { ...pending, phase: 1, day: 1, label: 'D1' });
    }
    if (mark?.jump) { phase += 1; day = 1; slot = mark.slot; }
    else if (mark?.days) { day += mark.days; slot = mark.slot; }
    else if (mark?.slot) slot = mark.slot;
    const label = formatClock(phase, day, slot);
    const spanLabel = mark?.jump ? `${prevLabel}→${label}(${mark.jump})` : mark && label !== prevLabel && (!first || mark.days) ? `${prevLabel}→${label}` : undefined;
    if (mark?.anchor) {
      timeline.currentAnchor = `${formatClock(phase, day)}=${mark.anchor}`;
      timeline.currentAnchorLabel = mark.anchor;
    }
    const clock: FloorClockInfo = { floorId, phase, day, ...(slot ? { slot } : {}), label, ...(spanLabel ? { spanLabel } : {}), ...(mark?.anchor ? { anchor: mark.anchor } : {}), ...(mark ? { mark } : {}), overridden };
    timeline.floorClocks.set(floorId, clock);
    if (mark) timeline.milestones.push(clock);
  }
  if (timeline.active) timeline.currentClock = formatClock(phase, day, slot);
  return timeline;
}

export function formatFloorRangeTimeSpan(timeline: ProjectedTimeline | undefined, floorStart: number, floorEnd: number): string | undefined {
  if (!timeline?.active) return undefined;
  const clocks = [...timeline.floorClocks.values()].filter(clock => clock.floorId >= floorStart && clock.floorId <= floorEnd).sort((a, b) => a.floorId - b.floorId);
  if (!clocks.length) return undefined;
  const start = clocks[0].spanLabel ? clocks[0].spanLabel.split('→')[0] : clocks[0].label;
  const end = clocks.at(-1)!.label;
  return start === end ? start : `${start} ~ ${end}`;
}

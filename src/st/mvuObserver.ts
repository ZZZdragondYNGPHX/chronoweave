import { canonicalJson, hashJson } from '../core/hash';
import { devLogger, type DevLogger } from '../core/devLogger';
import type { ChatMessage } from './hostBridge';

interface MvuApi {
  getMvuData?: (options: { type: 'message'; message_id: number }) => unknown | Promise<unknown>;
}
export interface MvuSnapshot { detected: boolean; valid: boolean; value: Record<string, unknown> | null; hash: string; warning?: string; warningLogged?: boolean }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isEmptyRecord = (value: unknown): boolean => record(value) && !Object.keys(value).length;
const MVU_SHELL_KEYS = new Set(['display_data', 'delta_data', 'initialized_lorebooks', 'schema']);
function isEmptyMvuContainer(value: unknown): boolean {
  if (value == null || isEmptyRecord(value)) return true;
  if (!record(value)) return false;
  if ('stat_data' in value) return value.stat_data == null || isEmptyRecord(value.stat_data);
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(key => MVU_SHELL_KEYS.has(key));
}
export async function readMvuSnapshot(floorId: number, message: ChatMessage, logger: DevLogger = devLogger): Promise<MvuSnapshot> {
  const mvu = (globalThis as typeof globalThis & { Mvu?: MvuApi }).Mvu;
  try {
    let value: unknown;
    let warning: string | undefined;
    try {
      value = await mvu?.getMvuData?.({ type: 'message', message_id: floorId });
    } catch (error) {
      warning = `MVU 读取失败: ${String(error)}`;
      logger.log('warn', 'mvu', 'MVU 快照读取失败', { floorId, error });
    }
    if (isEmptyMvuContainer(value)) {
      const msgValue = Array.isArray(message.variables) ? message.variables[message.swipe_id ?? 0] : message.variables;
      if (isEmptyMvuContainer(msgValue) || !record(msgValue) || !('stat_data' in msgValue)) {
        return { detected: !!warning, valid: false, value: null, hash: hashJson(null), ...(warning && { warning, warningLogged: true }) };
      }
      value = msgValue;
    }
    if (record(value) && 'stat_data' in value) value = value.stat_data;
    if (!record(value) || !Object.keys(value).length) return { detected: true, valid: false, value: null, hash: hashJson(null), warning: 'MVU 数据格式无效' };
    const snapshot = structuredClone(value);
    return { detected: true, valid: true, value: snapshot, hash: hashJson(snapshot) };
  } catch (error) { logger.log('warn', 'mvu', 'MVU 快照读取失败', { floorId, error }); return { detected: true, valid: false, value: null, hash: hashJson(null), warning: `MVU 读取失败: ${String(error)}`, warningLogged: true }; }
}
export async function findPreviousValidMvuSnapshot(chat: ReadonlyArray<ChatMessage | undefined>, floorId: number, logger: DevLogger = devLogger, shouldContinue?: () => boolean): Promise<MvuSnapshot | null> {
  const seen = new Map<number, { message: ChatMessage | undefined; swipeId: number }>();
  let rescans = 0;
  const nearestChangedFloor = (fromFloorId: number): number | null => {
    for (let index = floorId - 1; index >= fromFloorId; index--) {
      const recorded = seen.get(index);
      if (recorded && (chat[index] !== recorded.message || (chat[index]?.swipe_id ?? 0) !== recorded.swipeId)) return index;
    }
    return null;
  };
  for (let previousFloorId = floorId - 1; previousFloorId >= 0; previousFloorId--) {
    if (shouldContinue?.() === false) return null;
    const message = chat[previousFloorId];
    seen.set(previousFloorId, { message, swipeId: message?.swipe_id ?? 0 });
    const snapshot = message ? await readMvuSnapshot(previousFloorId, message, logger) : null;
    if (shouldContinue?.() === false) return null;
    const changed = nearestChangedFloor(previousFloorId);
    if (changed !== null) {
      if (++rescans > 3) return null;
      previousFloorId = changed + 1;
      continue;
    }
    if (snapshot?.valid) return snapshot;
  }
  return null;
}
export function diffMvu(before: unknown, after: unknown, deep = true): string {
  const changes: string[] = [];
  const walk = (left: unknown, right: unknown, path: string) => {
    if (left === right || (left !== undefined && right !== undefined && canonicalJson(left) === canonicalJson(right))) return;
    if (deep && ((record(left) && record(right)) || (Array.isArray(left) && Array.isArray(right)))) {
      for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) walk((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
    } else changes.push(`${path || '$'}: ${left === undefined ? '(absent)' : canonicalJson(left)} -> ${right === undefined ? '(absent)' : canonicalJson(right)}`);
  };
  walk(before, after, '');
  return changes.join('\n');
}

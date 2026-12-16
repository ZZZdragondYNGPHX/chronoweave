import type { RetrievalCuesV1 } from '../../types/graph';
import { devLogger, type DevLogger } from '../devLogger';

const MAX_CUE_ITEMS = 5;
const MAX_CUE_ITEM_CHARS = 32;
const MAX_CONTEXT_HINT_CHARS = 80;
const CUE_LIST_FIELDS = ['concepts', 'searchAliases', 'implicitCues'] as const;
const ALLOWED_CUE_KEYS = new Set<string>(['version', 'concepts', 'searchAliases', 'implicitCues', 'contextHint']);

export function sanitizeRetrievalCues(
  raw: unknown,
  logger: DevLogger = devLogger,
  meta: { floorId?: number; eventId?: string } = {},
): RetrievalCuesV1 | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    logger.log('warn', 'extract', '丢弃非法 retrievalCues 结构', {
      ...meta,
      actualType: raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw,
    });
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== undefined && record.version !== 1) {
    logger.log('warn', 'extract', '丢弃不支持版本的 retrievalCues', { ...meta, version: record.version });
    return undefined;
  }
  const unknownKeys = Object.keys(record).filter(key => !ALLOWED_CUE_KEYS.has(key));
  if (unknownKeys.length > 0) {
    logger.log('warn', 'extract', '丢弃 retrievalCues 未知字段', { ...meta, unknownKeys });
  }
  const cleaned: RetrievalCuesV1 = { version: 1 };
  let hasContent = false;
  for (const field of CUE_LIST_FIELDS) {
    const entry = record[field];
    if (entry === undefined) continue;
    if (!Array.isArray(entry)) {
      logger.log('warn', 'extract', '丢弃非法的 retrievalCues 列表字段', { ...meta, field });
      continue;
    }
    const items: string[] = [];
    const seen = new Set<string>();
    let invalidItems = 0;
    for (const item of entry) {
      if (typeof item !== 'string') {
        invalidItems++;
        continue;
      }
      const compact = item.trim().replace(/\s+/g, ' ');
      if (!compact) continue;
      const clipped = Array.from(compact).slice(0, MAX_CUE_ITEM_CHARS).join('').trim();
      if (!clipped) continue;
      const dedupeKey = clipped.normalize('NFKC').toLocaleLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      items.push(clipped);
      if (items.length >= MAX_CUE_ITEMS) break;
    }
    if (invalidItems > 0) {
      logger.log('warn', 'extract', '丢弃 retrievalCues 中的非字符串线索', { ...meta, field, invalidItems });
    }
    if (items.length > 0) {
      cleaned[field] = items;
      hasContent = true;
    }
  }
  if (record.contextHint !== undefined) {
    if (typeof record.contextHint !== 'string') {
      logger.log('warn', 'extract', '丢弃非法的 retrievalCues.contextHint', { ...meta });
    } else {
      const compact = record.contextHint.trim().replace(/\s+/g, ' ');
      const clipped = Array.from(compact).slice(0, MAX_CONTEXT_HINT_CHARS).join('').trim();
      if (clipped) {
        cleaned.contextHint = clipped;
        hasContent = true;
      }
    }
  }
  return hasContent ? cleaned : undefined;
}

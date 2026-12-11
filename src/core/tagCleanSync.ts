import { DEFAULT_TAG_RULES, type TagCleanRule } from '../types/settings';

export const TAG_CLEAN_BRIDGE_KEY = '__ST_TAG_CLEAN_BRIDGE__';

export interface SharedTagCleanRule {
  id: string;
  name: string;
  enabled: boolean;
  builtin?: boolean;
  mode: 'tag_name' | 'custom_regex';
  tagName?: string;
  pattern?: string;
  flags?: string;
  action: 'drop_block' | 'unwrap_keep' | 'extract_channel';
  channelName?: string;
  replaceWith?: string;
  order: number;
}

export interface TagCleanSyncPayload {
  version: 1;
  source: 'inkframe' | 'chronoweave';
  updatedAt: number;
  stripInvisibleChars: boolean;
  rules: SharedTagCleanRule[];
}

export interface TagCleanBridgePlugin {
  id: 'inkframe' | 'chronoweave';
  displayName: string;
  exportRules(): TagCleanSyncPayload;
  importRules(payload: TagCleanSyncPayload): Promise<{ count: number }> | { count: number };
}

type TagCleanBridge = Partial<Record<TagCleanBridgePlugin['id'], TagCleanBridgePlugin>>;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function getTagCleanBridge(create = false): TagCleanBridge | undefined {
  const root = globalThis as Record<string, unknown>;
  const bridge = root[TAG_CLEAN_BRIDGE_KEY];
  if (isRecord(bridge)) return bridge as TagCleanBridge;
  if (!create) return undefined;
  return root[TAG_CLEAN_BRIDGE_KEY] = {};
}

export function toSharedTagCleanRules(rules: TagCleanRule[]): SharedTagCleanRule[] {
  return normalizeSharedRules(rules.map(({ builtIn, ...rule }) => ({
    ...rule,
    ...(builtIn === undefined ? {} : { builtin: builtIn }),
  }))).map(({ builtIn, ...rule }) => ({
    ...rule,
    ...(builtIn === undefined ? {} : { builtin: builtIn }),
  }));
}

function normalizeSharedRules(shared: SharedTagCleanRule[]): TagCleanRule[] {
  if (!Array.isArray(shared)) return [];
  const ids = new Set<string>();
  const result: TagCleanRule[] = [];
  for (const value of shared) {
    if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim() || ids.has(value.id)
      || typeof value.name !== 'string' || !value.name.trim() || typeof value.enabled !== 'boolean'
      || !['tag_name', 'custom_regex'].includes(String(value.mode))
      || !['drop_block', 'unwrap_keep', 'extract_channel'].includes(String(value.action))
      || value.order !== undefined && (typeof value.order !== 'number' || !Number.isFinite(value.order))) continue;
    if (['tagName', 'pattern', 'flags', 'channelName', 'replaceWith'].some(key => value[key] !== undefined && typeof value[key] !== 'string')) continue;
    const trimmedTagName = typeof value.tagName === 'string' ? value.tagName.trim() : undefined;
    if (value.mode === 'tag_name' && (!trimmedTagName || !/^[^\s<>/"'=]+$/.test(trimmedTagName))) continue;
    const builtIn = value.builtin ?? value.builtIn;
    if (builtIn !== undefined && typeof builtIn !== 'boolean') continue;
    if (value.mode === 'custom_regex') {
      if (typeof value.pattern !== 'string' || !value.pattern.trim()) continue;
      try { new RegExp(value.pattern, value.flags as string | undefined); } catch { continue; }
    }
    const rule: TagCleanRule = {
      id: value.id, name: value.name, enabled: value.enabled,
      mode: value.mode as TagCleanRule['mode'], action: value.action as TagCleanRule['action'],
      order: typeof value.order === 'number' ? value.order : (result.length + 1) * 10,
    };
    if (typeof builtIn === 'boolean') rule.builtIn = builtIn;
    if (trimmedTagName) rule.tagName = trimmedTagName;
    for (const key of ['pattern', 'flags', 'channelName', 'replaceWith'] as const) {
      if (typeof value[key] === 'string') rule[key] = value[key];
    }
    ids.add(rule.id);
    result.push(rule);
  }
  return result.sort((a, b) => a.order - b.order).map((rule, index) => ({ ...rule, order: (index + 1) * 10 }));
}

export function fromSharedTagCleanRules(shared: SharedTagCleanRule[], existingRules: TagCleanRule[] = []): TagCleanRule[] {
  const channelsById = new Map<string, TagCleanRule>();
  const channelsByTagName = new Map<string, TagCleanRule>();
  for (const rule of [...DEFAULT_TAG_RULES, ...existingRules]) {
    if (rule.action !== 'extract_channel') continue;
    channelsById.set(rule.id, rule);
    if (rule.mode === 'tag_name' && rule.tagName) channelsByTagName.set(rule.tagName.toLowerCase(), rule);
  }
  return normalizeSharedRules(shared).map(rule => {
    const channel = rule.action === 'drop_block'
      ? channelsById.get(rule.id) ?? (rule.mode === 'tag_name' ? channelsByTagName.get(rule.tagName!.toLowerCase()) : undefined)
      : undefined;
    return channel ? { ...rule, action: 'extract_channel', channelName: channel.channelName } : rule;
  });
}

export function detectInkframePeer(extensionSettings?: Record<string, unknown>): { available: boolean; mode: 'bridge' | 'settings' | 'none' } {
  const peer = getTagCleanBridge()?.inkframe;
  if (peer?.id === 'inkframe' && typeof peer.exportRules === 'function' && typeof peer.importRules === 'function') return { available: true, mode: 'bridge' };
  if (isRecord(extensionSettings?.inkframe)) return { available: true, mode: 'settings' };
  return { available: false, mode: 'none' };
}

export function readInkframeFallbackRules(extensionSettings?: Record<string, unknown>): TagCleanSyncPayload | null {
  const inkframe = extensionSettings?.inkframe;
  const cleaning = isRecord(inkframe) ? inkframe.textCleaning : undefined;
  if (!isRecord(cleaning) || !Array.isArray(cleaning.rules)) return null;
  return {
    version: 1, source: 'inkframe', updatedAt: Date.now(),
    stripInvisibleChars: cleaning.stripInvisibleChars !== false,
    rules: toSharedTagCleanRules(normalizeSharedRules(cleaning.rules)),
  };
}

export function writeInkframeFallbackRules(extensionSettings: Record<string, unknown>, payload: TagCleanSyncPayload): number {
  const inkframe = extensionSettings.inkframe;
  if (!isRecord(inkframe)) throw new Error('未检测到 Inkframe 标签清洗配置');
  const cleaning = isRecord(inkframe.textCleaning) ? inkframe.textCleaning : {};
  const rules = toSharedTagCleanRules(normalizeSharedRules(payload.rules)).map(({ channelName, ...rule }) => ({
    ...rule, action: rule.action === 'extract_channel' ? 'drop_block' : rule.action,
  }));
  inkframe.textCleaning = { ...cleaning, enabled: typeof cleaning.enabled === 'boolean' ? cleaning.enabled : true, presets: Array.isArray(cleaning.presets) ? cleaning.presets : [], stripInvisibleChars: payload.stripInvisibleChars, rules };
  return rules.length;
}

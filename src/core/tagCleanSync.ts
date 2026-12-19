import { devLogger } from './devLogger';
import { validateTagCleanPattern } from './tagCleaner';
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

const sceneWeaveIds = ['sceneweave', 'inkframe'] as const;

export type TagCleanExportScope = 'effective' | 'global' | 'character';

export interface TagCleanExportOptions {
  scope?: TagCleanExportScope;
  characterKey?: string;
}

export interface TagCleanBridgeScopes {
  activeCharacterKey: string | null;
  hasActiveOverride: boolean;
  globalCount: number;
  overrides: Array<{ key: string; count: number }>;
}

export interface TagCleanSyncPayload {
  version: 1;
  source: typeof sceneWeaveIds[number] | 'chronoweave' | 'veriweave';
  scope?: 'global' | 'character';
  characterKey?: string;
  updatedAt: number;
  stripInvisibleChars: boolean;
  rules: SharedTagCleanRule[];
}

export interface TagCleanBridgePlugin {
  id: TagCleanSyncPayload['source'];
  displayName: string;
  exportRules(options?: TagCleanExportOptions | 'global' | 'character'): TagCleanSyncPayload;
  listScopes?(): TagCleanBridgeScopes;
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
      const validation = validateTagCleanPattern(value.pattern ?? '', value.flags);
      if (!validation.ok) {
        devLogger.log('warn', 'runtime', '跳过标签清理规则 ' + value.name + '：' + validation.reason);
        continue;
      }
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

export function isTagCleanSyncSource(source: unknown): source is TagCleanSyncPayload['source'] {
  return source === 'chronoweave' || source === 'veriweave' || sceneWeaveIds.some(id => id === source);
}

function getSceneWeaveBridgePeer(): TagCleanBridgePlugin | undefined {
  const bridge = getTagCleanBridge();
  for (const id of sceneWeaveIds) {
    const peer = bridge?.[id];
    if (peer && sceneWeaveIds.some(value => value === peer.id)
      && typeof peer.exportRules === 'function' && typeof peer.importRules === 'function') return peer;
  }
}

function getSceneWeaveSettings(extensionSettings?: Record<string, unknown>) {
  for (const source of sceneWeaveIds) {
    const settings = extensionSettings?.[source];
    if (isRecord(settings)) return { source, settings };
  }
}

export function resolveSceneWeavePeer(extensionSettings?: Record<string, unknown>) {
  const peer = getSceneWeaveBridgePeer();
  if (peer) return { mode: 'bridge', peer } as const;
  return { mode: getSceneWeaveSettings(extensionSettings) ? 'settings' : 'none' } as const;
}

export function detectInkframePeer(extensionSettings?: Record<string, unknown>): { available: boolean; mode: 'bridge' | 'settings' | 'none' } {
  const { mode } = resolveSceneWeavePeer(extensionSettings);
  return { available: mode !== 'none', mode };
}

export function readInkframeFallbackRules(extensionSettings?: Record<string, unknown>): TagCleanSyncPayload | null {
  const target = getSceneWeaveSettings(extensionSettings);
  if (!target) return null;
  const cleaning = target.settings.textCleaning;
  if (!isRecord(cleaning) || !Array.isArray(cleaning.rules)) return null;
  return {
    version: 1, source: target.source, updatedAt: Date.now(),
    stripInvisibleChars: cleaning.stripInvisibleChars !== false,
    rules: toSharedTagCleanRules(normalizeSharedRules(cleaning.rules)),
  };
}

export function writeInkframeFallbackRules(extensionSettings: Record<string, unknown>, payload: TagCleanSyncPayload): number {
  const target = getSceneWeaveSettings(extensionSettings);
  if (!target) throw new Error('未检测到 SceneWeave 标签清洗配置');
  const { settings } = target;
  const cleaning = isRecord(settings.textCleaning) ? settings.textCleaning : {};
  const rules = toSharedTagCleanRules(normalizeSharedRules(payload.rules)).map(({ channelName, ...rule }) => ({
    ...rule, action: rule.action === 'extract_channel' ? 'drop_block' : rule.action,
  }));
  settings.textCleaning = { ...cleaning, enabled: typeof cleaning.enabled === 'boolean' ? cleaning.enabled : true, presets: Array.isArray(cleaning.presets) ? cleaning.presets : [], stripInvisibleChars: payload.stripInvisibleChars, rules };
  return rules.length;
}

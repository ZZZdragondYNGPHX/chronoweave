import type { MemoGraphSettings } from '../types/settings';
import { LEGACY_MANAGED_TRUNCATION_REGEX_ID, MANAGED_TRUNCATION_REGEX_ID } from '../types/settings';
import type { TruncationPlan } from '../types/recall';
import type { ChatMessage } from './hostBridge';
import { devLogger, type DevLogger } from '../core/devLogger';

type CoreMessage = Partial<ChatMessage>;
export const isCoreMessage = (message: CoreMessage): boolean => !message.is_system || Array.isArray(message.extra?.tool_invocations);

const participates = (message: CoreMessage, toolsSupported: boolean): boolean => !message.is_system || toolsSupported && isCoreMessage(message);

export function mapInterceptorFloors(chatCopy: ReadonlyArray<CoreMessage>, fullChat: ReadonlyArray<CoreMessage>, toolsSupported = true): number[] {
  const visible = fullChat.flatMap((message, id) => participates(message, toolsSupported) ? [id] : []);
  let cursor = 0;
  return chatCopy.map(message => {
    if (!participates(message, toolsSupported)) return -1;
    if (typeof message.index === 'number') return visible[message.index] ?? -1;
    const exact = fullChat.findIndex((original, id) => id >= cursor && participates(original, toolsSupported) && (original === message || JSON.stringify(original) === JSON.stringify(message)));
    const floorId = exact >= 0 ? exact : visible.find(id => id >= cursor) ?? -1;
    if (floorId >= 0) cursor = floorId + 1;
    return floorId;
  });
}

export interface TruncationOptions { generationType?: string; regexActive?: boolean; toolsSupported?: boolean; chatCopy?: ReadonlyArray<CoreMessage> }
export function computeTruncationPlan(chat: ReadonlyArray<CoreMessage>, settings: MemoGraphSettings, options: TruncationOptions = {}): TruncationPlan {
  const toolsSupported = options.toolsSupported !== false;
  const visibleIds = chat.flatMap((message, id) => participates(message, toolsSupported) ? [id] : []);
  const hiddenFloorIds = chat.flatMap((message, id) => participates(message, toolsSupported) ? [] : [id]);
  const lastId = visibleIds.at(-1);
  const copyMissingLast = options.chatCopy && options.chatCopy.filter(message => participates(message, toolsSupported)).length === visibleIds.length - 1 && !mapInterceptorFloors(options.chatCopy, chat, toolsSupported).includes(lastId ?? -1);
  const excluded = options.generationType === 'swipe' || (options.generationType === 'regenerate' && lastId !== undefined && !chat[lastId].is_user && copyMissingLast) ? visibleIds.pop() : undefined;
  return truncationWindow(chat.length, visibleIds, hiddenFloorIds, settings, options, excluded);
}

export function truncationPlanThrough(plan: TruncationPlan, settings: MemoGraphSettings, end?: number, regexActive?: boolean): TruncationPlan {
  if (end === undefined) return plan;
  const total = Math.min(end + 1, plan.totalFloors);
  const hidden = new Set(plan.hiddenFloorIds.filter(id => id < total));
  const visibleIds = [];
  for (let id = 0; id < total; id++) if (!hidden.has(id)) visibleIds.push(id);
  return truncationWindow(total, visibleIds, [...hidden], settings, { regexActive });
}

function truncationWindow(totalFloors: number, visibleIds: number[], hiddenFloorIds: number[], settings: MemoGraphSettings,
  options: TruncationOptions = {}, excluded?: number): TruncationPlan {
  const keep = Math.max(0, Math.floor(settings.truncation.keepRecentFloors));
  const truncate = settings.enabled && settings.truncation.mode !== 'disabled' && (settings.truncation.mode !== 'regex' || options.regexActive !== false);
  const offset = settings.truncation.mode === 'regex' && options.generationType === 'continue' ? 1 : 0;
  const alwaysKeptFloor0 = truncate && settings.truncation.alwaysKeepFloor0 && visibleIds[0] === 0;
  const sentFloorIds = truncate ? visibleIds.filter((id, index) => (id === 0 && alwaysKeptFloor0) || visibleIds.length - index - 1 - offset < keep) : [...visibleIds];
  const sent = new Set(sentFloorIds);
  const truncatedFloorIds = [];
  for (let id = 0; id < totalFloors; id++) if (!sent.has(id) && id !== excluded) truncatedFloorIds.push(id);
  const windowIds = sentFloorIds.filter(id => id !== 0 || !alwaysKeptFloor0);
  const boundary = windowIds.length ? Math.min(...windowIds) : Infinity;
  const bridgeMax = Math.max(0, Math.floor(settings.budget.bridgeMaxFloors));
  const bridgeFloorIds = bridgeMax <= 0 ? [] : truncatedFloorIds.filter(id => id < boundary).slice(-bridgeMax);
  return { totalFloors, sentFloorIds, truncatedFloorIds, hiddenFloorIds, alwaysKeptFloor0, bridgeFloorIds, farTruncatedFloorIds: truncatedFloorIds.filter(id => !bridgeFloorIds.includes(id)) };
}
export function hasActiveLegacyTruncationRegex(host: { extensionSettings: Record<string, unknown> }): boolean {
  const disabled = host.extensionSettings.disabledExtensions;
  if (Array.isArray(disabled) && disabled.includes('regex')) return false;
  const scripts = host.extensionSettings.regex;
  return Array.isArray(scripts) && scripts.some(rule => rule?.id === LEGACY_MANAGED_TRUNCATION_REGEX_ID && !rule.disabled);
}

export function syncManagedTruncationRegex(host: { extensionSettings: Record<string, unknown>; saveSettings?: () => void }, settings: MemoGraphSettings, chat: number | ReadonlyArray<CoreMessage>, options: { generationType?: string; enable?: boolean; toolsSupported?: boolean; logger?: DevLogger } = {}): void {
  const toolsSupported = options.toolsSupported !== false;
  const list = host.extensionSettings.regex;
  if (list !== undefined && !Array.isArray(list)) throw new Error('宿主 extension_settings.regex 格式无效');
  const scripts = (list ?? []) as Array<Record<string, unknown>>;
  const previous = scripts.find(script => script?.id === MANAGED_TRUNCATION_REGEX_ID);
  const keep = Math.max(0, Math.floor(settings.truncation.keepRecentFloors));
  let length = typeof chat === 'number' ? chat : chat.filter(message => participates(message, toolsSupported)).length;
  if (options.generationType === 'swipe' || (options.generationType === 'regenerate' && typeof chat !== 'number' && !!chat.at(-1) && !chat.at(-1)!.is_user && participates(chat.at(-1)!, toolsSupported))) length--;
  const offset = options.generationType === 'continue' ? 1 : 0;
  const preserveOpening = settings.truncation.alwaysKeepFloor0 && (typeof chat === 'number' || (!!chat[0] && participates(chat[0], toolsSupported)));
  const disabled = !settings.enabled || settings.truncation.mode !== 'regex' || (!options.enable && previous?.disabled === true);
  // -1 is ignored by ST's maxDepth check, so disable an empty range explicitly.
  const maxDepth = preserveOpening && length - 1 - offset >= keep ? length - 2 - offset : null;
  const rule = { id: MANAGED_TRUNCATION_REGEX_ID, scriptName: '[ChronoWeave] 远楼层隐藏不发送截断', placement: [1, 2], promptOnly: true, markdownOnly: false, findRegex: '/.*/s', replaceString: '', trimStrings: [], substituteRegex: 0, runOnEdit: true, minDepth: maxDepth !== null && maxDepth < 0 ? Number.MAX_SAFE_INTEGER : keep, maxDepth, disabled };
  (options.logger ?? devLogger).log('debug', 'truncator', '同步受管正则', { minDepth: rule.minDepth, maxDepth, disabled, generationType: options.generationType, coreLength: length, toolsSupported, hostRegexDisabled: Array.isArray(host.extensionSettings.disabledExtensions) && host.extensionSettings.disabledExtensions.includes('regex') });
  if (previous && Object.entries(rule).every(([key, value]) => JSON.stringify(previous[key]) === JSON.stringify(value))) return;
  if (previous) Object.assign(previous, rule); else scripts.push(rule);
  host.extensionSettings.regex = scripts;
  host.saveSettings?.();
}
export function disableManagedTruncationRegex(host: { extensionSettings: Record<string, unknown>; saveSettings?: () => void }): void {
  const scripts = host.extensionSettings.regex;
  let changed = false;
  if (Array.isArray(scripts)) for (const rule of scripts) {
    if (rule?.id === MANAGED_TRUNCATION_REGEX_ID && !rule.disabled) { rule.disabled = true; changed = true; }
  }
  if (changed) host.saveSettings?.();
}
export function removeManagedTruncationRegex(host: { extensionSettings: Record<string, unknown>; saveSettings?: () => void }): void {
  const scripts = host.extensionSettings.regex;
  if (Array.isArray(scripts) && scripts.some(script => script?.id === MANAGED_TRUNCATION_REGEX_ID)) { host.extensionSettings.regex = scripts.filter(script => script?.id !== MANAGED_TRUNCATION_REGEX_ID); host.saveSettings?.(); }
}
export function applyInterceptorTruncation<T extends CoreMessage>(chatCopy: T[], settings: MemoGraphSettings, fullChat: ReadonlyArray<CoreMessage> = chatCopy, plan: TruncationPlan | undefined = undefined, toolsSupported = true): T[] {
  if (!settings.enabled || settings.truncation.mode !== 'interceptor') return [...chatCopy];
  plan ??= computeTruncationPlan(fullChat, settings, { toolsSupported });
  const floorIds = mapInterceptorFloors(chatCopy, fullChat, toolsSupported);
  const sent = new Set(plan.sentFloorIds), used = new Set<number>();
  const result = chatCopy.filter((message, index) => {
    const floorId = floorIds[index];
    if (!participates(message, toolsSupported) || floorId < 0 || used.has(floorId) || !sent.has(floorId)) return false;
    used.add(floorId); return true;
  });
  if (plan.sentFloorIds.some(id => !used.has(id))) throw new Error('宿主消息副本与发送楼层计划不一致，已取消记忆注入');
  return result;
}

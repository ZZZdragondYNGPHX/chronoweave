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

export interface TruncationOptions {
  generationType?: string;
  regexActive?: boolean;
  toolsSupported?: boolean;
  chatCopy?: ReadonlyArray<CoreMessage>;
  extractedFloorIds?: ReadonlySet<number>;
  preserveUnextractedTail?: boolean;
  lockedKeepCount?: number;
  lockedPreserveOpening?: boolean;
  excludeTrailingRegenerate?: boolean;
  messageTokenCounter?: (message: CoreMessage, floorId: number) => number;
}

export function estimateProseTokens(text: string): number {
  let tenths = 0;
  for (const char of text) tenths += char.charCodeAt(0) < 128 ? 3 : /\p{Script=Han}/u.test(char) ? 8 : 12;
  return Math.ceil(tenths / 10);
}

export function coreChatLength(chat: readonly CoreMessage[], toolsSupported: boolean): number {
  return chat.reduce((count, message) => count + Number(participates(message, toolsSupported)), 0);
}

function resolveTruncationDecision(visibleIds: number[], settings: MemoGraphSettings, options: TruncationOptions,
  chat?: readonly CoreMessage[]) {
  const { alwaysKeepFloor0, archiveFloor0AfterInit, includeFloor0InGraph, keepRecentFloors, maxSentTokens } = settings.truncation;
  const { extractedFloorIds, generationType } = options;
  const length = visibleIds.length;
  const preserveOpening = options.lockedPreserveOpening ?? (alwaysKeepFloor0 && visibleIds[0] === 0
    && !(archiveFloor0AfterInit && includeFloor0InGraph && extractedFloorIds?.has(0) && length >= 3));
  // ST assigns depth -1 to the continued message.
  const offset = settings.truncation.mode === 'regex' && generationType === 'continue' ? 1 : 0;
  const maxKeep = Math.max(0, Math.floor(keepRecentFloors));
  let effectiveKeep = options.lockedKeepCount ?? maxKeep;
  if (options.lockedKeepCount === undefined && maxKeep > 0 && chat) {
    let minKeep = 1;
    if (options.preserveUnextractedTail) {
      let lastAiIdx = length - 1;
      while (lastAiIdx >= 0) {
        const msg = chat[visibleIds[lastAiIdx]];
        if (msg && !msg.is_user && !msg.is_system) break;
        lastAiIdx--;
      }
      if (lastAiIdx >= 0 && !extractedFloorIds?.has(visibleIds[lastAiIdx])) {
        minKeep = Math.min(Math.max(maxKeep, 6), length - lastAiIdx);
      }
      if (maxKeep >= 2) minKeep = Math.max(minKeep, Math.min(2, length));
    }
    effectiveKeep = Math.max(maxKeep, minKeep);
    if (maxSentTokens > 0) {
      let used = 0;
      for (let depth = -offset; depth < effectiveKeep && depth + offset < length; depth++) {
        const id = visibleIds[length - 1 - offset - depth];
        if (id === 0 && preserveOpening) break;
        used += options.messageTokenCounter?.(chat[id], id) ?? estimateProseTokens(chat[id].mes ?? '');
        if (depth >= minKeep && used > maxSentTokens) {
          effectiveKeep = depth;
          break;
        }
      }
    }
  }
  const maxDepth = preserveOpening && length - 1 - offset >= effectiveKeep ? length - 2 - offset : null;
  // ST ignores negative maxDepth, so an empty range needs an unreachable minDepth.
  const minDepth = maxDepth !== null && maxDepth < 0 ? Number.MAX_SAFE_INTEGER : effectiveKeep;
  return { effectiveKeep, preserveOpening, minDepth, maxDepth, offset };
}

function visibleFloors(chat: readonly CoreMessage[], options: TruncationOptions, beforeRegex = false) {
  const tools = options.toolsSupported !== false;
  const visibleIds: number[] = [], hiddenFloorIds: number[] = [];
  chat.forEach((message, id) => (participates(message, tools) ? visibleIds : hiddenFloorIds).push(id));
  const last = visibleIds.at(-1);
  const regenerate = options.generationType === 'regenerate' && last !== undefined && !chat[last].is_user
    && (options.chatCopy ? coreChatLength(options.chatCopy, tools) === visibleIds.length - 1
      && !mapInterceptorFloors(options.chatCopy, chat, tools).includes(last) : (beforeRegex || !!options.excludeTrailingRegenerate) && last === chat.length - 1);
  const excluded = options.generationType === 'swipe' || regenerate ? visibleIds.pop() : undefined;
  return { visibleIds, hiddenFloorIds, excluded };
}

export function computeTruncationPlan(chat: ReadonlyArray<CoreMessage>, settings: MemoGraphSettings, options: TruncationOptions = {}): TruncationPlan {
  const { visibleIds, hiddenFloorIds, excluded } = visibleFloors(chat, options);
  return truncationWindow(chat.length, visibleIds, hiddenFloorIds, settings, options, chat, excluded);
}

export function truncationPlanThrough(plan: TruncationPlan, settings: MemoGraphSettings, end?: number,
  options: boolean | (TruncationOptions & { chat?: ReadonlyArray<CoreMessage> }) = {}): TruncationPlan {
  if (end === undefined) return plan;
  if (typeof options === 'boolean') options = { regexActive: options };
  if (options.chat) return computeTruncationPlan(options.chat.slice(0, end + 1), settings, options);
  const total = Math.min(end + 1, plan.totalFloors);
  const hidden = new Set(plan.hiddenFloorIds.filter(id => id < total));
  const visibleIds = [];
  for (let id = 0; id < total; id++) if (!hidden.has(id)) visibleIds.push(id);
  const excluded = options.generationType === 'swipe' ? visibleIds.pop() : undefined;
  return truncationWindow(total, visibleIds, [...hidden], settings, options, undefined, excluded);
}

function truncationWindow(totalFloors: number, visibleIds: number[], hiddenFloorIds: number[], settings: MemoGraphSettings,
  options: TruncationOptions, chat?: readonly CoreMessage[], excluded?: number): TruncationPlan {
  const { effectiveKeep, preserveOpening, offset } = resolveTruncationDecision(visibleIds, settings, options, chat);
  const truncate = settings.enabled && settings.truncation.mode !== 'disabled' && (settings.truncation.mode !== 'regex' || options.regexActive !== false);
  const alwaysKeptFloor0 = truncate && preserveOpening;
  const sentFloorIds = truncate ? visibleIds.filter((id, index) => (id === 0 && alwaysKeptFloor0) || visibleIds.length - index - 1 - offset < effectiveKeep) : [...visibleIds];
  const sent = new Set(sentFloorIds);
  const truncatedFloorIds = [];
  for (let id = 0; id < totalFloors; id++) if (!sent.has(id) && id !== excluded) truncatedFloorIds.push(id);
  const boundary = sentFloorIds.find(id => id !== 0 || !alwaysKeptFloor0) ?? Infinity;
  const hiddenSet = new Set(hiddenFloorIds);
  const bridgeMax = Math.max(0, Math.floor(settings.budget.bridgeMaxFloors));
  const bridgeFloorIds = bridgeMax <= 0 ? [] : truncatedFloorIds.filter(id => id < boundary && !hiddenSet.has(id)).slice(-bridgeMax);
  return { totalFloors, sentFloorIds, truncatedFloorIds, hiddenFloorIds, alwaysKeptFloor0, bridgeFloorIds, farTruncatedFloorIds: truncatedFloorIds.filter(id => !bridgeFloorIds.includes(id)) };
}
export function hasActiveLegacyTruncationRegex(host: { extensionSettings: Record<string, unknown> }): boolean {
  const disabled = host.extensionSettings.disabledExtensions;
  if (Array.isArray(disabled) && disabled.includes('regex')) return false;
  const scripts = host.extensionSettings.regex;
  return Array.isArray(scripts) && scripts.some(rule => rule?.id === LEGACY_MANAGED_TRUNCATION_REGEX_ID && !rule.disabled);
}

export function syncManagedTruncationRegex(host: { extensionSettings: Record<string, unknown>; saveSettings?: () => void }, settings: MemoGraphSettings, chat: number | ReadonlyArray<CoreMessage>, options: TruncationOptions & { enable?: boolean; logger?: DevLogger } = {}) {
  const toolsSupported = options.toolsSupported !== false;
  const list = host.extensionSettings.regex;
  if (list !== undefined && !Array.isArray(list)) throw new Error('宿主 extension_settings.regex 格式无效');
  const scripts = (list ?? []) as Array<Record<string, unknown>>;
  const previous = scripts.find(script => script?.id === MANAGED_TRUNCATION_REGEX_ID);
  const visibleIds = typeof chat === 'number'
    ? Array.from({ length: chat - Number(options.generationType === 'swipe') }, (_, id) => id)
    : visibleFloors(chat, options, true).visibleIds;
  const { effectiveKeep, preserveOpening, minDepth, maxDepth } = resolveTruncationDecision(visibleIds, settings, options,
    typeof chat === 'number' ? undefined : chat);
  const disabled = !settings.enabled || settings.truncation.mode !== 'regex' || (!options.enable && previous?.disabled === true);
  const decision = { effectiveKeep, preserveOpening, minDepth, maxDepth, disabled };
  const rule = { id: MANAGED_TRUNCATION_REGEX_ID, scriptName: '[ChronoWeave] 远楼层隐藏不发送截断', placement: [1, 2], promptOnly: true, markdownOnly: false, findRegex: '/.*/s', replaceString: '', trimStrings: [], substituteRegex: 0, runOnEdit: true, minDepth, maxDepth, disabled };
  (options.logger ?? devLogger).log('debug', 'truncator', '同步受管正则', { minDepth: rule.minDepth, maxDepth, disabled, generationType: options.generationType, coreLength: visibleIds.length, toolsSupported, hostRegexDisabled: Array.isArray(host.extensionSettings.disabledExtensions) && host.extensionSettings.disabledExtensions.includes('regex') });
  if (previous && Object.entries(rule).every(([key, value]) => JSON.stringify(previous[key]) === JSON.stringify(value))) return decision;
  if (previous) Object.assign(previous, rule); else scripts.push(rule);
  host.extensionSettings.regex = scripts;
  host.saveSettings?.();
  return decision;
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
export function applyInterceptorTruncation<T extends CoreMessage>(chatCopy: T[], settings: MemoGraphSettings, fullChat: ReadonlyArray<CoreMessage> = chatCopy, plan: TruncationPlan | undefined = undefined, toolsSupported = true, mappedFloors?: readonly number[]): T[] {
  if (!settings.enabled || settings.truncation.mode !== 'interceptor') return [...chatCopy];
  plan ??= computeTruncationPlan(fullChat, settings, { toolsSupported });
  const floorIds = mappedFloors ?? mapInterceptorFloors(chatCopy, fullChat, toolsSupported);
  const truncated = new Set(plan.truncatedFloorIds);
  // An earlier interceptor may have already cropped the copy or inserted a new message.
  return chatCopy.filter((message, i) => participates(message, toolsSupported) && !truncated.has(floorIds[i]));
}

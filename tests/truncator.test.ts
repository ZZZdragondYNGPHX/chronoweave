import { describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, MANAGED_TRUNCATION_REGEX_ID } from '../src/types/settings';
import { computeTruncationPlan, syncManagedTruncationRegex, applyInterceptorTruncation } from '../src/st/truncator';
import type { ChatMessage } from '../src/st/hostBridge';
// Independent host fixture matching ST 1.19.1 script.js:4496 Array.isArray(x.extra?.tool_invocations).
const stCoreMessage = (message: Partial<ChatMessage>) => !message.is_system || Array.isArray(message.extra?.tool_invocations);
const chat = Array.from({ length: 10 }, (_, id) => ({ mes: `floor ${id}`, is_system: id === 3 }));
describe('truncation', () => {
  it('syncs prompt-only managed regex fields and floor-zero bounds', () => {
    const settings = createDefaultSettings(); settings.truncation.keepRecentFloors = 3;
    const unrelated = { id: 'other', findRegex: 'test' };
    const host = { extensionSettings: { regex: [unrelated] }, saveSettings: vi.fn() };
    syncManagedTruncationRegex(host, settings, 9);
    expect(host.extensionSettings.regex[1]).toMatchObject({ id: MANAGED_TRUNCATION_REGEX_ID, placement: [1, 2], promptOnly: true, markdownOnly: false, findRegex: '/.*/s', replaceString: '', minDepth: 3, maxDepth: 7, disabled: false });
    syncManagedTruncationRegex(host, settings, 9);
    expect(host.saveSettings).toHaveBeenCalledTimes(1);
    settings.truncation.alwaysKeepFloor0 = false;
    syncManagedTruncationRegex(host, settings, 9);
    expect(host.extensionSettings.regex[1]).toMatchObject({ maxDepth: null });
    settings.truncation.alwaysKeepFloor0 = true;
    syncManagedTruncationRegex(host, settings, 3);
    expect(host.extensionSettings.regex[1]).toMatchObject({ maxDepth: null });
    settings.truncation.mode = 'interceptor'; syncManagedTruncationRegex(host, settings, 9);
    expect(host.extensionSettings.regex[1]).toMatchObject({ disabled: true });
    expect(unrelated).toEqual({ id: 'other', findRegex: 'test' });
  });
  it('unifies manual hiding with non-destructive interceptor trimming', () => {
    const settings = createDefaultSettings(); settings.truncation.mode = 'interceptor'; settings.truncation.keepRecentFloors = 3;
    const plan = computeTruncationPlan(chat, settings);
    expect(plan.sentFloorIds).toEqual([0, 7, 8, 9]);
    expect(plan.truncatedFloorIds).toEqual([1, 2, 3, 4, 5, 6]);
    expect(plan.hiddenFloorIds).toEqual([3]);
    expect(applyInterceptorTruncation(chat, settings).map(message => message.mes)).toEqual(['floor 0', 'floor 7', 'floor 8', 'floor 9']);
    expect(chat).toHaveLength(10);
    settings.enabled = false;
    expect(computeTruncationPlan(chat, settings).truncatedFloorIds).toEqual([3]);
  });
  it('handles zero keep depth, empty chat and a manually hidden floor zero', () => {
    const settings = createDefaultSettings(); settings.truncation.keepRecentFloors = 0;
    expect(computeTruncationPlan(chat, settings).sentFloorIds).toEqual([0]);
    expect(computeTruncationPlan([{ is_system: true }, {}], settings).sentFloorIds).toEqual([]);
    expect(computeTruncationPlan([], settings).totalFloors).toBe(0);
  });
});

it('models hidden opening, swipe/regenerate exclusion, continue regex depth and zero bridge exactly', () => {
  const settings = createDefaultSettings(); settings.truncation.keepRecentFloors = 2; settings.budget.bridgeMaxFloors = 0;
  const history = Array.from({ length: 7 }, (_, floor) => ({ mes: `f${floor}`, is_system: floor === 0 || floor === 2 }));
  const normal = computeTruncationPlan(history, settings); expect(normal.sentFloorIds).toEqual([5, 6]); expect(normal.alwaysKeptFloor0).toBe(false); expect(normal.bridgeFloorIds).toEqual([]);
  for (const generationType of ['swipe', 'regenerate']) {
    const plan = computeTruncationPlan(history, settings, { generationType, chatCopy: history.filter(stCoreMessage).slice(0, -1) });
    expect(plan.sentFloorIds).toEqual([4, 5]); expect(plan.truncatedFloorIds).not.toContain(6);
  }
  expect(computeTruncationPlan(history, settings, { generationType: 'continue' }).sentFloorIds).toEqual([4, 5, 6]);
  expect(computeTruncationPlan(history, settings, { regexActive: false }).sentFloorIds).toEqual([1, 3, 4, 5, 6]);
  const host = { extensionSettings: {} as Record<string, unknown>, saveSettings: vi.fn() };
  syncManagedTruncationRegex(host, settings, history);
  expect((host.extensionSettings.regex as Array<Record<string, unknown>>)[0].maxDepth).toBeNull();
  settings.truncation.mode = 'interceptor';
  const plan = computeTruncationPlan(history, settings, { generationType: 'swipe' });
  const sentCopy = history.filter(message => !message.is_system).slice(0, -1).map((message, index) => ({ ...message, mes: `${message.mes}-regex`, index }));
  expect(applyInterceptorTruncation(sentCopy, settings, history, plan).map(message => message.index)).toEqual([2, 3]);
});

it('agrees with ST 1.19.1 regex depth evaluation across hidden openings, regeneration and continue', () => {
  for (const length of [1, 2, 7]) for (const hiddenOpening of [false, true]) for (const preserve of [false, true]) for (const keep of [0, 1, 3, 10]) for (const generationType of [undefined, 'swipe', 'regenerate', 'continue']) for (const userEnding of [false, true]) {
    const settings = createDefaultSettings(); settings.truncation.keepRecentFloors = keep; settings.truncation.alwaysKeepFloor0 = preserve;
    const history = Array.from({ length }, (_, floor) => ({ mes: `f${floor}`, is_system: floor === 0 && hiddenOpening || floor === 2, is_user: floor === length - 1 && userEnding }));
    const host = { extensionSettings: {} as Record<string, unknown> };
    syncManagedTruncationRegex(host, settings, history, { generationType, enable: true });
    const rule = (host.extensionSettings.regex as Array<{ minDepth: number; maxDepth: number | null; disabled: boolean }>)[0];
    if (generationType === 'regenerate' && !userEnding) history.pop();
    const visible = history.flatMap((message, floor) => message.is_system ? [] : [floor]);
    if (generationType === 'swipe') visible.pop();
    const actualSent = visible.filter((_, index) => {
      const depth = visible.length - index - (generationType === 'continue' ? 2 : 1);
      const matches = !rule.disabled && depth >= rule.minDepth && (rule.maxDepth === null || rule.maxDepth < 0 || depth <= rule.maxDepth);
      return !matches;
    });
    expect(computeTruncationPlan(history, settings, { generationType, regexActive: true }).sentFloorIds).toEqual(actualSent);
  }
});

it.each(['regex', 'interceptor'] as const)('keeps a user ending on regenerate in %s mode, using the actual host copy', mode => {
  const settings = createDefaultSettings(); settings.truncation.mode = mode; settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = false;
  const history = [{ mes: 'opening' }, { mes: 'reply' }, { mes: 'user request', is_user: true }];
  const copy = history.map((message, index) => ({ ...message, index }));
  const plan = computeTruncationPlan(history, settings, { generationType: 'regenerate', chatCopy: copy });
  expect(plan.sentFloorIds).toEqual([2]); expect(plan.truncatedFloorIds).toEqual([0, 1]);
  // A malformed shorter copy cannot justify excluding a user message either.
  expect(computeTruncationPlan(history, settings, { generationType: 'regenerate', chatCopy: copy.slice(0, -1) }).sentFloorIds).toEqual([2]);
  const host = { extensionSettings: {} as Record<string, unknown> };
  syncManagedTruncationRegex(host, settings, history, { generationType: 'regenerate' });
  expect((host.extensionSettings.regex as Array<{ maxDepth: unknown }>)[0].maxDepth).toBeNull();
  if (mode === 'interceptor') expect(applyInterceptorTruncation(copy, settings, history, plan).map(message => message.mes)).toEqual(['user request']);
});

it('maps tool system messages to exactly the indices ST gives coreChat, including an empty invocation array', () => {
  const settings = createDefaultSettings(); settings.truncation.mode = 'interceptor'; settings.truncation.alwaysKeepFloor0 = false; settings.truncation.keepRecentFloors = 2;
  const history = [{ mes: 'opening' }, { mes: 'hidden', is_system: true }, { mes: 'tool', is_system: true, extra: { tool_invocations: [{ name: 'tool' }] } }, { mes: 'empty tool', is_system: true, extra: { tool_invocations: [] } }, { mes: 'direct tool', is_system: true, tool_invocations: [{ name: 'other' }] }, { mes: 'new', is_user: true }];
  const copy = history.filter(stCoreMessage).map((message, index) => ({ ...message, mes: `${message.mes}:processed`, index }));
  expect(copy.map(message => message.index)).toEqual([0, 1, 2, 3]);
  const plan = computeTruncationPlan(history, settings);
  expect(plan.hiddenFloorIds).toEqual([1, 4]); expect(plan.sentFloorIds).toEqual([3, 5]);
  expect(applyInterceptorTruncation(copy, settings, history, plan).map(message => message.index)).toEqual([2, 3]);
  settings.truncation.mode = 'regex'; settings.truncation.alwaysKeepFloor0 = true;
  const host = { extensionSettings: {} as Record<string, unknown> }; syncManagedTruncationRegex(host, settings, history);
  expect((host.extensionSettings.regex as Array<{ maxDepth: unknown }>)[0].maxDepth).toBe(2);
});

it('excludes tool messages when the ST backend cannot call tools and keeps regex indices aligned', () => {
  const settings = createDefaultSettings(); settings.truncation.keepRecentFloors = 1; settings.truncation.alwaysKeepFloor0 = true;
  const history = [{ mes: 'opening' }, { mes: 'old' }, { mes: 'tool', is_system: true, extra: { tool_invocations: [{ name: 'x' }] } }, { mes: 'user', is_user: true }];
  const plan = computeTruncationPlan(history, settings, { toolsSupported: false }); expect(plan.sentFloorIds).toEqual([0, 3]); expect(plan.hiddenFloorIds).toEqual([2]);
  const host = { extensionSettings: {} as Record<string, unknown> }; syncManagedTruncationRegex(host, settings, history, { toolsSupported: false });
  expect((host.extensionSettings.regex as Array<{ maxDepth: unknown }>)[0].maxDepth).toBe(1);
  settings.truncation.mode = 'interceptor'; const copy = history.filter(message => !message.is_system).map((message, index) => ({ ...message, mes: 'regexed', index }));
  expect(applyInterceptorTruncation(copy, settings, history, undefined, false).map(message => message.index)).toEqual([0, 2]);
});

it('does not shift core depth when ST removes a hidden assistant tail on regenerate', () => {
  const settings = createDefaultSettings(); settings.truncation.keepRecentFloors = 1;
  const history = [{ mes: 'opening' }, { mes: 'middle' }, { mes: 'answer' }, { mes: 'hidden system', is_system: true }];
  const host = { extensionSettings: {} as Record<string, unknown> }; syncManagedTruncationRegex(host, settings, history, { generationType: 'regenerate' });
  expect((host.extensionSettings.regex as Array<{ maxDepth: unknown }>)[0].maxDepth).toBe(1);
  history.pop(); expect(computeTruncationPlan(history, settings, { generationType: 'regenerate' }).sentFloorIds).toEqual([0, 2]);
});

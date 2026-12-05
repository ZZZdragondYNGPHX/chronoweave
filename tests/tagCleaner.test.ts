import { describe, expect, it } from 'vitest';
import { cleanTags } from '../src/core/tagCleaner';
import { DEFAULT_TAG_RULES, type TagCleanRule } from '../src/types/settings';

const rule = (action: TagCleanRule['action']): TagCleanRule => ({ id: 'nested', name: 'nested', enabled: true, mode: 'tag_name', tagName: 'box', action, channelName: 'test', order: 1 });
describe('tag cleaner', () => {
  it('cleans built-ins without changing the original floor', () => {
    const floor = { mes: '<think>secret</think><content>林收到钥匙。</content><UpdateVariable>{x:1}</UpdateVariable><status>状态</status><StatusPlaceHolderImpl/>' };
    const original = floor.mes;
    const result = cleanTags(floor.mes, DEFAULT_TAG_RULES);
    expect(result.cleanedProse).toBe('林收到钥匙。');
    expect(result.channels).toEqual({ mvu: ['{x:1}'], status: ['状态'] });
    expect(floor.mes).toBe(original);
    expect(result.raw).toBe(original);
  });
  it('handles case, quoted attributes, nested tags and orphan closing tags', () => {
    const raw = '外<BOX x="a>b">甲<box>乙</box>丙</BOX>尾</box>';
    expect(cleanTags(raw, [rule('unwrap_keep')]).cleanedProse).toBe('外甲乙丙尾');
    expect(cleanTags(raw, [rule('drop_block')]).cleanedProse).toBe('外尾');
    const result = cleanTags(raw, [rule('extract_channel')]);
    expect(result.cleanedProse).toBe('外尾');
    expect(result.channels.test).toContain('乙');
    expect(result.channels.test).toContain('甲丙');
  });
  it('safely handles unclosed and partial tags for all actions', () => {
    expect(cleanTags('正文<box x="1">隐藏<box>秘密', [rule('drop_block')]).cleanedProse).toBe('正文');
    expect(cleanTags('正文<box x="1">保留<box>内容', [rule('unwrap_keep')]).cleanedProse).toBe('正文保留内容');
    expect(cleanTags('正文<box', [rule('drop_block')]).cleanedProse).toBe('正文');
  });
  it('orders rules and reports invalid or dangerous custom regexes', () => {
    const rules: TagCleanRule[] = [
      { ...rule('drop_block'), id: 'bad', mode: 'custom_regex', pattern: '[', order: 1 },
      { ...rule('drop_block'), id: 'danger', mode: 'custom_regex', pattern: '(a+)+$', order: 2 },
      { ...rule('unwrap_keep'), id: 'wrap', order: 10 },
      { ...rule('drop_block'), id: 'replace', mode: 'custom_regex', pattern: '(keep)', replaceWith: '$1!', order: 20 },
    ];
    const result = cleanTags('<box>keep</box>', rules.reverse());
    expect(result.cleanedProse).toBe('keep!');
    expect(result.appliedRuleIds).toEqual(['wrap', 'replace']);
    expect(result.warnings).toHaveLength(2);
  });
});

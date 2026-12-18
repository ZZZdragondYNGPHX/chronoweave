import type { CleanResult, TagCleanRule } from '../types/settings';
import { DEFAULT_TAG_RULES } from '../types/settings';

export function validateTagCleanPattern(pattern: string, flags = 'gis'): { ok: true } | { ok: false; reason: string } {
  if (!pattern.trim()) return { ok: false, reason: '正则表达式不能为空' };
  try { new RegExp(pattern, flags); }
  catch (error) { return { ok: false, reason: '正则语法或标志无效：' + String(error) }; }

  // 只检查重复组内的无界量词。转义字符、字符类和标签配对引用不计为量词。
  const groups: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const token = pattern[i];
    if (token === '\\') { i++; continue; }
    if (inClass) { if (token === ']') inClass = false; continue; }
    if (token === '[') { inClass = true; continue; }
    if (token === '(') groups.push(false);
    else if (token === ')') {
      if (!groups.pop()) continue;
      if (/^(?:[+*]|\{\d+,\})/.test(pattern.slice(i + 1))) {
        return { ok: false, reason: '嵌套无界量词可能导致灾难性回溯' };
      }
      if (groups.length) groups[groups.length - 1] = true;
    } else if (groups.length && (token === '+' || token === '*' || token === '{' && /^\{\d+,\}/.test(pattern.slice(i)))) {
      groups[groups.length - 1] = true;
    }
  }
  return { ok: true };
}

type Options = { stripInvisibleChars?: boolean };
export interface ProseMapping {
  cleanedProse: string;
  /** UTF-16 offsets. Replacement literals have no source character and use -1. */
  rawOffsets: number[];
  wrapperOffsets: number[];
  trimmedOffsets?: number[];
}

function clean(raw: string, rules: TagCleanRule[], options: Options, track: boolean) {
  const result: CleanResult = { raw, cleanedProse: raw, channels: {}, removedSegments: [], appliedRuleIds: [], warnings: [] };
  let offsets = track ? Array.from({ length: raw.length }, (_, i) => i) : [];
  const wrapperOffsets: number[] = [];
  if (options.stripInvisibleChars !== false) {
    const invisible = /[\u200B-\u200D\uFEFF\u2800]/;
    if (track) offsets = offsets.filter(i => !invisible.test(raw[i]));
    result.cleanedProse = raw.replace(new RegExp(invisible, 'g'), '');
  }
  for (const rule of [...rules].filter(r => r.enabled).sort((a, b) => a.order - b.order)) {
    const text = result.cleanedProse;
    const next: number[] = [];
    const copy = (start: number, end: number, target = next) => {
      if (track) for (let i = start; i < end; i++) target.push(offsets[i]);
    };
    let touched = false;
    const record = (rawBlock: string, content: string): string => {
      touched = true;
      result.removedSegments.push({ ruleId: rule.id, ruleName: rule.name, action: rule.action, channelName: rule.channelName, raw: rawBlock, content });
      if (rule.action === 'extract_channel') (result.channels[rule.channelName || rule.tagName || rule.id] ??= []).push(content);
      return rule.action === 'unwrap_keep' ? content : '';
    };
    if (rule.mode === 'custom_regex') {
      const pattern = rule.pattern ?? '';
      const flags = rule.flags ?? 'gis';
      const validation = validateTagCleanPattern(pattern, flags);
      if (!validation.ok || text.length > 262144) {
        result.warnings.push(rule.name + '：' + (!validation.ok ? validation.reason : '正文超过 262144 字符，已跳过正则'));
        continue;
      }
      const regex = new RegExp(pattern, flags.includes('d') ? flags : flags + 'd');
      const single = regex.global ? undefined : regex.exec(text);
      const output: string[] = [];
      let cursor = 0, matches = 0;
      for (const match of regex.global ? text.matchAll(regex) : single ? [single] : []) {
        if (++matches > 10000) break;
        const [start, end] = match.indices![0];
        output.push(text.slice(cursor, start));
        copy(cursor, start);
        cursor = end;
        const content = match[1] ?? match[0];
        record(match[0], content);
        const capture = (index: number) => {
          const range = match.indices![index];
          if (range) copy(...range);
          output.push(match[index] ?? '');
        };
        if (rule.replaceWith === undefined) {
          if (rule.action === 'unwrap_keep') capture(match[1] === undefined ? 0 : 1);
          continue;
        }
        for (const [token, key] of rule.replaceWith.matchAll(/\$([$&`']|\d{1,2})|[^$]+|\$/g)) {
          if (key === '&') capture(0);
          else if (key === '`') { output.push(text.slice(0, start)); copy(0, start); }
          else if (key === "'") { output.push(text.slice(end)); copy(end, text.length); }
          else if (Number(key) < match.length) capture(Number(key));
          else {
            const literal = key === '$' ? '$' : token;
            output.push(literal);
            if (track) for (let i = 0; i < literal.length; i++) next.push(-1);
          }
        }
      }
      if (matches > 10000) result.warnings.push(`${rule.name}: 已达到 10000 次匹配上限`);
      if (!matches) continue;
      output.push(text.slice(cursor));
      copy(cursor, text.length);
      result.cleanedProse = output.join('');
    } else if (rule.tagName) {
      const name = rule.tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tokens = new RegExp(`<\\s*(/?)\\s*${name}(?=[\\s/>]|$)(?:"[^"]*"|'[^']*'|[^'">])*(?:>|$)`, 'gi');
      const root: string[] = [];
      const stack: { start: number; parts: string[] }[] = [];
      const output = () => stack.at(-1)?.parts ?? root;
      let cursor = 0;
      const emit = (end: number) => {
        output().push(text.slice(cursor, end));
        if (!stack.length || rule.action === 'unwrap_keep') copy(cursor, end);
      };
      for (const token of text.matchAll(tokens)) {
        const start = token.index!;
        emit(start);
        cursor = start + token[0].length;
        if (rule.action === 'unwrap_keep') copy(start, cursor, wrapperOffsets);
        if (token[1]) {
          const frame = stack.pop();
          if (frame) output().push(record(text.slice(frame.start, cursor), frame.parts.join('')));
          else record(token[0], '');
        } else if (/\/\s*>$/.test(token[0])) output().push(record(token[0], ''));
        else stack.push({ start, parts: [] });
      }
      if (!cursor) continue;
      emit(text.length);
      while (stack.length) {
        const frame = stack.pop()!;
        output().push(record(text.slice(frame.start), frame.parts.join('')));
      }
      result.cleanedProse = root.join('');
    }
    if (touched) {
      result.appliedRuleIds.push(rule.id);
      offsets = next;
    }
  }
  const start = result.cleanedProse.length - result.cleanedProse.trimStart().length;
  result.cleanedProse = result.cleanedProse.trim();
  const end = start + result.cleanedProse.length;
  return { result, rawOffsets: offsets.slice(start, end), wrapperOffsets,
    trimmedOffsets: offsets.slice(0, start).concat(offsets.slice(end)) };
}

export function cleanTagsWithMapping(raw: string, rules: TagCleanRule[] = DEFAULT_TAG_RULES, options: Options = {}) {
  const { result, ...mapping } = clean(raw, rules, options, true);
  return { ...result, ...mapping };
}

export function cleanTags(raw: string, rules: TagCleanRule[] = DEFAULT_TAG_RULES, options: Options = {}): CleanResult {
  return clean(raw, rules, options, false).result;
}
export const cleanText = cleanTags;

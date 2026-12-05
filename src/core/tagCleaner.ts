import type { CleanResult, TagCleanRule } from '../types/settings';
import { DEFAULT_TAG_RULES } from '../types/settings';

export function cleanTags(raw: string, rules: TagCleanRule[] = DEFAULT_TAG_RULES, options: { stripInvisibleChars?: boolean } = {}): CleanResult {
  const result: CleanResult = { raw, cleanedProse: options.stripInvisibleChars === false ? raw : raw.replace(/[\u200B-\u200D\uFEFF\u2800]/g, ''), channels: {}, removedSegments: [], appliedRuleIds: [], warnings: [] };
  for (const rule of [...rules].filter(r => r.enabled).sort((a, b) => a.order - b.order)) {
    let touched = false;
    const record = (rawBlock: string, content: string): string => {
      touched = true;
      result.removedSegments.push({ ruleId: rule.id, ruleName: rule.name, action: rule.action, channelName: rule.channelName, raw: rawBlock, content });
      if (rule.action === 'extract_channel') (result.channels[rule.channelName || rule.tagName || rule.id] ??= []).push(content);
      return rule.action === 'unwrap_keep' ? content : '';
    };
    if (rule.mode === 'custom_regex') {
      const pattern = rule.pattern ?? '';
      // JS regex execution cannot be interrupted. Reject common exponential patterns before execution.
      if (result.cleanedProse.length > 262144 || /\([^)]*[+*][^)]*\)[+*{]|\\[1-9]/.test(pattern)) {
        result.warnings.push(`${rule.name}: 正则超出安全执行范围`);
        continue;
      }
      let regex: RegExp;
      try { regex = new RegExp(pattern, rule.flags ?? 'gis'); }
      catch (error) { result.warnings.push(`${rule.name}: ${String(error)}`); continue; }
      let matches = 0;
      result.cleanedProse = result.cleanedProse.replace(regex, (...args: unknown[]) => {
        if (++matches > 10000) return String(args[0]);
        const content = typeof args[1] === 'string' ? args[1] : String(args[0]);
        const replacement = record(String(args[0]), content);
        if (rule.replaceWith === undefined) return replacement;
        const groups = args.at(-1);
        const offsetIndex = typeof groups === 'object' ? args.length - 3 : args.length - 2;
        const offset = args[offsetIndex] as number;
        const source = args[offsetIndex + 1] as string;
        return rule.replaceWith.replace(/\$([$&`']|\d{1,2})/g, (token, key: string) => {
          if (key === '$') return '$';
          if (key === '&') return String(args[0]);
          if (key === '`') return source.slice(0, offset);
          if (key === "'") return source.slice(offset + String(args[0]).length);
          return Number(key) < offsetIndex ? String(args[Number(key)] ?? '') : token;
        });
      });
      if (matches > 10000) result.warnings.push(`${rule.name}: 已达到 10000 次匹配上限`);
    } else if (rule.tagName) {
      const name = rule.tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tokens = new RegExp(`<\\s*(/?)\\s*${name}(?=[\\s/>]|$)(?:"[^"]*"|'[^']*'|[^'">])*(?:>|$)`, 'gi');
      const text = result.cleanedProse;
      interface Frame { start: number; contentStart: number; parts: string[] }
      const root: string[] = [];
      const stack: Frame[] = [];
      const output = () => stack.at(-1)?.parts ?? root;
      let cursor = 0;
      for (const token of text.matchAll(tokens)) {
        const start = token.index!;
        output().push(text.slice(cursor, start));
        cursor = start + token[0].length;
        if (token[1]) {
          const frame = stack.pop();
          if (frame) output().push(record(text.slice(frame.start, cursor), frame.parts.join('')));
          else record(token[0], '');
        } else if (/\/\s*>$/.test(token[0])) output().push(record(token[0], ''));
        else stack.push({ start, contentStart: cursor, parts: [] });
      }
      output().push(text.slice(cursor));
      while (stack.length) {
        const frame = stack.pop()!;
        output().push(record(text.slice(frame.start), frame.parts.join('')));
      }
      result.cleanedProse = root.join('');
    }
    if (touched) result.appliedRuleIds.push(rule.id);
  }
  result.cleanedProse = result.cleanedProse.trim();
  return result;
}
export const cleanText = cleanTags;

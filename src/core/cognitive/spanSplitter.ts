import type { CognitiveSpan, EntityId, SourceId, SourceRevision } from '../../types/cognitive';
import { hashJson } from '../hash';

export interface SpanSplitInput {
  prose: string;
  sourceId: SourceId;
  floorId: number;
  swipeId: number;
  role: SourceRevision['role'];
  speakerName?: string;
  speakerEntityId?: EntityId;
  sceneId?: string;
  unclosedStrategy?: 'paragraph' | 'to_eof';
}

export interface SpanSplitDiagnostic {
  code: 'unclosed_cognitive_tag' | 'mismatched_cognitive_tag';
  sourceId: SourceId;
  start: number;
  end: number;
  blockTag: string;
}

const privateTags = new Set(['private', 'secret', 'inner_thought', 'thought', 'mind', '内心', '心理']);
const offstageTags = new Set(['平行世界', 'parallel_world', 'offstage', 'cutaway', '暗线', '幕后']);

export function isRestrictedSpan(span: CognitiveSpan): boolean {
  return span.perception.audience === 'self' || !!span.blockTag &&
    (privateTags.has(span.blockTag) || offstageTags.has(span.blockTag));
}

interface Block {
  tag: string;
  name?: string;
  start: number;
  end: number;
}

/** 先配对结构标签，再切原文。合法跨段块不受未闭合恢复策略影响。 */
export function splitProseIntoSpans(input: SpanSplitInput): { spans: CognitiveSpan[]; diagnostics: SpanSplitDiagnostic[] } {
  const { prose, sourceId, floorId, swipeId, role, sceneId } = input;
  const spans: CognitiveSpan[] = [], diagnostics: SpanSplitDiagnostic[] = [];
  const stack: Block[] = [], blocks: Block[] = [];
  const tags = /<\s*(\/?)\s*([\w\p{Script=Han}]+)(?=[\s/>]|$)((?:[^<>"']|"[^"]*"|'[^']*')*)(>?)/gu;
  function recover(block: Block, code: SpanSplitDiagnostic['code']) {
    const contentStart = block.start + (prose.slice(block.start).match(/^\s*/)?.[0].length ?? 0);
    const stop = prose.slice(contentStart).search(/[\r\n]/);
    block.end = input.unclosedStrategy !== 'paragraph' || stop < 0 ? prose.length : contentStart + stop;
    diagnostics.push({ code, sourceId, start: block.start, end: block.end, blockTag: block.tag });
  }
  const cuts = new Set([0, prose.length]);
  const markup = new Map<number, number>();
  for (const match of prose.matchAll(tags)) {
    const [raw, close, label, attrs, complete] = match;
    const tag = label.toLowerCase();
    if (!privateTags.has(tag) && !offstageTags.has(tag)) continue;
    const offset = match.index!;
    const start = complete ? offset + raw.length : offset + raw.length - attrs.length;
    cuts.add(offset);
    cuts.add(start);
    markup.set(offset, start);
    if (!close) {
      let name: string | undefined;
      const attributes = /(?:^|\s)([^\s"'=<>`/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
      for (const attr of attrs.matchAll(attributes)) {
        const key = attr[1].toLowerCase();
        if (key !== 'speaker' && key !== 'actor') continue;
        name = (attr[2] ?? attr[3] ?? attr[4]).trim();
        break;
      }
      const block = { tag, name, start, end: start };
      blocks.push(block);
      if (!complete) recover(block, 'unclosed_cognitive_tag');
      else if (!/\/\s*$/.test(attrs)) stack.push(block);
    } else if (complete && stack.at(-1)?.tag === tag) {
      stack.pop()!.end = offset;
    } else if (stack.length) {
      for (const block of stack.splice(0)) recover(block, 'mismatched_cognitive_tag');
    } else {
      const left = Math.max(prose.lastIndexOf('\n', offset), prose.lastIndexOf('\r', offset)) + 1;
      blocks.push({ tag, start: left, end: offset });
      diagnostics.push({ code: 'mismatched_cognitive_tag', sourceId, start: left, end: start, blockTag: tag });
    }
  }
  for (const block of stack) recover(block, 'unclosed_cognitive_tag');

  function emit(start: number, end: number, kind: CognitiveSpan['kind'], block?: Block, isolated = false) {
    const text = prose.slice(start, end);
    if (!text.trim()) return;
    const speakerName = block ? block.name : input.speakerName;
    const speaker = !block || (block.name && (block.name === input.speakerName || block.name === input.speakerEntityId))
      ? input.speakerEntityId : undefined;
    spans.push({
      id: 'sp_' + hashJson([sourceId, start, end]), sourceId, floorId, swipeId, role, start, end,
      text, sequence: spans.length, kind, sceneId, speakerName, speaker, blockTag: block?.tag,
      perception: isolated ? { channel: kind === 'thought' ? 'internal' : 'sight', audience: 'explicit', recipients: [] }
        : kind === 'thought' ? { channel: 'internal', audience: 'self', ...(speaker ? { recipients: [speaker] } : {}) }
          : { channel: kind === 'dialogue' ? 'hearing' : 'sight', audience: 'scene' },
    });
  }

  const openings = new Map<number, Block[]>();
  for (const block of blocks) {
    cuts.add(block.start);
    cuts.add(block.end);
    if (!openings.has(block.start)) openings.set(block.start, []);
    openings.get(block.start)!.push(block);
  }
  const points = [...cuts].sort((a, b) => a - b);
  let active: Block[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const left = points[i], right = points[i + 1];
    active.push(...(openings.get(left) ?? []));
    active = active.filter(b => b.end > left);
    if (markup.has(left)) continue;
    // 嵌套不得将外层的受限内容变为现场对白。
    if (active.length) {
      const outside = active.find(b => offstageTags.has(b.tag));
      const thoughts = active.filter(b => privateTags.has(b.tag));
      const owners = new Set(thoughts.flatMap(b => b.name ? [b.name] : []));
      const isolated = !!outside || owners.size > 1;
      const block = { ...(outside ?? active[0]), name: isolated ? undefined : owners.values().next().value };
      emit(left, right, thoughts.length ? 'thought' : 'narration', block, isolated);
      continue;
    }
    let cursor = left;
    for (const m of prose.slice(left, right).matchAll(/「[^」\r\n]*」|“[^”\r\n]*”|"[^"\r\n]*"|[\r\n]+/g)) {
      const start = left + m.index!;
      emit(cursor, start, 'narration');
      cursor = start + m[0].length;
      if (m[0].trim()) emit(start, cursor, 'dialogue');
    }
    emit(cursor, right, 'narration');
  }
  return { spans, diagnostics };
}

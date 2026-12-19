import type { ChatMessage, PromptSource } from '../st/hostBridge';
import type { CognitiveSpan, SourceRevision, SpanId } from '../types/cognitive';
import { isRestrictedSpan, splitProseIntoSpans, type SpanSplitDiagnostic } from './cognitive/spanSplitter';
import { originalClaimEvidence, type WorldSnapshot } from './cognitive/worldModel';
import { projectGraphFromWorld } from './cognitive/bridge';
import { containsSecretText, filterByPerspective, normalizeSecretText } from './epistemic';
import { hashText } from './hash';
import type { ProjectedGraph } from '../types/graph';
import type { ProseMapping } from './tagCleaner';
import type { AccessPolicy } from './epistemicPolicy';

export const MASKED_FLOOR = '[此段内容对当前视角不可见]';

export type MappingFailure = 'mapping_invalid' | 'source_conflict' | 'content_hash_mismatch' | 'span_mismatch'
  | 'prompt_mismatch' | 'continue_reasoning_prefix';

// Only internal input copies carry this capability, including the per-actor pass.
// Strip it before constructing any output message.
const promptSource = Symbol('promptSource');
type MaskMessage = ChatMessage & { [promptSource]?: PromptSource };
export function withPromptSource(message: ChatMessage, source: PromptSource): MaskMessage {
  return { ...message, [promptSource]: source };
}

export interface TurnMaskReport {
  maskedFloors: number[];
  deliveredSpanIds: SpanId[];
  strippedBlocks: number;
  strippedBlockFloors: number[];
  strippedByFloor: Map<number, number>;
  /** 仅用于本轮匹配存储证据。不得写入日志、快照或预览。 */
  strippedExcerptsByFloor: Map<number, string[]>;
  diagnostics: (SpanSplitDiagnostic | { code: 'ambiguous_floor_mapping'; floorId: number; reason: MappingFailure })[];
  ambiguousFloorMapping: boolean;
}

export interface TurnInput {
  sanitizedQueryText: string;
  sanitizedRecentTexts: string[];
}

export interface MaskChatCopyInput {
  chatCopy: readonly MaskMessage[];
  /** Supply physical ST floors for an already cropped copy. Full copies use the array index. */
  floorIds?: readonly number[];
  queryFloorId?: number;
  world?: WorldSnapshot;
  authorityGraph?: ProjectedGraph;
  cleanProse?: (raw: string) => ProseMapping;
  erasedFloors?: ReadonlySet<number>;
  /** No resolved audience: apply explicit tags and erasures only. */
  policy: AccessPolicy | null;
  /** Local validation of isolated proposals, including live messages not indexed yet. */
  onWithheldText?: (text: string) => void;
}

const thoughts = /（[^（）\r\n]*(?:暗自|心里|心想|盘算|心道|暗想)[^（）\r\n]*）/gu;
const leadingReasoningTag = /^\s*<(think|r|reasoning)>([\s\S]*?)<\/\1>\s*/i;
const cognitiveOrReasoningTag = /<\s*\/?\s*(?:think|thinking|r|reasoning|private|secret|inner_thought|thought|mind|内心|心理|平行世界|parallel_world|offstage|cutaway|暗线|幕后)(?=[\s/>]|$)/i;

function stripSecretText(text: string, secret: string): string {
  text = text.replaceAll(secret, '');
  if (!text.includes('<')) return text;
  const chars: string[] = [], offsets: number[] = [];
  let inTag = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '<') { inTag = true; continue; }
    if (inTag) { if (text[i] === '>') inTag = false; continue; }
    chars.push(text[i]);
    offsets.push(i);
  }
  const plain = chars.join('');
  const cut = new Uint8Array(text.length);
  let pos = 0, matched = false;
  while ((pos = plain.indexOf(secret, pos)) >= 0) {
    matched = true;
    cut.fill(1, offsets[pos], offsets[pos + secret.length - 1] + 1);
    pos += secret.length;
  }
  if (!matched) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) if (!cut[i]) out += text[i];
  return out;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let cursor = 0;
  for (const ch of needle) {
    cursor = haystack.indexOf(ch, cursor);
    if (cursor < 0) return false;
    cursor++;
  }
  return true;
}

const gapTagToken = /<\s*(\/?)\s*([^\s/<>="']+)(?=[\s/>]|$)(?:"[^"]*"|'[^']*'|[^'">])*>/y;

function parseGapBlocks(text: string, start: number, end: number, wrappers: ReadonlySet<number>, trimmed: ReadonlySet<number>) {
  const blocks: { start: number; text: string }[] = [];
  let externalWs = '';
  for (let j = start; j < end; ) {
    if (wrappers.has(j)) { j++; continue; }
    if (/\s/.test(text[j])) {
      if (!trimmed.has(j)) externalWs += text[j];
      j++;
      continue;
    }
    let pos = j;
    gapTagToken.lastIndex = pos;
    const first = gapTagToken.exec(text);
    if (first && first.index + first[0].length <= end) {
      const stack: string[] = [];
      while (pos < end && !wrappers.has(pos)) {
        gapTagToken.lastIndex = pos;
        const match = gapTagToken.exec(text);
        if (match && match.index + match[0].length <= end) {
          const closing = !!match[1], name = match[2].toLowerCase();
          const selfClosing = /\/\s*>$/.test(match[0]);
          if (closing) {
            const idx = stack.lastIndexOf(name);
            if (idx >= 0) stack.length = idx;
          } else if (!selfClosing && !name.startsWith('!')) {
            stack.push(name);
          }
          pos += match[0].length;
          if (!stack.length) break;
          continue;
        }
        pos++;
      }
    } else {
      while (pos < end && !wrappers.has(pos) && !/\s/.test(text[pos])) {
        if (text[pos] === '<') {
          gapTagToken.lastIndex = pos;
          const nextTag = gapTagToken.exec(text);
          if (nextTag && nextTag.index + nextTag[0].length <= end) break;
        }
        pos++;
      }
    }
    blocks.push({ start: j, text: text.slice(j, pos) });
    j = pos;
  }
  return { blocks, externalWs };
}

// 每个清洗间隙只能删减非受限的顶层完整已清洗块/空白，不能新增、篡改、提取嵌套块、跨间隙搬移或拆分重组包装标签。
function onlyRemovedGaps(raw: string, original: ProseMapping, prose: string, copy: ProseMapping,
  rawRestricted: readonly { start: number; end: number }[] = [],
  copyRestricted: readonly { start: number; end: number }[] = []) {
  if (original.cleanedProse !== copy.cleanedProse) return false;
  const inRanges = (ranges: readonly { start: number; end: number }[], offset: number) =>
    ranges.some(r => offset >= r.start && offset < r.end);
  const originalWrappers = new Set(original.wrapperOffsets.filter(i => !inRanges(rawRestricted, i)));
  const copyWrappers = new Set(copy.wrapperOffsets);
  const originalTrimmed = new Set((original.trimmedOffsets ?? []).filter(i => !inRanges(rawRestricted, i)));
  const copyTrimmed = new Set(copy.trimmedOffsets ?? []);
  let rawPos = 0, copyPos = 0;
  const length = copy.cleanedProse.length;
  for (let i = 0; i <= length; i++) {
    const rawEnd = i === length ? raw.length : original.rawOffsets[i];
    const copyEnd = i === length ? prose.length : copy.rawOffsets[i];
    if (rawEnd < rawPos || copyEnd < copyPos) return false;
    if (i < length && (raw[rawEnd] !== original.cleanedProse[i] || prose[copyEnd] !== copy.cleanedProse[i])) return false;
    const rawGap = raw.slice(rawPos, rawEnd);
    const copyGap = prose.slice(copyPos, copyEnd);
    if (copyGap && copyGap !== rawGap) {
      let rawWrap = '', copyWrap = '';
      for (let j = rawPos; j < rawEnd; j++) if (originalWrappers.has(j)) rawWrap += raw[j];
      for (let j = copyPos; j < copyEnd; j++) if (copyWrappers.has(j)) copyWrap += prose[j];
      if (copyWrap && copyWrap !== rawWrap) return false;

      let rawTrim = '', copyTrim = '';
      for (let j = rawPos; j < rawEnd; j++) if (originalTrimmed.has(j)) rawTrim += raw[j];
      for (let j = copyPos; j < copyEnd; j++) if (copyTrimmed.has(j)) copyTrim += prose[j];
      if (copyTrim && !isSubsequence(copyTrim, rawTrim)) return false;

      const rawParsed = parseGapBlocks(raw, rawPos, rawEnd, originalWrappers, originalTrimmed);
      const copyParsed = parseGapBlocks(prose, copyPos, copyEnd, copyWrappers, copyTrimmed);
      if (copyParsed.externalWs) {
        const rawExternalWs = rawParsed.externalWs.split('').filter(Boolean).join('');
        // 仅允许来自原文非受限区域的顶层外部空白。
        let allowedRawWs = '';
        for (let j = rawPos; j < rawEnd; j++) if (!inRanges(rawRestricted, j) && !originalWrappers.has(j) && !originalTrimmed.has(j) && /\s/.test(raw[j])) allowedRawWs += raw[j];
        if (!isSubsequence(copyParsed.externalWs, rawExternalWs) || !isSubsequence(copyParsed.externalWs, allowedRawWs)) return false;
      }
      let cursor = 0;
      for (const copyBlock of copyParsed.blocks) {
        let matched = false;
        while (cursor < rawParsed.blocks.length) {
          const rawBlock = rawParsed.blocks[cursor++];
          if (rawBlock.text !== copyBlock.text) continue;
          let ok = true;
          for (let d = 0; d < copyBlock.text.length; d++) {
            if (inRanges(rawRestricted, rawBlock.start + d) && !inRanges(copyRestricted, copyBlock.start + d)) {
              ok = false; break;
            }
          }
          if (ok) { matched = true; break; }
        }
        if (!matched) return false;
      }
    }
    rawPos = rawEnd + 1;
    copyPos = copyEnd + 1;
  }
  return true;
}

function indexedSources(world: WorldSnapshot | undefined) {
  const sources = new Map<number, SourceRevision[]>();
  const spans = new Map<string, CognitiveSpan[]>();
  if (world) {
    for (const source of world.sources.values()) {
      if (world.floorDeltaStatus.get(source.floorId) === 'stale_edit' && !world.erasedSourceIds.has(source.id)
        && !world.erasedContentHashes.has(source.contentHash)) continue;
      if (!sources.has(source.floorId)) sources.set(source.floorId, []);
      sources.get(source.floorId)!.push(source);
    }
    for (const span of world.spans.values()) {
      if (!spans.has(span.sourceId)) spans.set(span.sourceId, []);
      spans.get(span.sourceId)!.push(span);
    }
  }
  return { sources, spans };
}

// Retain the original whitespace between consecutive public fragments. Across
// a cut keep just the adjacent line boundary, never markup or a hidden fragment.
function joinFragments(text: string, fragments: readonly CognitiveSpan[]) {
  let result = '', cursor = 0;
  for (const span of fragments) {
    const gap = text.slice(cursor, span.start);
    if (!gap.trim()) result += gap;
    else if (result) result += gap.match(/\r?\n/)?.[0] ?? '';
    result += span.text;
    cursor = span.end;
  }
  const tail = text.slice(cursor);
  return result + (cursor && !tail.trim() ? tail : '');
}

function isUnrestrictedPublicUserSpan(world: WorldSnapshot, authority: ProjectedGraph, span: CognitiveSpan) {
  if (span.role !== 'user' || isRestrictedSpan(span)) return false;
  const p = span.perception;
  if (p.audience !== 'scene' || p.recipients || p.excluded?.length) return false;
  if (world.suppressedSpanIds.has(span.id) || world.erasedSpanIds.has(span.id) || world.erasedSourceIds.has(span.sourceId)) return false;
  const source = world.sources.get(span.sourceId);
  if (source && world.erasedContentHashes.has(source.contentHash)) return false;
  if (authority.spans.get(span.id)?.eventIds.some(id => authority.events.has(id))) return false;
  for (const a of world.assertions.values()) {
    if (a.evidence.includes(span.id)) return false;
  }
  return true;
}

function authorizedSpanIds(world: WorldSnapshot, graph: ProjectedGraph | undefined, policy: AccessPolicy) {
  const visible = new Set<SpanId>();
  const authority = graph ?? projectGraphFromWorld(world);
  if (!policy.audienceEntityIds.length) {
    for (const span of world.spans.values()) {
      if (isUnrestrictedPublicUserSpan(world, authority, span)) visible.add(span.id);
    }
    return visible;
  }
  const view = filterByPerspective(authority, { mode: 'character', entityIds: policy.audienceEntityIds }, {},
    { liveUserMessages: true, combine: policy.recallScope });
  for (const id of view.visibleSpanIds!) if (authority.spans.has(id)) visible.add(id);
  return visible;
}

export function maskChatCopy({ chatCopy, floorIds, queryFloorId, world, authorityGraph, cleanProse, erasedFloors, policy, onWithheldText }: MaskChatCopyInput) {
  const report: TurnMaskReport = { maskedFloors: [], deliveredSpanIds: [], strippedBlocks: 0, strippedBlockFloors: [],
    strippedByFloor: new Map(), strippedExcerptsByFloor: new Map(), diagnostics: [], ambiguousFloorMapping: false };
  if (policy?.failClosedReason) policy = null;
  const restricted = policy?.mode === 'scene_partitioned' || policy?.mode === 'strict_speaker';
  const enabled = !policy || restricted && (policy.maskNearFloorExplicitTags || policy.mode === 'scene_partitioned' && policy.dualPassEnabled);
  const hasErasures = !!(world?.erasedSourceIds.size || world?.erasedContentHashes.size || erasedFloors?.size);
  const indexedWorld = enabled || hasErasures ? world : undefined;
  const { sources, spans } = indexedSources(indexedWorld);
  const visibleSpanIds = policy && restricted && enabled && indexedWorld ? authorizedSpanIds(indexedWorld, authorityGraph, policy) : undefined;
  // ST's message.index is a visible index, not a physical floor when system messages are hidden.
  const floors = chatCopy.map((_, i) => floorIds ? floorIds[i] : i);
  const uniqueFloors = new Set(floors);
  const mappingInvalid = floors.length !== uniqueFloors.size || (floorIds && floorIds.length !== chatCopy.length)
    || (queryFloorId !== undefined && !uniqueFloors.has(queryFloorId));
  function fallback(floorId: number, reason: MappingFailure) {
    report.diagnostics.push({ code: 'ambiguous_floor_mapping', floorId, reason });
  }

  function mask(message: ChatMessage, floorId: number, prompt?: PromptSource) {
    const withheld = new Set<string>();
    const withhold = (text: string) => {
      if (!text.trim() || withheld.has(text)) return;
      withheld.add(text);
      const excerpts = report.strippedExcerptsByFloor.get(floorId) ?? [];
      excerpts.push(text);
      report.strippedExcerptsByFloor.set(floorId, excerpts);
      onWithheldText?.(text);
    };
    let prose = message.mes;
    if (enabled && prompt?.reasoning) {
      const prefix = prompt.reasoning.format(prose);
      if (prefix && prose.startsWith(prefix)) {
        prose = prose.slice(prefix.length);
        withhold(prompt.reasoning.text);
        withhold(prefix);
      } else {
        onWithheldText?.(prompt.reasoning.text);
        onWithheldText?.(prefix);
      }
    }
    if (enabled) prose = prose.replace(leadingReasoningTag, (_, _tag, text: string) => {
      withhold(text);
      return '';
    });
    const mapping = cleanProse?.(prose);
    const cleaned = mapping?.cleanedProse ?? prose;
    const cleanedHash = hashText(cleaned);
    const matches = sources.get(floorId) ?? [];
    const floorErased = erasedFloors?.has(floorId) || world?.erasedContentHashes.has(cleanedHash)
      || matches.some(s => world?.erasedSourceIds.has(s.id) || world?.erasedContentHashes.has(s.contentHash));
    if (!enabled && !floorErased) return message.mes;
    const role = message.is_system ? 'system' : message.is_user ? 'user' : 'assistant';
    const swipeId = message.swipe_id ?? 0;
    const source = matches.find(s => s.swipeId === swipeId && s.role === role && s.contentHash === cleanedHash)
      ?? matches.find(s => s.swipeId === swipeId && s.role === role);
    const indexed = policy && source && spans.get(source.id);
    const aligned = indexed?.length && source?.contentHash === cleanedHash && indexed.every(({ start, end, text }) =>
      Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= cleaned.length && cleaned.slice(start, end) === text);
    // Only surviving indexed excerpts of an unchanged, partially erased source may be sent.
    if (floorErased && !(aligned && source?.privacyErased && (!prompt || message.mes === prompt.raw))) return MASKED_FLOOR;
    const splitMessage = (text: string) => splitProseIntoSpans({ prose: text, floorId, swipeId, role, sourceId: source?.id ?? 'live_' + floorId,
      speakerName: message.name, unclosedStrategy: 'paragraph' });
    const expectedRaw = enabled ? prompt?.raw.replace(leadingReasoningTag, '') : prompt?.raw;
    const split = prose.trim() ? splitMessage(prose) : undefined;
    const original = expectedRaw !== undefined && expectedRaw !== prose ? {
      raw: expectedRaw, ...splitMessage(expectedRaw), mapping: aligned ? cleanProse?.(expectedRaw) : undefined,
    } : undefined;
    const verified = !original || (original.mapping && mapping
      && onlyRemovedGaps(original.raw, original.mapping, prose, mapping,
        original.spans.filter(isRestrictedSpan), split?.spans.filter(isRestrictedSpan) ?? []));
    const unindexedPublicTransform = !matches.length && !floorErased && !!split && !split.diagnostics.length
      && !cognitiveOrReasoningTag.test(prose) && (!prompt?.raw || !cognitiveOrReasoningTag.test(prompt.raw));
    if (mappingInvalid || !Number.isInteger(floorId) || floorId < 0) {
      report.ambiguousFloorMapping = true;
      fallback(floorId, 'mapping_invalid');
    } else if (prompt?.continueReasoningPrefix) fallback(floorId, 'continue_reasoning_prefix');
    else if (matches.length && !source) fallback(floorId, 'source_conflict');
    else if (source && source.contentHash !== cleanedHash) fallback(floorId, 'content_hash_mismatch');
    else if (indexed?.length && !aligned) fallback(floorId, 'span_mismatch');
    else if (!verified && !unindexedPublicTransform) fallback(floorId, 'prompt_mismatch');
    if (!split) return prompt?.raw ? MASKED_FLOOR : prose;
    report.diagnostics.push(...split.diagnostics);
    const ownThought = (span: CognitiveSpan) => {
      if (!policy || span.role === 'user' || policy.audienceEntityIds.length !== 1 || split.diagnostics.length || !span.speakerName
        || span.perception.audience !== 'self' || !world) return false;
      const owners = [...world.entities.values()].filter(e => e.kind === 'character' &&
        [e.id, e.canonicalName, ...e.aliases].includes(span.speakerName!));
      return owners.length === 1 && owners[0].id === policy.audienceEntityIds[0];
    };
    const blocked = new Set(split.spans.filter(s => isRestrictedSpan(s) && !ownThought(s)));
    for (const span of blocked) withhold(span.text);
    report.strippedBlocks += blocked.size;
    const originalBlocked = enabled && original ? original.spans.filter(s =>
      isRestrictedSpan(s) && (original.diagnostics.length > 0 || !ownThought(s))) : [];
    if (!indexed?.length) {
      // Older scrubbed revisions may only retain suppression IDs, without a source marker.
      if (source && world?.erasedSpanIds.size) {
        const original = cleaned === prose ? split : splitMessage(cleaned);
        if (original.spans.some(span => world.erasedSpanIds.has(span.id))) return MASKED_FLOOR;
      }
    }
    let result: string;
    const delivered: CognitiveSpan[] = [];
    const denied = (span: CognitiveSpan) => {
      const p = span.perception;
      const limitedUser = span.role === 'user' && (p.audience !== 'scene' || p.recipients || p.excluded?.length);
      return visibleSpanIds
        ? limitedUser || !visibleSpanIds.has(span.id) || isRestrictedSpan(span) && !ownThought(span)
        : world?.suppressedSpanIds.has(span.id) || world?.erasedSpanIds.has(span.id);
    };
    if (indexed && aligned && (floorErased || !split.diagnostics.length)) {
      // Only mapped, authorized code units and intact non-cognitive wrappers may survive.
      // A deleted gap is never filled from the host message, even between two public spans.
      const keep = new Uint8Array(prose.length), hidden = new Uint8Array(prose.length);
      for (const span of blocked) hidden.fill(1, span.start, span.end);
      const offset = (i: number) => mapping ? mapping.rawOffsets[i] : i;
      // 宿主可能只删除私密标签，两份正文清洗后仍完全对齐。按原文坐标把授权边界映回副本。
      if (originalBlocked.length && original?.mapping?.cleanedProse === cleaned) {
        const deniedRaw = new Uint8Array(original.raw.length);
        for (const span of originalBlocked) {
          deniedRaw.fill(1, span.start, span.end);
          withhold(span.text);
        }
        for (const [i, raw] of original.mapping.rawOffsets.entries()) {
          if (deniedRaw[raw] && offset(i) >= 0) hidden[offset(i)] = 1;
        }
      }
      for (const span of indexed) {
        const { start, end } = span;
        const blockedSpan = denied(span);
        if (blockedSpan) withhold(span.text);
        else delivered.push(span);
        const marks = blockedSpan ? hidden : keep;
        let cut = '';
        for (let i = start; i < end; i++) {
          const raw = offset(i);
          if (raw < 0) continue;
          if (!blockedSpan && hidden[raw]) cut += cleaned[i];
          marks[raw] = 1;
        }
        if (cut) withhold(cut);
      }
      if (!delivered.length) return MASKED_FLOOR;
      if (verified) for (const i of mapping?.wrapperOffsets ?? []) keep[i] = 1;
      for (const i of mapping?.trimmedOffsets ?? []) keep[i] = 1;
      const fragments: CognitiveSpan[] = [];
      for (const span of split.spans) {
        if (blocked.has(span)) continue;
        let text = '';
        for (let i = span.start; i < span.end; i++) {
          if (!hidden[i] && (keep[i] || !mapping && /\s/u.test(prose[i]))) text += prose[i];
        }
        if (text.trim()) fragments.push({ ...span, text });
      }
      result = joinFragments(prose, fragments);
    } else {
      result = joinFragments(prose, split.spans.filter(s => !blocked.has(s)));
      // Offsets no longer describe this copy. Never reconstruct it from the host body.
      const rawSecrets: string[] = [];
      if (!verified) {
        // 先移除原文受限片段，再剥离包装标签，并在去标签后再清理被标签割开的受限正文。
        for (const span of originalBlocked) {
          for (const secret of new Set([span.text, cleanProse?.(span.text).cleanedProse, span.text.replace(/<[^>]+>/g, '')])) {
            if (!secret?.trim()) continue;
            rawSecrets.push(secret);
            withhold(secret);
            result = result.replaceAll(secret, '');
          }
        }
      }
      if (!verified && mapping?.wrapperOffsets.length && cleanProse) {
        // 删除受限文本后，包装标签的偏移也随之改变。
        const wrappers = new Set((result === prose ? mapping : cleanProse(result)).wrapperOffsets);
        result = result.split('').filter((_, i) => !wrappers.has(i)).join('');
      }
      for (const secret of rawSecrets) result = stripSecretText(result, secret);
      if (policy && enabled) for (const candidate of matches) {
        for (const span of spans.get(candidate.id) ?? []) {
          if (!denied(span)) { delivered.push(span); continue; }
          withhold(span.text);
          if (span.text.trim()) result = result.replaceAll(span.text, '');
        }
      }
    }
    if (enabled && policy?.maskNearFloorParentheticalThoughts) result = result.replace(thoughts, text => {
      withhold(text.slice(1, -1));
      report.strippedBlocks++;
      return '';
    });
    for (const span of delivered) {
      if (result.includes(span.text)) report.deliveredSpanIds.push(span.id);
    }
    if (!result.trim()) return MASKED_FLOOR;
    return result;
  }

  const maskedMessages = chatCopy.map(({ [promptSource]: prompt, ...copy }, index) => {
    const before = report.strippedBlocks;
    const mes = mask(copy, floors[index], prompt);
    if (before !== report.strippedBlocks) {
      report.strippedBlockFloors.push(floors[index]);
      report.strippedByFloor.set(floors[index], report.strippedBlocks - before);
    }
    const changed = mes !== copy.mes;
    if (changed) report.maskedFloors.push(floors[index]);
    copy.mes = mes;
    if (enabled || changed || mes === MASKED_FLOOR) {
      delete copy.swipes;
      delete copy.swipe_info;
      if (copy.extra && (
        'display_text' in copy.extra
        || 'reasoning' in copy.extra
        || 'reasoning_duration' in copy.extra
        || 'reasoning_signature' in copy.extra
        || 'reasoning_display_text' in copy.extra
        || 'swipe_info' in copy.extra
      )) {
        copy.extra = { ...copy.extra };
        delete copy.extra.display_text;
        delete copy.extra.reasoning;
        delete copy.extra.reasoning_duration;
        delete copy.extra.reasoning_signature;
        delete copy.extra.reasoning_display_text;
        delete copy.extra.swipe_info;
      }
    }
    return copy;
  });
  const texts = maskedMessages.map(message => message.mes === MASKED_FLOOR ? '' : message.mes);
  const lastUser = maskedMessages.map(m => !!m.is_user).lastIndexOf(true);
  const queryIndex = queryFloorId === undefined ? lastUser < 0 ? texts.length - 1 : lastUser : floors.indexOf(queryFloorId);
  const turnInput: TurnInput = { sanitizedQueryText: texts[queryIndex] ?? '', sanitizedRecentTexts: texts.filter(t => t.trim()) };
  return { maskedMessages, report, ...turnInput };
}

/** 去壳后一个存储片段可同时包含公开正文和被剥离的内容。下游仅接收本轮排除的 ID。 */
export function collectMaskedSentExclusions(world: WorldSnapshot, floorIds: readonly number[],
  sentMessages: readonly ChatMessage[], result: ReturnType<typeof maskChatCopy>, scope: AccessPolicy['recallScope']) {
  const excludedSpans = new Set<string>(), excludedClaims = new Set<string>();
  const compact = (text: string) => normalizeSecretText(text).replace(/\s/gu, '');
  const floors = new Map(floorIds.map((id, i) => {
    const excerpts = new Set(result.report.strippedExcerptsByFloor.get(id)?.map(compact).filter(Boolean));
    const after = result.maskedMessages[i].mes;
    return [id, { excerpts, fullyMasked: after === MASKED_FLOOR,
      before: excerpts.size ? compact(sentMessages[i].mes) : '', after: excerpts.size ? compact(after) : '' }];
  }));
  for (const span of world.spans.values()) {
    const floor = floors.get(span.floorId);
    if (!floor) continue;
    if (floor.fullyMasked || scope === 'union' && isRestrictedSpan(span)) {
      excludedSpans.add(span.id);
      continue;
    }
    if (!floor.excerpts.size) continue;
    const text = compact(span.text);
    // 原本就被宿主正则改写的普通正文不能仅凭字面差异判为受限。
    if (!text) continue;
    if (floor.before.includes(text) && !floor.after.includes(text)) excludedSpans.add(span.id);
    else for (const excerpt of floor.excerpts) {
      if (text.includes(excerpt) || excerpt.includes(text)) { excludedSpans.add(span.id); break; }
    }
  }
  if (excludedSpans.size) for (const [id, evidence] of originalClaimEvidence(world)) {
    for (const span of evidence) if (excludedSpans.has(span)) { excludedClaims.add(id); break; }
  }
  for (const { acquiredAt, evidence, claim } of world.assertions.values()) {
    const floor = floors.get(acquiredAt.floorOrder);
    if (!floor || excludedClaims.has(claim)) continue;
    if (floor.fullyMasked || evidence.some(id => excludedSpans.has(id))) {
      excludedClaims.add(claim);
      continue;
    }
    if (!floor.excerpts.size) continue;
    const fact = world.claims.get(claim);
    if (fact && [fact.summary, fact.value.kind === 'text' ? fact.value.value : undefined]
      .some(text => text && containsSecretText(floor.excerpts, compact(text)))) excludedClaims.add(claim);
  }
  return { excludedSpans, excludedClaims };
}

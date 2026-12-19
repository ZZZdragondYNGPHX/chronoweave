import type { ChatMessage, PromptSource } from '../st/hostBridge';
import type { CognitiveSpan, SourceRevision, SpanId } from '../types/cognitive';
import { isRestrictedSpan, splitProseIntoSpans, type SpanSplitDiagnostic } from './cognitive/spanSplitter';
import type { WorldSnapshot } from './cognitive/worldModel';
import { projectGraphFromWorld } from './cognitive/bridge';
import { filterByPerspective } from './epistemic';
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
const leadingReasoningTag = /^\s*<(think|r|reasoning)>[\s\S]*?<\/\1>\s*/i;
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

// 每个清洗间隙只能整段删除、原样保留或完整保留非受限包装标签和边缘空白。
function onlyRemovedGaps(raw: string, original: ProseMapping, prose: string, copy: ProseMapping,
  restrictedRanges: readonly { start: number; end: number }[] = []) {
  if (original.cleanedProse !== copy.cleanedProse) return false;
  const inRestricted = (offset: number) => restrictedRanges.some(r => offset >= r.start && offset < r.end);
  const originalKept = new Set([...original.wrapperOffsets, ...(original.trimmedOffsets ?? [])].filter(i => !inRestricted(i)));
  const copyKept = new Set([...copy.wrapperOffsets, ...(copy.trimmedOffsets ?? [])]);
  let rawPos = 0, copyPos = 0;
  const length = copy.cleanedProse.length;
  for (let i = 0; i <= length; i++) {
    const rawEnd = i === length ? raw.length : original.rawOffsets[i];
    const copyEnd = i === length ? prose.length : copy.rawOffsets[i];
    if (rawEnd < rawPos || copyEnd < copyPos) return false;
    if (i < length && (raw[rawEnd] !== original.cleanedProse[i] || prose[copyEnd] !== copy.cleanedProse[i])) return false;
    const copyGap = prose.slice(copyPos, copyEnd);
    if (copyGap && copyGap !== raw.slice(rawPos, rawEnd)) {
      const keptSlice = raw.slice(rawPos, rawEnd).split('').filter((_, j) => originalKept.has(rawPos + j)).join('');
      if (copyGap !== keptSlice || !copyGap.split('').every((_, j) => copyKept.has(copyPos + j))) return false;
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
  const spans = [...authority.spans.values()];
  const union = policy.mode === 'scene_partitioned' && !policy.dualPassEnabled;
  const audiences = union ? policy.audienceEntityIds.map(id => [id]) : [policy.audienceEntityIds];
  for (const entityIds of audiences) {
    const view = filterByPerspective(authority, { mode: 'character', entityIds }, { spans }, { liveUserMessages: true });
    for (const span of view.spans!) visible.add(span.id);
  }
  return visible;
}

export function maskChatCopy({ chatCopy, floorIds, queryFloorId, world, authorityGraph, cleanProse, erasedFloors, policy, onWithheldText }: MaskChatCopyInput) {
  const report: TurnMaskReport = { maskedFloors: [], deliveredSpanIds: [], strippedBlocks: 0, strippedBlockFloors: [], strippedByFloor: new Map(), diagnostics: [], ambiguousFloorMapping: false };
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
    let prose = message.mes;
    if (enabled && prompt?.reasoning) {
      const prefix = prompt.reasoning.format(prose);
      if (prefix && prose.startsWith(prefix)) prose = prose.slice(prefix.length);
      onWithheldText?.(prompt.reasoning.text);
      onWithheldText?.(prefix);
    }
    if (enabled) prose = prose.replace(leadingReasoningTag, '');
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
    let originalSplit: ReturnType<typeof splitMessage> | undefined;
    const getOriginalSplit = () => originalSplit ??= splitMessage(prompt!.raw);
    const expectedRaw = enabled ? prompt?.raw.replace(leadingReasoningTag, '') : prompt?.raw;
    const verified = expectedRaw === undefined || expectedRaw === prose || (aligned && mapping && cleanProse
      && onlyRemovedGaps(expectedRaw, cleanProse(expectedRaw), prose, mapping,
        splitMessage(expectedRaw).spans.filter(isRestrictedSpan)));
    const split = prose.trim() ? splitMessage(prose) : undefined;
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
    if (onWithheldText) for (const span of blocked) onWithheldText(span.text);
    report.strippedBlocks += blocked.size;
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
      for (const span of indexed) {
        const { start, end } = span;
        const blockedSpan = denied(span);
        if (blockedSpan) onWithheldText?.(span.text);
        else delivered.push(span);
        const marks = blockedSpan ? hidden : keep;
        for (let i = start; i < end; i++) {
          const raw = offset(i);
          if (raw >= 0) marks[raw] = 1;
        }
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
      if (enabled && prompt?.raw && !verified) {
        // 先移除原文受限片段，再剥离包装标签，并在去标签后再清理被标签割开的受限正文。
        const original = getOriginalSplit();
        for (const span of original.spans) {
          if (!isRestrictedSpan(span) || !span.text.trim() || (!original.diagnostics.length && ownThought(span))) continue;
          for (const secret of new Set([span.text, cleanProse?.(span.text).cleanedProse, span.text.replace(/<[^>]+>/g, '')])) {
            if (!secret?.trim()) continue;
            rawSecrets.push(secret);
            onWithheldText?.(secret);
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
          onWithheldText?.(span.text);
          if (span.text.trim()) result = result.replaceAll(span.text, '');
        }
      }
    }
    if (enabled && policy?.maskNearFloorParentheticalThoughts) result = result.replace(thoughts, text => {
      onWithheldText?.(text.slice(1, -1));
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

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
  | 'prompt_mismatch' | 'prompt_transform_failed' | 'continue_reasoning_prefix';

// Only internal input copies carry this capability, including the per-actor pass.
// Strip it before constructing any output message.
const promptSource = Symbol('promptSource');
type PromptInput = PromptSource & { expectedRegexed: () => string };
type MaskMessage = ChatMessage & { [promptSource]?: PromptInput };
export function withPromptSource(message: ChatMessage, source: PromptSource): MaskMessage {
  // Compute once after source verification, even when several actors share the input.
  let expected: string | undefined;
  const expectedRegexed = () => expected ??= source.transformPromptMessage(source.raw);
  return { ...message, [promptSource]: { ...source, expectedRegexed } };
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
  policy: AccessPolicy;
  /** Local validation of isolated proposals, including live messages not indexed yet. */
  onWithheldText?: (text: string) => void;
}

const thoughts = /（[^（）\r\n]*(?:暗自|心里|心想|盘算|心道|暗想)[^（）\r\n]*）/gu;

function indexedSources(world: WorldSnapshot | undefined) {
  const sources = new Map<number, SourceRevision[]>();
  const spans = new Map<string, CognitiveSpan[]>();
  if (world) {
    for (const source of world.sources.values()) {
      if (world.floorDeltaStatus.get(source.floorId) === 'stale_edit') continue;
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
  if (policy.failClosedReason) return visible;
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
  const restricted = policy.mode === 'scene_partitioned' || policy.mode === 'strict_speaker';
  const enabled = restricted && (policy.maskNearFloorExplicitTags || policy.mode === 'scene_partitioned' && policy.dualPassEnabled);
  const hasErasures = !!(world?.erasedSourceIds.size || world?.erasedContentHashes.size || erasedFloors?.size);
  const indexedWorld = enabled || hasErasures ? world : undefined;
  const { sources, spans } = indexedSources(indexedWorld);
  const visibleSpanIds = restricted && indexedWorld ? authorizedSpanIds(indexedWorld, authorityGraph, policy) : undefined;
  // ST's message.index is a visible index, not a physical floor when system messages are hidden.
  const floors = chatCopy.map((_, i) => floorIds ? floorIds[i] : i);
  const uniqueFloors = new Set(floors);
  const mappingInvalid = floors.length !== uniqueFloors.size || (floorIds && floorIds.length !== chatCopy.length)
    || (queryFloorId !== undefined && !uniqueFloors.has(queryFloorId));
  function ambiguous(floorId: number, reason: MappingFailure) {
    report.ambiguousFloorMapping = true;
    report.diagnostics.push({ code: 'ambiguous_floor_mapping', floorId, reason });
    return MASKED_FLOOR;
  }

  const replayedWholeFloors = new Set<number>();
  function mask(message: ChatMessage, floorId: number, prompt?: PromptInput) {
    const prose = prompt?.raw ?? message.mes;
    if (!prompt && (!prose.trim() || prose === MASKED_FLOOR)) return prose;
    const mapping = cleanProse?.(prose);
    const cleaned = mapping?.cleanedProse ?? prose;
    const cleanedHash = hashText(cleaned);
    const floorErased = !!erasedFloors?.has(floorId)
      || !!world?.erasedContentHashes.has(cleanedHash)
      || !!sources.get(floorId)?.some(s => world?.erasedSourceIds.has(s.id));
    if (!enabled && !floorErased) return message.mes;
    if (policy.failClosedReason) return MASKED_FLOOR;
    if (mappingInvalid || !Number.isInteger(floorId) || floorId < 0) return ambiguous(floorId, 'mapping_invalid');
    // ST's PromptReasoning.removePrefix() slices the last continue message on save.
    // Under restricted/erasure masking we can neither safely strip nor leak that reasoning prefix.
    if (prompt?.continueReasoningPrefix) return ambiguous(floorId, 'continue_reasoning_prefix');
    const role = message.is_system ? 'system' : message.is_user ? 'user' : 'assistant';
    const swipeId = message.swipe_id ?? 0;
    const matches = sources.get(floorId) ?? [];
    const source = matches.find(s => s.swipeId === swipeId && s.role === role);
    if (matches.length && (!source || matches.length !== 1)) return ambiguous(floorId, 'source_conflict');
    const indexed = source && spans.get(source.id);
    if (source && cleanedHash !== source.contentHash) {
      return ambiguous(floorId, 'content_hash_mismatch');
    }
    for (const { start, end, text } of indexed ?? []) {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start
        || end > cleaned.length || cleaned.slice(start, end) !== text) return ambiguous(floorId, 'span_mismatch');
    }
    // Proof uses the authoritative body, never a normalized or prefix-matched copy.
    // Only the separately masked body below can be replayed for delivery.
    let expected = prose;
    if (prompt) {
      try {
        expected = prompt.expectedRegexed();
      } catch {
        return ambiguous(floorId, 'prompt_transform_failed');
      }
      const prefix = prompt.reasoning?.format(expected) ?? '';
      if (message.mes !== expected && (!prefix || message.mes !== prefix + expected)) {
        return ambiguous(floorId, 'prompt_mismatch');
      }
      if (prompt.reasoning) {
        onWithheldText?.(prompt.reasoning.text);
        onWithheldText?.(prefix);
      }
    }
    const split = splitProseIntoSpans({ prose, floorId, swipeId, role, sourceId: source?.id ?? 'live_' + floorId,
      speakerName: message.name, unclosedStrategy: 'to_eof' });
    report.diagnostics.push(...split.diagnostics);
    const ownThought = (span: CognitiveSpan) => {
      if (span.role === 'user' || policy.audienceEntityIds.length !== 1 || split.diagnostics.length || !span.speakerName
        || span.perception.audience !== 'self' || !world) return false;
      const owners = [...world.entities.values()].filter(e => e.kind === 'character' &&
        [e.id, e.canonicalName, ...e.aliases].includes(span.speakerName!));
      return owners.length === 1 && owners[0].id === policy.audienceEntityIds[0];
    };
    const blocked = new Set(split.spans.filter(s => isRestrictedSpan(s) && !ownThought(s)));
    if (onWithheldText) for (const span of blocked) onWithheldText(span.text);
    report.strippedBlocks += blocked.size;
    if (!indexed?.length) {
      if (floorErased) return MASKED_FLOOR;
      // Older scrubbed revisions may only retain suppression IDs, without a source marker.
      if (source && world?.erasedSpanIds.size) {
        const original = cleaned === prose ? split : splitProseIntoSpans({ prose: cleaned, floorId, swipeId, role, sourceId: source.id });
        if (original.spans.some(span => world.erasedSpanIds.has(span.id))) return MASKED_FLOOR;
      }
    }
    let result: string;
    const delivered: CognitiveSpan[] = [];
    if (indexed?.length) {
      // Only mapped, authorized code units and intact non-cognitive wrappers may survive.
      // A deleted gap is never filled from the host message, even between two public spans.
      const keep = new Uint8Array(prose.length), hidden = new Uint8Array(prose.length);
      for (const span of blocked) hidden.fill(1, span.start, span.end);
      const offset = (i: number) => mapping ? mapping.rawOffsets[i] : i;
      for (const span of indexed) {
        const { start, end, perception } = span;
        const limitedUser = span.role === 'user' && (perception.audience !== 'scene' || perception.recipients || perception.excluded?.length);
        const denied = visibleSpanIds
          ? limitedUser || !visibleSpanIds.has(span.id) || isRestrictedSpan(span) && !ownThought(span)
          : world?.suppressedSpanIds.has(span.id) || world?.erasedSpanIds.has(span.id);
        if (denied) onWithheldText?.(span.text);
        else delivered.push(span);
        const marks = denied ? hidden : keep;
        for (let i = start; i < end; i++) {
          const raw = offset(i);
          if (raw >= 0) marks[raw] = 1;
        }
      }
      if (!delivered.length) return MASKED_FLOOR;
      for (const i of mapping?.wrapperOffsets ?? []) keep[i] = 1;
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
    }
    if (policy.maskNearFloorParentheticalThoughts) result = result.replace(thoughts, text => {
      onWithheldText?.(text.slice(1, -1));
      report.strippedBlocks++;
      return '';
    });
    // A partial privacy deletion can retain indexed excerpts on the original
    // path. Never reconstruct an erased floor from a transformed copy, or
    // resurrect a body ST already removed in full.
    const partialErasure = source?.privacyErased && indexed?.length && message.mes === prose;
    if (!result.trim() || !expected.trim() || floorErased && !partialErasure) {
      for (const span of delivered) onWithheldText?.(span.text);
      return MASKED_FLOOR;
    }
    if (prompt && result === prose) {
      result = expected;
      if (result !== prose) replayedWholeFloors.add(floorId);
    } else if (prompt) {
      try {
        result = prompt.transformPromptMessage(result);
      } catch {
        return ambiguous(floorId, 'prompt_transform_failed');
      }
    }
    for (const span of delivered) {
      if (result.includes(span.text)) report.deliveredSpanIds.push(span.id);
      else onWithheldText?.(span.text);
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
  return { maskedMessages, report, replayedWholeFloors, ...turnInput };
}

import type { FloorDelta } from '../types/graph';
import type { CognitiveSpan, Revision } from '../types/cognitive';
import { isRestrictedSpan, splitProseIntoSpans } from './cognitive/spanSplitter';
import { isMinorProseEdit } from './hash';

type ProseSource = Pick<FloorDelta, 'proseHash' | 'pairedUserProseHash'> &
  Partial<Pick<FloorDelta, 'floorId' | 'evidenceSpans' | 'revision'>> & { sourceId?: string };

function revisionSpans(revision: Revision, sourceId = revision.sourceId) {
  return revision.operations.flatMap(op => op.kind === 'upsert_span' && op.span.sourceId === sourceId ? [op.span] : [])
    .sort((a, b) => a.start - b.start);
}

function restrictedBlocks(spans: CognitiveSpan[]) {
  // 用前方公开正文的有效长度定位重复片段，忽略公开部分的标点、空白和对白切分变化。
  let offset = 0;
  return spans.flatMap(span => {
    if (isRestrictedSpan(span)) return [{ offset, span }];
    offset += span.text.replace(/[\s\p{P}]/gu, '').length;
    return [];
  });
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0, index = 0;
  while ((index = haystack.indexOf(needle, index)) >= 0) {
    count++;
    index += needle.length;
  }
  return count;
}

/** 配对哈希只判断配对是否存在。正文仍与原始抽取比较，不能逐次累积小改。 */
export function matchesProseHashes(stored: ProseSource, proseHash: string | undefined,
  pairedUserProseHash: string | undefined, currentProse?: string, pairedSwipeId?: number, currentRawProse?: string): boolean {
  if (!stored.proseHash || !!stored.pairedUserProseHash !== !!pairedUserProseHash) return false;
  // 切换 Swipe 后原配对消息已不在当前分支，即使两个分支正文完全相同。
  if (stored.pairedUserProseHash && pairedSwipeId !== undefined && stored.revision?.operations.some(op =>
    op.kind === 'register_source' && op.source.role === 'user' && op.source.swipeId !== pairedSwipeId)) return false;
  if (proseHash === undefined || stored.proseHash === proseHash) return true;
  if (currentProse === undefined) return false;
  const split = (prose: string) => splitProseIntoSpans({
    prose, role: 'assistant', floorId: stored.floorId ?? 0, swipeId: 0,
    sourceId: stored.sourceId ?? 'edit', unclosedStrategy: 'paragraph',
  }).spans;
  let original = stored.revision && revisionSpans(stored.revision, stored.sourceId);
  if (!original?.length) {
    const evidence = stored.evidenceSpans?.filter(span => span.floorId === stored.floorId)
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)).map(span => span.text).join('');
    if (!evidence) return false;
    original = split(evidence);
  }
  if (!original.length) return false;
  const current = split(currentProse);
  const before = restrictedBlocks(original), after = restrictedBlocks(current);
  if (before.length !== after.length || before.some(({ offset, span }, i) => {
    const next = after[i].span;
    return offset !== after[i].offset || span.blockTag !== next.blockTag || span.speakerName !== next.speakerName
      || span.perception.audience !== next.perception.audience || span.kind !== next.kind || span.text !== next.text;
  })) return false;
  if (currentRawProse !== undefined && currentRawProse !== currentProse) {
    const normalize = (text: string) => text.replace(/[\s\p{P}]/gu, '');
    const publicOriginal = original.filter(s => !isRestrictedSpan(s)).map(s => normalize(s.text)).join('');
    const currentNorm = current.map(s => normalize(s.text)).join('');
    const hiddenTexts = [
      ...split(currentRawProse).filter(isRestrictedSpan).map(s => s.text),
      ...[...currentRawProse.matchAll(/<(?:think|thinking)\b[^>]*>([\s\S]*?)<\/(?:think|thinking)>/gi)].map(m => m[1]),
    ];
    for (const rawHidden of hiddenTexts) {
      const body = normalize(rawHidden);
      if (body && countOccurrences(publicOriginal, body) > countOccurrences(currentNorm, body)) return false;
    }
  }
  return isMinorProseEdit(original.map(s => s.text).join(''), current.map(s => s.text).join(''));
}

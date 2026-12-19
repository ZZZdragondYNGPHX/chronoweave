import type { CognitiveSpan } from '../types/cognitive';
import type { EntityNode, EventNode, EvidenceSpan, ProjectedGraph } from '../types/graph';
import type { MemoryProfile } from '../types/settings';
import { isRestrictedSpan } from './cognitive/spanSplitter';

export interface RecallPassage {
  id: string;
  floorId: number;
  swipeId: number;
  sourceId: string;
  spanIds: string[];
  eventIds: string[];
  entityIds: string[];
  text: string;
  contextHeader: string;
}

type Owners = ReadonlyMap<string, readonly string[]>;

interface AuthorizedInput {
  spans: Iterable<EvidenceSpan>;
  events: ReadonlyMap<string, EventNode>;
  entities: ReadonlyMap<string, EntityNode>;
  world?: ProjectedGraph['world'];
  originalSpans?: ReadonlyMap<string, CognitiveSpan>;
  spanKnownBy?: Owners;
  entityKnownBy?: Owners;
  eventKnownBy?: Owners;
}

const normalized = (ids?: readonly string[]) => ids && [...new Set(ids)].sort();

/** 只读取已授权正文。world / originalSpans 仅用于证明来源、次序和感知边界。 */
export function buildAuthorizedPassages(input: AuthorizedInput): RecallPassage[] {
  const { world, spanKnownBy, events, entities } = input;
  const originalSpans = input.originalSpans ?? world?.spans;
  const rows = Array.from(input.spans, span => {
    const original = originalSpans?.get(span.id);
    const sequence = originalSpans ? original?.sequence : span.sequence;
    const sourceId = original?.sourceId ?? [span.floorId, span.swipeId, span.role].join('::');
    const p = original?.perception;
    const restricted = original && isRestrictedSpan(original);
    const selfOwner = original?.speaker ?? original?.speakerName ?? span.speaker;
    const unknownSelf = (p?.audience === 'self' && !p.recipients?.length && !selfOwner)
      || (!!originalSpans && !original);
    const owners = normalized(spanKnownBy?.get(span.id));
    const boundary = JSON.stringify([span.floorId, span.swipeId, span.role, sourceId, span.speaker,
      original?.role, original?.sceneId, restricted, original?.blockTag,
      restricted ? selfOwner : undefined, unknownSelf ? span.id : undefined,
      p?.audience, p?.channel, normalized(p?.recipients), normalized(p?.excluded), owners]);
    return { span, sequence, sourceId, owners, boundary };
  }).sort((a, b) => a.span.floorId - b.span.floorId || a.span.swipeId - b.span.swipeId
    || a.sourceId.localeCompare(b.sourceId) || (a.sequence ?? Infinity) - (b.sequence ?? Infinity));

  const passages: RecallPassage[] = [];
  let start = 0;
  while (start < rows.length) {
    const first = rows[start], { floorId, swipeId } = first.span;
    let end = start + 1, text = first.span.text;
    while (end < rows.length && text.length < 300) {
      const next = rows[end], prev = rows[end - 1];
      if (next.boundary !== first.boundary || (spanKnownBy && !first.owners?.length)
        || prev.sequence === undefined || next.sequence !== prev.sequence + 1
        || text.length + next.span.text.length > 350) break;
      text += next.span.text;
      end++;
    }
    const members = rows.slice(start, end).map(row => row.span);
    const spanIds = members.map(s => s.id);
    const visible = (map: Owners | undefined, id: string) =>
      !map || first.owners?.every(owner => map.get(id)?.includes(owner));
    const eventIds = [...new Set(members.flatMap(s => s.eventIds))].filter(id => events.has(id));
    const linked = eventIds.filter(id => visible(input.eventKnownBy, id)).map(id => events.get(id)!);
    const entityIds = [...new Set([...members.flatMap(s => s.entityIds),
      ...linked.flatMap(e => [...e.actorIds, ...e.targetIds])])].filter(id => entities.has(id));
    const cues = new Set<string>();
    for (const id of entityIds) {
      const entity = entities.get(id)!;
      if (visible(input.entityKnownBy, id) && (entity.kind === 'character' || entity.kind === 'item')) cues.add(entity.name);
    }
    for (const event of linked) if (event.sceneTag) cues.add(event.sceneTag);
    passages.push({ id: `psg::${floorId}::${first.span.id}::${spanIds.at(-1)}`, floorId, swipeId,
      sourceId: first.sourceId, spanIds, eventIds, entityIds, text, contextHeader: [...cues].join(' ') });
    start = end;
  }
  return passages;
}

/** 只展开锚点所在的连续授权窗口。任一方向遇到缺口即停，绝不截断原句。 */
export function hydrateNeighborSpans(
  anchor: EvidenceSpan, passage: RecallPassage, spans: ReadonlyMap<string, EvidenceSpan>,
  options: { memoryProfile?: MemoryProfile; needsVerbatim?: boolean; eligible: (span: EvidenceSpan) => boolean },
): EvidenceSpan[] {
  const economy = options.memoryProfile === 'economy';
  const center = passage.spanIds.indexOf(anchor.id);
  if (center < 0 || !options.eligible(anchor)) return [];
  if (economy && !options.needsVerbatim) return [anchor];
  let remaining = (economy ? 240 : 360) - anchor.text.length;
  const group = [anchor];
  for (const step of [-1, 1]) {
    for (let i = center + step; i >= 0 && i < passage.spanIds.length; i += step) {
      const span = spans.get(passage.spanIds[i]);
      if (!span || !options.eligible(span) || span.text.length > remaining) break;
      remaining -= span.text.length;
      if (step < 0) group.unshift(span);
      else group.push(span);
      if (economy) break;
    }
  }
  return group;
}

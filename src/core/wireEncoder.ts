import type { EntityNode, EventNode, GraphEdge } from '../types/graph';
import type { WireEncodeInput, WireEncodeOutput } from '../types/recall';

export function wrapWireForGuards(wireText: string): string {
  const escaped = wireText.replace(/```/g, '``\\u0060');
  return wireText ? `<memograph_memory>\n\`\`\`memograph\n${escaped}\n\`\`\`\n</memograph_memory>` : '';
}

/** Conservative cross-tokenizer upper bound: ASCII 1/char (covers LLaMA single-digit tokens), CJK ~1.5/char instead of UTF-8's inflated 3 bytes/char. */
export function estimateTokens(text: string): number {
  let units = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code <= 0x7f) units += 1;
    else if (/\p{Script=Han}/u.test(char)) units += 1.5;
    else units += 2;
  }
  return Math.ceil(units);
}
type Channel = 'bridge' | 'graph' | 'quote';
type Section = '@ARCS' | '@ENT' | '@BRIDGE' | '@STATE_EVO' | '@RECALLED_CHAIN' | '@EPISTEMIC' | '@OPEN_LOOPS' | '@VERBATIM';
interface RecordLine { key: string; section: Section; text: string; channel: Channel; id?: string; type?: 'entity' | 'event' | 'edge' | 'chapter'; sortFloor?: number }
const safe = (value: string) => JSON.stringify(value);
const epistemic = new Set(['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS', 'KNOWS']);
export function encodeWire(input: WireEncodeInput): WireEncodeOutput {
  const totalBudget = Math.max(0, Math.floor(input.budget.totalTokens));
  const sentFloors = [...new Set(input.sentFloorIds)].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let index = 0; index < sentFloors.length; index++) {
    const start = sentFloors[index];
    while (index + 1 < sentFloors.length && sentFloors[index + 1] === sentFloors[index] + 1) index++;
    const end = sentFloors[index];
    ranges.push(start === end ? `f${start}` : `f${start}-f${end}`);
  }
  const pov = input.perspective ? input.perspective.mode === 'character'
    ? ` POV: ${safe((input.perspective.entityIds ?? []).join(','))} (restricted).`
    : ' POV: omniscient; @EPISTEMIC=actor knowledge.' : '';
  const protocol = input.perspective ? 'MemoGraph Wire v1 | FACT/CLAIM/BELIEF/PLAN; historical [from,until).'
    : 'MemoGraph Wire v1 | Historical memory; FACT/CLAIM/BELIEF/PLAN differ. STATE/EPISTEMIC [from,until) is historical.';
  const header = `${protocol}${sentFloors.length ? ` Now: f${sentFloors.at(-1)}${input.timeline?.active && input.timeline.currentClock ? ` ${input.timeline.currentClock}${input.timeline.currentAnchor ? ` (${input.timeline.currentAnchor})` : ''}` : ''} (sent ${ranges.join(',')}).` : ''}${pov}\n`;
  const selected = new Map<string, RecordLine>();
  const allowed = new Set(input.truncatedFloorIds.filter(id => !input.sentFloorIds.includes(id)));
  const entities = new Map(input.entities.map(e => [e.id, e]));
  const allEvents = new Map([...input.bridgeEvents, ...input.recalledEvents].filter(e => allowed.has(e.floorId)).map(e => [e.id, e]));
  const bridgeIds = new Set(input.bridgeEvents.map(e => e.id));
  const edges = input.edges.filter(e => allowed.has(e.sourceFloor) && (entities.has(e.fromId) || allEvents.has(e.fromId)) && (entities.has(e.toId) || allEvents.has(e.toId)));
  const channelOf = (section: Section): Channel => section === '@BRIDGE' ? 'bridge' : section === '@VERBATIM' ? 'quote' : 'graph';
  const sections: Section[] = ['@ENT', '@ARCS', '@BRIDGE', '@STATE_EVO', '@RECALLED_CHAIN', '@EPISTEMIC', '@OPEN_LOOPS', '@VERBATIM'];
  const serialize = (records: Map<string, RecordLine>) => {
    const chunks = sections.map(section => {
      const rows = [...records.values()].filter(row => row.section === section);
      if (section === '@BRIDGE' || section === '@RECALLED_CHAIN') rows.sort((a, b) => (a.sortFloor ?? Infinity) - (b.sortFloor ?? Infinity) || Number(a.type === 'edge') - Number(b.type === 'edge'));
      return { section, text: rows.length ? `${section}\n${rows.map(row => row.text).join('\n')}\n` : '' };
    });
    const usage = { bridge: 0, graph: 0, quote: 0 };
    for (const chunk of chunks) usage[channelOf(chunk.section)] += estimateTokens(chunk.text);
    const headerUsed = records.size ? estimateTokens(header) : 0;
    return { text: records.size ? header + chunks.map(chunk => chunk.text).join('') : '', usage, headerUsed, total: headerUsed + usage.bridge + usage.graph + usage.quote };
  };
  const entityLine = (entity: EntityNode): RecordLine => ({ key: `entity:${entity.id}`, section: '@ENT', channel: 'graph', id: entity.id, type: 'entity', text: `${entity.id}=${safe(entity.name)}${entity.aliases.length ? ` aka=${safe(entity.aliases.join('/'))}` : ''} ${entity.kind} ${safe(entity.summary)}` });
  const eventLines = (event: EventNode): RecordLine[] => {
    const lines: RecordLine[] = [];
    const clock = input.timeline?.active ? input.timeline.floorClocks.get(event.floorId) : undefined;
    const tLabel = clock ? (clock.spanLabel ?? clock.label) : undefined;
    for (const id of new Set([...event.actorIds, ...event.targetIds])) if (entities.has(id)) lines.push(entityLine(entities.get(id)!));
    lines.push({ key: `event:${event.id}`, section: bridgeIds.has(event.id) ? '@BRIDGE' : '@RECALLED_CHAIN', channel: bridgeIds.has(event.id) ? 'bridge' : 'graph', id: event.id, type: 'event', sortFloor: event.floorId, text: `${event.id} f${event.floorId}/s${event.swipeId}${tLabel ? ` t=${safe(tLabel)}` : ''} ${event.modality} [${event.actorIds.join(',')}]->[${event.targetIds.join(',')}] ${safe(event.atom)}${event.causalNotes ? ` cause=${safe(event.causalNotes)}` : ''}${event.sceneTag ? ` scene=${safe(event.sceneTag)}` : ''}${event.mvuDiffNotes?.length ? ` MVU=${safe(event.mvuDiffNotes.join(';'))}` : ''}${event.mvuDiscrepancy ? ` MVU_CONFLICT=${safe(event.mvuDiscrepancy)}` : ''}` });
    if (event.openLoop) lines.push({ key: `loop:${event.id}`, section: '@OPEN_LOOPS', channel: 'graph', text: `${event.id} ${event.openLoop.status}${event.openLoop.resolvedAtFloor === undefined ? '' : `@f${event.openLoop.resolvedAtFloor}`} ${safe(event.openLoop.description)} trigger=${safe(event.openLoop.triggerCondition)}` });
    if (input.perspective?.mode === 'omniscient') for (const highlight of input.epistemicHighlights ?? []) {
      if (highlight.targetId !== event.id || !entities.has(highlight.actorId)) continue;
      if (highlight.status !== 'CONFLICTED' && edges.some(edge => edge.fromId === highlight.actorId && edge.toId === highlight.targetId && epistemic.has(edge.kind) && edge.kind !== 'CONCEALS')) continue;
      lines.push(entityLine(entities.get(highlight.actorId)!));
      lines.push({ key: `knowledge:${highlight.actorId}:${highlight.targetId}`, section: '@EPISTEMIC', channel: 'graph',
        text: `${highlight.actorId} perspective ${highlight.status} -> ${highlight.targetId}${highlight.label ? ` ${safe(highlight.label)}` : ''}` });
    }
    return lines;
  };
  const edgeLines = (edge: GraphEdge, visited = new Set<string>()): RecordLine[] => {
    if (visited.has(`edge:${edge.id}`)) return [];
    visited.add(`edge:${edge.id}`);
    const lines: RecordLine[] = [];
    for (const id of [edge.fromId, edge.toId]) {
      if (entities.has(id)) lines.push(entityLine(entities.get(id)!));
      else if (allEvents.has(id)) lines.push(...bundle(allEvents.get(id)!, visited));
    }
    lines.push({ key: `edge:${edge.id}`, section: edge.kind === 'STATE' ? '@STATE_EVO' : epistemic.has(edge.kind) ? '@EPISTEMIC' : '@RECALLED_CHAIN', channel: 'graph', id: edge.id, type: 'edge', sortFloor: edge.sourceFloor, text: `${edge.id} ${edge.fromId}-${edge.kind}->${edge.toId} ${safe(edge.label)}${edge.detail ? ` detail=${safe(edge.detail)}` : ''} [f${edge.validFromFloor},${edge.invalidAtFloor === undefined ? 'now' : `f${edge.invalidAtFloor}`})` });
    return lines;
  };
  const bundle = (event: EventNode, visited = new Set<string>()): RecordLine[] => {
    if (visited.has(`event:${event.id}`)) return [];
    visited.add(`event:${event.id}`);
    const lines = eventLines(event);
    const entityIds = new Set([...event.actorIds, ...event.targetIds]);
    for (const edge of edges) if ((epistemic.has(edge.kind) && [edge.fromId, edge.toId].includes(event.id)) || (edge.kind === 'STATE' && ([edge.fromId, edge.toId].includes(event.id) || (edge.sourceFloor === event.floorId && (entityIds.has(edge.fromId) || entityIds.has(edge.toId)))))) lines.push(...edgeLines(edge, visited));
    return lines;
  };
  // Preserve caller's relevance ordering across floors while sorting longer quotes first within each floor.
  const floorOrder = new Map<number, number>();
  const filteredQuotes = input.verbatimQuotes.filter(q => allowed.has(q.floorId) && q.text.trim());
  for (const q of filteredQuotes) if (!floorOrder.has(q.floorId)) floorOrder.set(q.floorId, floorOrder.size);
  const quotes = [...filteredQuotes].sort((a, b) => (floorOrder.get(a.floorId)! - floorOrder.get(b.floorId)!) || (b.text.length - a.text.length));
  const structuralKinds = new Set(['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS']);
  const emittedEdges = new Set<string>();
  const bridgeEvents = input.bridgeEvents.filter(e => allowed.has(e.floorId)).sort((a, b) => a.floorId - b.floorId);
  const graphCandidates: RecordLine[][] = [];
  for (const chapter of input.chapters ?? []) {
    if (chapter.status !== 'ok' || !allowed.has(chapter.floorEnd) || input.sentFloorIds.some(id => id >= chapter.floorStart && id <= chapter.floorEnd)) continue;
    graphCandidates.push([{ key: `chapter:${chapter.id}`, section: '@ARCS', channel: 'graph', type: 'chapter', id: chapter.id,
      text: `${chapter.id} [f${chapter.floorStart}-f${chapter.floorEnd}]${chapter.storyTimeSpan ? ` time=${safe(chapter.storyTimeSpan)}` : ''} ${safe(chapter.title)}: ${safe(chapter.summary)} changes=${safe(chapter.netStateChanges.join(';'))}` }]);
  }
  for (const event of bridgeEvents) {
    for (const edge of edges) {
      if (!structuralKinds.has(edge.kind) || emittedEdges.has(edge.id) || ![edge.fromId, edge.toId].includes(event.id)) continue;
      graphCandidates.push(edgeLines(edge));
      emittedEdges.add(edge.id);
    }
  }
  for (const event of input.recalledEvents.filter(e => allowed.has(e.floorId))) {
    graphCandidates.push(bundle(event));
    for (const edge of edges) {
      if (!structuralKinds.has(edge.kind) || emittedEdges.has(edge.id) || ![edge.fromId, edge.toId].includes(event.id)) continue;
      graphCandidates.push(edgeLines(edge));
      emittedEdges.add(edge.id);
    }
  }
  const candidates: Record<Channel, RecordLine[][]> = {
    bridge: bridgeEvents.map(event => bundle(event)),
    graph: graphCandidates.concat(edges.filter(edge => !emittedEdges.has(edge.id)).map(edge => edgeLines(edge))),
    quote: quotes.map((q, index) => [{ key: `quote:${index}`, section: '@VERBATIM', channel: 'quote', text: `f${q.floorId}${q.speaker ? ` ${safe(q.speaker)}` : ''}: ${safe(q.text)}` }]),
  };
  const ratios = { bridge: Math.max(0, input.budget.bridgeRatio), graph: Math.max(0, input.budget.graphRatio), quote: Math.max(0, input.budget.quoteRatio) };
  const ratioTotal = ratios.bridge + ratios.graph + ratios.quote || 1;
  const available = Math.max(0, totalBudget - estimateTokens(header));
  const limits = Object.fromEntries(Object.entries(ratios).map(([key, value]) => [key, Math.floor(available * value / ratioTotal)])) as Record<Channel, number>;
  const consumed = { bridge: 0, graph: 0, quote: 0 };
  const attempt = (channel: Channel, pooled: boolean) => {
    for (const candidate of candidates[channel]) {
      if (candidate.every(line => selected.has(line.key))) continue;
      const quote = channel === 'quote' ? quotes[Number(candidate[0].key.slice('quote:'.length))] : undefined;
      if (quote && quotes.some((longer, index) => longer.floorId === quote.floorId && longer.text.includes(quote.text) && selected.has(`quote:${index}`))) continue;
      const next = new Map(selected);
      // A longer quote admitted from the pooled budget replaces its earlier fragments.
      if (quote) quotes.forEach((shorter, index) => {
        if (shorter.floorId === quote.floorId && quote.text.includes(shorter.text)) next.delete(`quote:${index}`);
      });
      for (const line of candidate) if (!next.has(line.key)) next.set(line.key, line);
      const previousUsage = serialize(selected);
      const nextUsage = serialize(next);
      const cost = nextUsage.total - previousUsage.total - (previousUsage.headerUsed ? 0 : nextUsage.headerUsed);
      if (nextUsage.total <= totalBudget && (pooled || consumed[channel] + cost <= limits[channel])) {
        selected.clear();
        for (const [key, value] of next) selected.set(key, value);
        consumed[channel] += cost;
      } else if (!pooled && channel === 'graph' && nextUsage.total <= totalBudget) {
        // Do not let low-ranked small distractors consume capacity ahead of a higher-ranked candidate that fits in pooled budget.
        break;
      }
    }
  };
  for (const channel of ['bridge', 'graph', 'quote'] as const) attempt(channel, false);
  for (const channel of ['graph', 'bridge', 'quote'] as const) attempt(channel, true);
  const final = serialize(selected);
  const ids = (type: RecordLine['type'], predicate: (line: RecordLine) => boolean = () => true) => [...selected.values()].filter(line => line.type === type && predicate(line)).map(line => line.id!);
  return { wireText: final.text, humanReadableSummary: [...selected.values()].map(line => line.text).join('\n'), tokenUsage: { totalBudget, totalUsed: final.total, bridgeUsed: final.usage.bridge, graphUsed: final.usage.graph, quoteUsed: final.usage.quote, headerUsed: final.headerUsed }, ...(input.chapters?.length ? { includedChapterIds: ids('chapter') } : {}), includedEntityIds: ids('entity'), includedBridgeEventIds: ids('event', line => line.section === '@BRIDGE'), includedRecalledEventIds: ids('event', line => line.section !== '@BRIDGE'), includedEdgeIds: ids('edge') };
}

import type { EntityNode, EventNode, GraphEdge } from '../types/graph';
import type { WireEncodeInput, WireEncodeOutput } from '../types/recall';
import { classifyKnowsEdge, collectEpistemicGapTargetIds, EPISTEMIC_GAP_KINDS, isRoutineKnowsSignal } from './epistemic';
import {
  IncrementalWireBudget, selectBudgetedClosure, WIRE_SECTIONS, wireChannelOf,
  type BudgetClosureCandidate, type WireChannel as Channel, type WireRecord as RecordLine,
} from './budgetSelector';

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
const safe = (value: string) => JSON.stringify(value);
const epistemic = new Set([...EPISTEMIC_GAP_KINDS, 'KNOWS']);
export function encodeWire(input: WireEncodeInput): WireEncodeOutput {
  const marginal = input.budgetMode === 'marginal';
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
  const protocol = input.perspective ? 'ChronoWeave v1 | FACT/CLAIM/BELIEF/PLAN; historical [from,until).'
    : 'ChronoWeave v1 | Historical memory; FACT/CLAIM/BELIEF/PLAN differ. STATE/EPISTEMIC [from,until) is historical.';
  const header = `${protocol}${sentFloors.length ? ` Now: f${sentFloors.at(-1)}${input.timeline?.active && input.timeline.currentClock ? ` ${input.timeline.currentClock}${input.timeline.currentAnchor ? ` (${input.timeline.currentAnchor})` : ''}` : ''} (sent ${ranges.join(',')}).` : ''}${pov}\n`;
  const meter = new IncrementalWireBudget(header);
  const selected = meter.records;
  const allowed = new Set(input.truncatedFloorIds.filter(id => !input.sentFloorIds.includes(id)));
  const entities = new Map(input.entities.map(e => [e.id, e]));
  const allEvents = new Map([...input.bridgeEvents, ...input.recalledEvents].filter(e => allowed.has(e.floorId)
    && (!marginal || [...e.actorIds, ...e.targetIds].every(id => entities.has(id)))).map(e => [e.id, e]));
  const bridgeIds = new Set(input.bridgeEvents.map(e => e.id));
  const edges = input.edges.filter(e => allowed.has(e.sourceFloor) && (entities.has(e.fromId) || allEvents.has(e.fromId)) && (entities.has(e.toId) || allEvents.has(e.toId)));
  const gapTargetIds = marginal ? (input.epistemicGapTargetIds ?? collectEpistemicGapTargetIds(edges)) : undefined;
  const requiredByNode = new Map<string, number[]>();
  const statesByFloor = new Map<number, number[]>();
  edges.forEach((edge, index) => {
    if (edge.kind !== 'STATE' && !epistemic.has(edge.kind)) return;
    if (gapTargetIds && classifyKnowsEdge(edge, allEvents, gapTargetIds) === 'redundant_actor') return;
    for (const id of new Set([edge.fromId, edge.toId])) {
      const indices = requiredByNode.get(id) ?? [];
      indices.push(index); requiredByNode.set(id, indices);
    }
    if (edge.kind === 'STATE') {
      const indices = statesByFloor.get(edge.sourceFloor) ?? [];
      indices.push(index); statesByFloor.set(edge.sourceFloor, indices);
    }
  });
  const serialize = (records: Map<string, RecordLine>) => {
    const chunks = WIRE_SECTIONS.map(section => {
      const rows = [...records.values()].filter(row => row.section === section);
      if (section === '@BRIDGE' || section === '@RECALLED_CHAIN') rows.sort((a, b) => (a.sortFloor ?? Infinity) - (b.sortFloor ?? Infinity) || Number(a.type === 'edge') - Number(b.type === 'edge'));
      return { section, text: rows.length ? `${section}\n${rows.map(row => row.text).join('\n')}\n` : '' };
    });
    const usage = { bridge: 0, graph: 0, quote: 0 };
    for (const chunk of chunks) usage[wireChannelOf(chunk.section)] += estimateTokens(chunk.text);
    const headerUsed = records.size ? estimateTokens(header) : 0;
    return { text: records.size ? header + chunks.map(chunk => chunk.text).join('') : '', usage, headerUsed, total: headerUsed + usage.bridge + usage.graph + usage.quote };
  };
  const entityLines = new Map<string, RecordLine>();
  const entityLine = (entity: EntityNode): RecordLine => {
    let line = entityLines.get(entity.id);
    if (!line) {
      line = { key: `entity:${entity.id}`, section: '@ENT', channel: 'graph', id: entity.id, type: 'entity', text: `${entity.id}=${safe(entity.name)}${entity.aliases.length ? ` aka=${safe(entity.aliases.join('/'))}` : ''} ${entity.kind} ${safe(entity.summary)}` };
      entityLines.set(entity.id, line);
    }
    return line;
  };
  const eventLineCache = new WeakMap<EventNode, RecordLine[]>();
  const eventLines = (event: EventNode): RecordLine[] => {
    const cached = eventLineCache.get(event);
    if (cached) return [...cached];
    const lines: RecordLine[] = [];
    const clock = input.timeline?.active ? input.timeline.floorClocks.get(event.floorId) : undefined;
    const tLabel = clock ? (clock.spanLabel ?? clock.label) : undefined;
    for (const id of new Set([...event.actorIds, ...event.targetIds])) if (entities.has(id)) lines.push(entityLine(entities.get(id)!));
    lines.push({ key: `event:${event.id}`, section: bridgeIds.has(event.id) ? '@BRIDGE' : '@RECALLED_CHAIN', channel: bridgeIds.has(event.id) ? 'bridge' : 'graph', id: event.id, type: 'event', sortFloor: event.floorId, text: `${event.id} f${event.floorId}/s${event.swipeId}${tLabel ? ` t=${safe(tLabel)}` : ''} ${event.modality} [${event.actorIds.join(',')}]->[${event.targetIds.join(',')}] ${safe(event.atom)}${event.causalNotes ? ` cause=${safe(event.causalNotes)}` : ''}${event.sceneTag ? ` scene=${safe(event.sceneTag)}` : ''}${event.mvuDiffNotes?.length ? ` MVU=${safe(event.mvuDiffNotes.join(';'))}` : ''}${event.mvuDiscrepancy ? ` MVU_CONFLICT=${safe(event.mvuDiscrepancy)}` : ''}` });
    if (event.openLoop) lines.push({ key: `loop:${event.id}`, section: '@OPEN_LOOPS', channel: 'graph', text: `${event.id} ${event.openLoop.status}${event.openLoop.resolvedAtFloor === undefined ? '' : `@f${event.openLoop.resolvedAtFloor}`} ${safe(event.openLoop.description)} trigger=${safe(event.openLoop.triggerCondition)}` });
    if (input.perspective?.mode === 'omniscient') for (const highlight of input.epistemicHighlights ?? []) {
      if (highlight.targetId !== event.id || !entities.has(highlight.actorId)) continue;
      const matchingKind = highlight.status === 'KNOWN' ? 'KNOWS' : highlight.status === 'UNAWARE' ? 'UNAWARE_OF'
        : highlight.status === 'MISBELIEVED' ? 'MISBELIEVES' : undefined;
      if (matchingKind && edges.some(edge => edge.fromId === highlight.actorId && edge.toId === highlight.targetId
        && edge.invalidAtFloor === undefined && edge.kind === matchingKind)) continue;
      lines.push(entityLine(entities.get(highlight.actorId)!));
      lines.push({ key: `knowledge:${highlight.actorId}:${highlight.targetId}`, section: '@EPISTEMIC', channel: 'graph',
        text: `${highlight.actorId} perspective ${highlight.status} -> ${highlight.targetId}${highlight.label ? ` ${safe(highlight.label)}` : ''}` });
    }
    eventLineCache.set(event, lines);
    return [...lines];
  };
  const edgeLineCache = new WeakMap<GraphEdge, RecordLine>();
  const edgeLines = (edge: GraphEdge, visited = new Set<string>()): RecordLine[] => {
    if (visited.has(`edge:${edge.id}`)) return [];
    visited.add(`edge:${edge.id}`);
    const lines: RecordLine[] = [];
    for (const id of [edge.fromId, edge.toId]) {
      if (entities.has(id)) lines.push(entityLine(entities.get(id)!));
      else if (allEvents.has(id)) lines.push(...bundle(allEvents.get(id)!, visited));
    }
    let line = edgeLineCache.get(edge);
    if (!line) {
      line = { key: `edge:${edge.id}`, section: edge.kind === 'STATE' ? '@STATE_EVO' : epistemic.has(edge.kind) ? '@EPISTEMIC' : '@RECALLED_CHAIN', channel: 'graph', id: edge.id, type: 'edge', sortFloor: edge.sourceFloor, text: `${edge.id} ${edge.fromId}-${edge.kind}->${edge.toId} ${safe(edge.label)}${edge.detail ? ` detail=${safe(edge.detail)}` : ''} [f${edge.validFromFloor},${edge.invalidAtFloor === undefined ? 'now' : `f${edge.invalidAtFloor}`})` };
      edgeLineCache.set(edge, line);
    }
    lines.push(line);
    return lines;
  };
  const bundle = (event: EventNode, visited = new Set<string>()): RecordLine[] => {
    if (visited.has(`event:${event.id}`)) return [];
    visited.add(`event:${event.id}`);
    const lines = eventLines(event);
    const entityIds = new Set([...event.actorIds, ...event.targetIds]);
    const indices = new Set(requiredByNode.get(event.id));
    for (const index of statesByFloor.get(event.floorId) ?? []) {
      const edge = edges[index];
      if (entityIds.has(edge.fromId) || entityIds.has(edge.toId)) indices.add(index);
    }
    for (const index of [...indices].sort((a, b) => a - b)) lines.push(...edgeLines(edges[index], visited));
    return lines;
  };
  // Preserve caller's relevance ordering across floors while sorting longer quotes first within each floor.
  const floorOrder = new Map<number, number>();
  const filteredQuotes = input.verbatimQuotes.filter(q => allowed.has(q.floorId) && q.text.trim());
  for (const q of filteredQuotes) if (!floorOrder.has(q.floorId)) floorOrder.set(q.floorId, floorOrder.size);
  const quotes = [...filteredQuotes].sort((a, b) => (floorOrder.get(a.floorId)! - floorOrder.get(b.floorId)!) || (b.text.length - a.text.length));
  const structuralKinds = new Set(['CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS']);
  const structuralByNode = new Map<string, GraphEdge[]>();
  for (const edge of edges) if (structuralKinds.has(edge.kind)) {
    for (const id of new Set([edge.fromId, edge.toId])) {
      const related = structuralByNode.get(id) ?? [];
      related.push(edge); structuralByNode.set(id, related);
    }
  }
  const emittedEdges = new Set<string>();
  const bridgeEvents = input.bridgeEvents.filter(e => allowed.has(e.floorId) && (!marginal || allEvents.has(e.id))).sort((a, b) => a.floorId - b.floorId);
  const graphCandidates: RecordLine[][] = [];
  const roots = new Map<RecordLine[], { id: string; type: 'event' | 'edge' | 'chapter' | 'quote' }>();
  const group = (lines: RecordLine[], id: string, type: 'event' | 'edge' | 'chapter' | 'quote') => {
    roots.set(lines, { id, type }); return lines;
  };
  for (const chapter of input.chapters ?? []) {
    if (chapter.status !== 'ok' || !allowed.has(chapter.floorEnd) || input.sentFloorIds.some(id => id >= chapter.floorStart && id <= chapter.floorEnd)) continue;
    graphCandidates.push(group([{ key: `chapter:${chapter.id}`, section: '@ARCS', channel: 'graph', type: 'chapter', id: chapter.id,
      text: `${chapter.id} [f${chapter.floorStart}-f${chapter.floorEnd}]${chapter.storyTimeSpan ? ` time=${safe(chapter.storyTimeSpan)}` : ''} ${safe(chapter.title)}: ${safe(chapter.summary)} changes=${safe(chapter.netStateChanges.join(';'))}` }], chapter.id, 'chapter'));
  }
  for (const event of bridgeEvents) {
    for (const edge of structuralByNode.get(event.id) ?? []) {
      if (!structuralKinds.has(edge.kind) || emittedEdges.has(edge.id) || ![edge.fromId, edge.toId].includes(event.id)) continue;
      graphCandidates.push(group(edgeLines(edge), edge.id, 'edge'));
      emittedEdges.add(edge.id);
    }
  }
  for (const event of input.recalledEvents.filter(e => allowed.has(e.floorId) && (!marginal || allEvents.has(e.id)))) {
    graphCandidates.push(group(bundle(event), event.id, 'event'));
    for (const edge of structuralByNode.get(event.id) ?? []) {
      if (!structuralKinds.has(edge.kind) || emittedEdges.has(edge.id) || ![edge.fromId, edge.toId].includes(event.id)) continue;
      graphCandidates.push(group(edgeLines(edge), edge.id, 'edge'));
      emittedEdges.add(edge.id);
    }
  }
  const candidates: Record<Channel, RecordLine[][]> = {
    bridge: bridgeEvents.map(event => group(bundle(event), event.id, 'event')),
    graph: graphCandidates.concat(edges.filter(edge => !emittedEdges.has(edge.id)).map(edge => group(edgeLines(edge), edge.id, 'edge'))),
    quote: quotes.map((q, index) => group([{ key: `quote:${index}`, section: '@VERBATIM', channel: 'quote', text: `f${q.floorId}${q.speaker ? ` ${safe(q.speaker)}` : ''}: ${safe(q.text)}` }], `quote:${index}`, 'quote')),
  };
  const ratios = { bridge: Math.max(0, input.budget.bridgeRatio), graph: Math.max(0, input.budget.graphRatio), quote: Math.max(0, input.budget.quoteRatio) };
  const ratioTotal = ratios.bridge + ratios.graph + ratios.quote || 1;
  const available = Math.max(0, totalBudget - estimateTokens(header));
  const limits = Object.fromEntries(Object.entries(ratios).map(([key, value]) => [key, Math.floor(available * value / ratioTotal)])) as Record<Channel, number>;
  const consumed = { bridge: 0, graph: 0, quote: 0 };
  const quotesByFloor = new Map<number, number[]>();
  quotes.forEach((quote, index) => {
    const indices = quotesByFloor.get(quote.floorId) ?? [];
    indices.push(index); quotesByFloor.set(quote.floorId, indices);
  });
  const quoteReplacements = (index: number) => quotesByFloor.get(quotes[index].floorId)!
    .filter(other => quotes[index].text.includes(quotes[other].text)).map(other => `quote:${other}`);
  for (const channel of ['bridge', 'graph', 'quote'] as const) for (const candidate of candidates[channel]) meter.prepare(candidate);
  const attempt = (channel: Channel, pooled: boolean) => {
    for (const candidate of candidates[channel]) {
      if (candidate.every(line => selected.has(line.key))) continue;
      const quote = channel === 'quote' ? quotes[Number(candidate[0].key.slice('quote:'.length))] : undefined;
      if (quote && quotesByFloor.get(quote.floorId)!.some(index => quotes[index].text.includes(quote.text) && selected.has(`quote:${index}`))) continue;
      // A longer quote admitted from the pooled budget replaces its earlier fragments.
      const trial = meter.preview(candidate, quote ? quoteReplacements(Number(candidate[0].key.slice('quote:'.length))) : []);
      const cost = trial.deltaTokens - (selected.size ? 0 : trial.headerUsed);
      if (trial.total <= totalBudget && (pooled || consumed[channel] + cost <= limits[channel])) {
        meter.commit(trial);
        consumed[channel] += cost;
      } else if (!pooled && channel === 'graph' && trial.total <= totalBudget) {
        // Do not let low-ranked small distractors consume capacity ahead of a higher-ranked candidate that fits in pooled budget.
        break;
      }
    }
  };
  let budgetDiagnostics: WireEncodeOutput['budgetDiagnostics'];
  if (marginal) {
    const edgeMap = new Map(edges.map(edge => [edge.id, edge]));
    const protectedEdgePriority = (edge: GraphEdge) => {
      if (edge.invalidAtFloor !== undefined || (edge.kind !== 'STATE' && !epistemic.has(edge.kind))) return 2;
      return gapTargetIds && isRoutineKnowsSignal(classifyKnowsEdge(edge, allEvents, gapTargetIds)) ? 2 : 3;
    };
    const scores = input.candidateScores;
    const hierarchy = input.hierarchyPlan;
    const maxEventScore = Math.max(Number.EPSILON, ...[...allEvents.keys()].map(id => scores?.get(id) ?? 0));
    const normalizedScore = (id: string, fallback: number) => scores?.has(id) ? Math.max(0, scores.get(id)!) : fallback;
    // A bridge dependency closes over its chronological suffix: no holes or partial groups.
    const closeBridge = (lines: RecordLine[]) => {
      const closed = new Map(lines.map(line => [line.key, line]));
      let earliest = Infinity;
      for (;;) {
        const nextEarliest = Math.min(earliest, ...[...closed.values()]
          .filter(line => line.section === '@BRIDGE' && line.type === 'event').map(line => line.sortFloor!));
        if (nextEarliest === earliest) break;
        earliest = nextEarliest;
        for (const candidate of candidates.bridge) {
          if (allEvents.get(roots.get(candidate)!.id)!.floorId < earliest) continue;
          for (const line of candidate) closed.set(line.key, line);
        }
      }
      return [...closed.values()];
    };
    const closureCandidates: BudgetClosureCandidate[] = [];
    for (const channel of ['bridge', 'graph', 'quote'] as const) for (const original of candidates[channel]) {
      const root = roots.get(original)!;
      const lines = closeBridge(original);
      const event = root.type === 'event' ? allEvents.get(root.id) : undefined;
      const edge = root.type === 'edge' ? edgeMap.get(root.id) : undefined;
      const quoteIndex = root.type === 'quote' ? Number(root.id.slice('quote:'.length)) : undefined;
      const quote = quoteIndex === undefined ? undefined : quotes[quoteIndex];
      const fallback = event ? 1 + event.salience * 0.1 : edge ? 0.3 : 0.7;
      let relevance = normalizedScore(root.id, fallback);
      if (event && scores?.has(root.id)) relevance /= maxEventScore;
      if (quote) relevance = normalizedScore(`quote:${quote.floorId}:${quote.text}`, 0.5);
      relevance *= hierarchy?.scoreMultipliers.get(root.id) ?? 1;
      if (quote && hierarchy) relevance *= hierarchy.preferredGranularity === 'evidence' ? 1.2 : 0.7;
      // Reserve only the contiguous suffix whose complete dependencies fit the
      // bridge allocation. Older rows can still compete for unused pooled tokens.
      const reservedBridge = channel === 'bridge' && meter.preview(lines).total - meter.headerTokens <= limits.bridge;
      if (channel === 'bridge') relevance = Math.max(relevance, 0.3);
      const protectedPriority = edge && input.protectedEdgeIds?.has(root.id)
        ? protectedEdgePriority(edge)
        : event && input.protectedEventIds?.has(root.id) ? 2
          : root.type === 'chapter' && hierarchy?.preferredGranularity === 'chapter' && relevance > 0 ? 2
            : reservedBridge ? 1 : 0;
      const sceneId = event && hierarchy?.eventSceneIds.get(event.id);
      closureCandidates.push({
        id: `${root.type}:${root.id}`, channel, lines, relevance,
        coverage: event ? [`event:${event.id}`, ...(sceneId ? [sceneId] : [])]
          : quote ? [`quote:${quote.floorId}`] : root.type === 'chapter' ? [`chapter:${root.id}`] : [],
        dependencySupport: lines.filter(line => line.type === 'entity').map(line => line.key),
        redundancy: event ? [`atom:${event.atom.replace(/\s+/g, '').toLowerCase()}`] : [],
        protectedPriority, protectedIds: protectedPriority ? [root.id] : [],
        requiredKeys: [root.type === 'quote' ? root.id : `${root.type}:${root.id}`],
        ...(quoteIndex === undefined ? {} : {
          replaces: quoteReplacements(quoteIndex),
          supersededBy: [...quotesByFloor.get(quote!.floorId)!.filter(index => index !== quoteIndex
            && (quotes[index].text.length > quote!.text.length || index < quoteIndex)
            && quotes[index].text.includes(quote!.text)).map(index => `quote:${index}`),
          ...[...allEvents.values()].filter(event => event.floorId === quote!.floorId
            && event.atom.includes(quote!.text)).map(event => `event:${event.id}`)],
        }),
        hierarchyPenalty: hierarchy ? records => {
          if (event && !hierarchy.exemptEventIds.has(event.id)
            && hierarchy.eventChapterIds.get(event.id)?.some(id => records.has(`chapter:${id}`))) return relevance * 0.9;
          if (root.type === 'chapter') {
            const covered = hierarchy.chapterEventIds.get(root.id) ?? [];
            const overlap = covered.filter(id => records.has(`event:${id}`)).length / Math.max(1, covered.length);
            if (overlap >= 0.6) return relevance + 0.5;
          }
          return 0;
        } : undefined,
      });
    }
    budgetDiagnostics = selectBudgetedClosure({ meter, candidates: closureCandidates, totalBudget, limits }).diagnostics;
  } else {
    for (const channel of ['bridge', 'graph', 'quote'] as const) attempt(channel, false);
    for (const channel of ['graph', 'bridge', 'quote'] as const) attempt(channel, true);
  }
  const final = serialize(selected);
  const includedSpanIds = quotes.flatMap((quote, index) =>
    quote.spanId && selected.has('quote:' + index) ? [quote.spanId] : []);
  if (final.total !== meter.total || final.total > totalBudget) throw new Error('Wire token accounting invariant failed');
  const ids = (type: RecordLine['type'], predicate: (line: RecordLine) => boolean = () => true) => [...selected.values()].filter(line => line.type === type && predicate(line)).map(line => line.id!);
  return { ...(budgetDiagnostics ? { budgetDiagnostics } : {}), wireText: final.text, humanReadableSummary: [...selected.values()].map(line => line.text).join('\n'), tokenUsage: { totalBudget, totalUsed: final.total, bridgeUsed: final.usage.bridge, graphUsed: final.usage.graph, quoteUsed: final.usage.quote, headerUsed: final.headerUsed },
    ...(includedSpanIds.length ? { includedSpanIds } : {}),
    ...(input.chapters?.length ? { includedChapterIds: ids('chapter') } : {}), includedEntityIds: ids('entity'), includedBridgeEventIds: ids('event', line => line.section === '@BRIDGE'), includedRecalledEventIds: ids('event', line => line.section !== '@BRIDGE'), includedEdgeIds: ids('edge') };
}

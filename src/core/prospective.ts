import type { EventNode, ProjectedGraph } from '../types/graph';
import { normalizeForIndex, tokenizeText } from './tokenizer';
import { sliceProjectedGraphAsOfFloor } from './temporal';

export interface ProspectiveOptions {
  asOfFloor?: number;
  sentFloorIds?: readonly number[];
}
export interface ProspectiveEntry {
  eventId: string;
  loopId: string;
  event: EventNode;
  entityIds: Set<string>;
  tokens: Set<string>;
  text: string;
  scene?: string;
  clock?: { phase: number; day: number; slot?: string };
}
export interface ProspectiveIndex {
  entries: ProspectiveEntry[];
  graph: ProjectedGraph;
}
export interface ProspectiveTriggerInput {
  queryText: string;
  recentTexts?: readonly string[];
  activeEntityIds?: Iterable<string>;
  sceneTag?: string;
  eventIds?: Iterable<string>;
  loopIds?: Iterable<string>;
}

export function buildProspectiveIndex(graph: ProjectedGraph, options: ProspectiveOptions = {}): ProspectiveIndex {
  const projected = options.asOfFloor === undefined ? graph : sliceProjectedGraphAsOfFloor(graph, options.asOfFloor);
  const sent = new Set(options.sentFloorIds ?? []);
  const entries: ProspectiveEntry[] = [];
  for (const original of projected.events.values()) {
    if (sent.has(original.floorId) || !original.openLoop) continue;
    let event = original;
    if (original.openLoop.resolvedAtFloor !== undefined && sent.has(original.openLoop.resolvedAtFloor)) {
      const { resolvedAtFloor: _, ...loop } = original.openLoop;
      event = { ...original, openLoop: { ...loop, status: 'open' } };
    }
    if (event.openLoop!.status !== 'open') continue;
    const text = [event.openLoop!.description, event.openLoop!.triggerCondition, ...(event.retrievalCues?.implicitCues ?? [])].join(' ');
    entries.push({ eventId: event.id, loopId: event.openLoop!.id, event,
      entityIds: new Set([...event.actorIds, ...event.targetIds]),
      tokens: new Set(tokenizeText(text).tokens), text: normalizeForIndex(text), scene: event.sceneTag,
      clock: projected.timeline?.floorClocks.get(event.floorId) });
  }
  return { entries, graph: projected };
}

/** Scores are recommendations only. No authoritative loop state is mutated. */
export function scoreProspectiveTriggers(index: ProspectiveIndex, input: ProspectiveTriggerInput): Map<string, number> {
  const text = normalizeForIndex([input.queryText, ...(input.recentTexts ?? [])].join(' '));
  const tokens = new Set(tokenizeText(text).tokens);
  const activeIds = new Set(input.activeEntityIds ?? []);
  for (const entity of index.graph.entities.values()) if ([entity.name, ...entity.aliases].some(name => name.length > 1 && text.includes(normalizeForIndex(name)))) activeIds.add(entity.id);
  const eventIds = new Set(input.eventIds ?? []), loopIds = new Set(input.loopIds ?? []);
  const scores = new Map<string, number>();
  const now = [...(index.graph.timeline?.floorClocks.values() ?? [])].sort((a, b) => b.floorId - a.floorId)[0];
  for (const entry of index.entries) {
    let matches = 0;
    for (const token of entry.tokens) if (tokens.has(token)) matches += token.length > 1 ? 1 : 0.15;
    const lexical = matches / Math.max(1, Math.sqrt(entry.tokens.size));
    const entityMatches = [...entry.entityIds].filter(id => activeIds.has(id)).length;
    const exact = eventIds.has(entry.eventId) || loopIds.has(entry.loopId);
    const scene = Boolean(entry.scene && (input.sceneTag === entry.scene || text.includes(normalizeForIndex(entry.scene))));
    const condition = normalizeForIndex(entry.event.openLoop!.triggerCondition);
    let time = 0;
    if (now && entry.clock && now.phase === entry.clock.phase) {
      const day = condition.match(/(?:第|d)(\d+)(?:天|日)?/i);
      const relative = condition.match(/(\d+)(?:天|日)后/);
      if (day && now.day === Number(day[1])) time += 0.8;
      if (relative && now.day - entry.clock.day >= Number(relative[1])) time += 0.8;
      if (/明[天日]|次日/.test(condition) && now.day === entry.clock.day + 1) time += 0.8;
      if (now.slot && condition.includes(now.slot)) time += 0.4;
    }
    if (index.graph.timeline?.currentAnchorLabel && condition.includes(normalizeForIndex(index.graph.timeline.currentAnchorLabel))) time += 0.8;
    // Entity overlap alone cannot distinguish two promises made by the same person.
    if (!exact && lexical < 0.25 && !scene && time === 0) continue;
    const score = 2 * lexical + Math.min(0.6, entityMatches * 0.2) + Number(scene) * 0.7 + time
      + Math.max(0, Math.min(1, entry.event.salience)) * 0.2 + Number(exact) * 4;
    if (score >= 0.8) scores.set(entry.eventId, score);
  }
  return new Map([...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

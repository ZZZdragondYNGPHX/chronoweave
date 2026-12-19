import { maxBy } from './maxBy';
import type { Attitude, CommitmentRecord } from '../types/cognitive';
import type { ProjectedCovenantState } from '../types/covenant';
import type { ProjectedGraph } from '../types/graph';
import { isParticipantVisibleToAudience, visibleCovenantSignal } from './covenantEngine';
import { filterByPerspective } from './epistemic';
import { sliceProjectedGraphAsOfFloor } from './temporal';

export interface ActorStyleExemplar {
  actorId: string;
  floorId: number;
  sequence: number;
  kind: 'dialogue' | 'action';
  quote: string;
  salience: number;
}
export interface RelationshipTrajectory {
  actorId: string;
  otherEntityId: string;
  otherName: string;
  activeCovenantTitles: string[];
  activeCommitments: CommitmentRecord[];
  metaAttitudes: Array<{ claimId: string; assumed: Attitude | 'unaware' }>;
  recentInteractionFloors: number[];
  trustSignals: string[];
}
export interface L2ActorConsolidation {
  actorId: string;
  actorName: string;
  styleExemplars: ActorStyleExemplar[];
  relationships: RelationshipTrajectory[];
  commitments: CommitmentRecord[];
  /** 可见材料的最后叙事楼层，不能用墙钟或私密来源的更新时间。 */
  updatedAt: number;
}
export interface L2ConsolidationSummary {
  chatId: string;
  snapshotRevision?: string | number;
  actors: L2ActorConsolidation[];
  updatedAt: number;
}
export interface L2Options { asOfFloor?: number; maxExemplars?: number }

export function consolidateL2ForAudience(graph: ProjectedGraph, covenants: ProjectedCovenantState | null | undefined,
  audienceEntityIds: readonly string[], options: L2Options & { targetActorId?: string } = {}): L2ActorConsolidation[] {
  if (options.asOfFloor !== undefined) graph = sliceProjectedGraphAsOfFloor(graph, options.asOfFloor, { preserveDeletions: true });
  const { world } = graph;
  if (!world || !audienceEntityIds.length) return [];
  const resolve = (id: string) => world.mergedEntities.get(id) ?? id;
  const audience = [...new Set(audienceEntityIds.map(resolve))];
  if (audience.some(id => world.entities.get(id)?.kind !== 'character')) return [];
  const visible = filterByPerspective(graph, { mode: 'character', entityIds: audience }, {
    events: [...graph.events.values()], edges: [...graph.edges.values()], spans: [...graph.spans.values()],
  });
  const view = visible.actorView!, visibleSpanIds = visible.visibleSpanIds!;
  const erased = new Set<string>();
  const erasedFloors = new Set([...world.erasedSourceIds].map(id => world.sources.get(id)?.floorId));
  const erasedMeta = new Set<string>();
  const salience = new Map<string, number>();
  for (const a of world.assertions.values()) {
    if (a.scope.kind !== 'world' && !audience.includes(a.scope.holder)) continue;
    const removed = world.erasedSourceIds.has(a.acquiredAt.sourceId) || a.evidence.some(id => world.erasedSpanIds.has(id));
    if (a.scope.kind === 'meta') {
      if (removed) erasedMeta.add(a.claim);
      continue;
    }
    if (removed) erased.add(a.claim);
    if (!view.claims.has(a.claim)) continue;
    for (const id of a.evidence) salience.set(id, Math.max(salience.get(id) ?? 0, world.claims.get(a.claim)?.salience ?? 0.5));
  }
  const events = visible.events!.filter(e => !erased.has(e.id) && view.claims.has(e.id));
  const eventIds = new Set(events.map(e => e.id));
  const edgeIds = new Set(visible.edges!.map(e => e.id));
  const canSee = (id: string) => eventIds.has(id);
  const known = new Set([...audience, ...view.entities.keys(), ...events.flatMap(e => [...e.actorIds, ...e.targetIds])]);
  const targets = options.targetActorId === undefined ? [...known].sort() : [resolve(options.targetActorId)];
  const through = options.asOfFloor ?? graph.activeFloorSwipes.at(-1)?.floorId ?? 0;
  const allowedSpans = new Set(visible.spans!.map(s => s.id));
  const exemplars = new Map<string, ActorStyleExemplar[]>();
  const sequences = new Map<number, number>();
  for (const id of visibleSpanIds) {
    const s = world.spans.get(id);
    if (!s || world.suppressedSpanIds.has(id) || world.erasedSpanIds.has(id) || world.erasedSourceIds.has(s.sourceId)
      || graph.spans.has(id) && !allowedSpans.has(id)) continue;
    const sequence = sequences.get(s.floorId) ?? 0;
    sequences.set(s.floorId, sequence + 1);
    if (!s.speaker || (s.kind !== 'dialogue' && s.kind !== 'action')) continue;
    const quote = Array.from(s.text.trim()).slice(0, 120).join('').trim();
    if (!quote) continue;
    const rows = exemplars.get(s.speaker) ?? [];
    rows.push({ actorId: s.speaker, floorId: s.floorId, sequence, kind: s.kind, quote, salience: salience.get(id) ?? 0.5 });
    exemplars.set(s.speaker, rows);
  }
  return targets.filter(id => known.has(id) && world.entities.get(id)?.kind === 'character').map(actorId => {
    const name = (id: string) => view.entities.get(id)?.knownName ?? id;
    const seen = new Set<string>();
    const styleExemplars = (exemplars.get(actorId) ?? [])
      .sort((a, b) => b.salience - a.salience || b.floorId - a.floorId || a.sequence - b.sequence)
      .filter(row => !seen.has(row.quote) && seen.add(row.quote)).slice(0, Math.max(0, options.maxExemplars ?? 5));
    const commitments: CommitmentRecord[] = [];
    const relations = new Map<string, RelationshipTrajectory>();
    function relation(otherEntityId: string) {
      let row = relations.get(otherEntityId);
      if (!row) {
        row = { actorId, otherEntityId, otherName: name(otherEntityId), activeCovenantTitles: [],
          activeCommitments: [], metaAttitudes: [], recentInteractionFloors: [], trustSignals: [] };
        relations.set(otherEntityId, row);
      }
      return row;
    }
    const signal = (row: RelationshipTrajectory, text: string) => {
      if (!row.trustSignals.includes(text)) row.trustSignals.push(text);
    };
    let updatedAt = maxBy(styleExemplars, s => s.floorId, 0);
    for (const event of events) {
      const participants = new Set([...event.actorIds, ...event.targetIds]);
      if (!participants.delete(actorId)) continue;
      updatedAt = Math.max(updatedAt, event.floorId);
      const source = world.commitments.get(event.id);
      let commitment: CommitmentRecord | undefined;
      if (source && event.openLoop) {
        const { resolvedAtFloor, supersededByClaimId, ...base } = source;
        commitment = event.openLoop.status === 'open' || resolvedAtFloor === undefined
          ? { ...base, status: 'pending' } : { ...source };
        commitments.push(commitment);
      }
      for (const id of participants) {
        const row = relation(id);
        row.recentInteractionFloors.push(event.floorId);
        if (commitment) {
          row.activeCommitments.push(commitment);
          signal(row, commitment.status === 'pending' ? '存在待履行承诺'
            : commitment.status === 'fulfilled' ? '已完成共同承诺' : '存在未竟或变卦承诺');
        }
      }
    }
    for (const { scope, claim } of view.meta) {
      if (scope.kind !== 'meta' || scope.holder !== actorId || erased.has(claim) || erasedMeta.has(claim) || !view.claims.has(claim)) continue;
      const row = relation(scope.subject);
      row.metaAttitudes.push({ claimId: claim, assumed: scope.assumed });
      if (scope.assumed === 'suspects' || scope.assumed === 'suspends') signal(row, '二阶心智存在怀疑/防备');
      if (scope.assumed === 'rejects') signal(row, '存在误解或否决信号');
    }
    for (const record of covenants?.covenants.values() ?? []) {
      if (record.vetoed || record.source && erasedFloors.has(record.source.floorId) || ['broken', 'retired'].includes(record.lifecycle)
        || !record.sourceEventIds.every(canSee) || record.requiredStateEdgeIds?.some(id => !edgeIds.has(id))) continue;
      const participants = record.participants.filter(p => isParticipantVisibleToAudience(record, p, audience, canSee, through));
      const informed = participants.filter(p => (p.status === 'originator' || p.status === 'learned')
        && (!audience.includes(p.entityId) && p.status !== 'originator' || !p.sourceEventId || canSee(p.sourceEventId)));
      if (![...audience, actorId].every(id => informed.some(p => p.entityId === id))
        || !visibleCovenantSignal(record, audience, canSee)) continue;
      const history = record.history.filter(h => h.floorId <= through
        && [h.actorId, h.responderId].every(id => !id || participants.some(p => p.entityId === id))
        && (h.evidenceEventId ? canSee(h.evidenceEventId)
        : audience.every(id => id === h.actorId || id === h.responderId)));
      for (const other of informed) {
        if (other.entityId === actorId || !known.has(other.entityId)) continue;
        const row = relation(other.entityId);
        if (!row.activeCovenantTitles.includes(record.title)) row.activeCovenantTitles.push(record.title);
        signal(row, '存在活跃默契');
        const latest = history.filter(h => ['initiated', 'answered', 'refused', 'missed', 'intercepted'].includes(h.outcome)).at(-1);
        if (latest?.outcome === 'initiated') signal(row, '默契待回应');
        else if (latest) signal(row, '曾触发默契余波');
        if (latest?.outcome === 'refused') signal(row, '存在误解或否决信号');
      }
    }
    const relationships = [...relations.values()].sort((a, b) => a.otherEntityId.localeCompare(b.otherEntityId));
    for (const row of relationships) row.recentInteractionFloors = [...new Set(row.recentInteractionFloors)].sort((a, b) => b - a).slice(0, 10);
    return structuredClone({ actorId, actorName: name(actorId), styleExemplars, relationships, commitments, updatedAt });
  });
}

export function consolidateL2ForDirector(graph: ProjectedGraph, covenants: ProjectedCovenantState | null | undefined,
  options: L2Options = {}): L2ConsolidationSummary {
  if (options.asOfFloor !== undefined) graph = sliceProjectedGraphAsOfFloor(graph, options.asOfFloor, { preserveDeletions: true });
  const actors = [...graph.entities.values()].filter(e => e.kind === 'character').flatMap(e =>
    consolidateL2ForAudience(graph, covenants, [e.id], { targetActorId: e.id, maxExemplars: options.maxExemplars }));
  return { chatId: graph.chatId, actors, updatedAt: graph.activeFloorSwipes.at(-1)?.floorId ?? 0 };
}

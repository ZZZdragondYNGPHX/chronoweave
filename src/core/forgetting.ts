import { projectGraphFromWorld, type WorldSnapshot } from './cognitive';
import { filterByPerspective } from './epistemic';
import { isPendingLoop, type EventNode } from '../types/graph';

export type ForgettingSemantic = 'recency_decay' | 'actor_fuzziness' | 'character_amnesia'
  | 'agm_belief_revision' | 'user_delete_privacy_erase';

export function computeRecencySalienceFactor(event: Pick<EventNode, 'salience'>, far: boolean, protectedEvent: boolean) {
  return far && !protectedEvent && event.salience < 0.35 ? 0.7 : 1;
}

export function actorPendingCommitments(world: WorldSnapshot, actorId: string, currentFloor: number) {
  if (!world.commitments.size) return new Set<string>();
  const graph = projectGraphFromWorld(world);
  const view = filterByPerspective(graph, { mode: 'character', entityIds: [actorId] }, { asOfFloor: currentFloor });
  return new Set([...view.authorizedLoops ?? []].flatMap(([id, loop]) => isPendingLoop(loop) ? [id] : []));
}

// 每个切面只索引一次，排序时不反复扫描观察历史。其他角色的提及不会刷新本人的记忆。
export function actorMemoryFuzzinessIndex(world: WorldSnapshot, actorId: string, currentFloor: number,
  pending: ReadonlySet<string> = actorPendingCommitments(world, actorId, currentFloor)) {
  const actor = world.mergedEntities.get(actorId) ?? actorId;
  const last = new Map<string, number>(), protectedClaims = new Set<string>();
  const note = (id: string, floor: number) => {
    if (floor <= currentFloor) last.set(id, Math.max(last.get(id) ?? 0, floor));
  };
  for (const a of world.assertions.values()) {
    if (a.scope.kind !== 'belief' || a.scope.holder !== actor) continue;
    note(a.claim, a.acquiredAt.floorOrder);
    if (world.pins.has(a.id)) protectedClaims.add(a.claim);
  }
  for (const o of world.observations.values()) {
    if (o.observer !== actor || world.erasedSourceIds.has(o.at.sourceId)
      || o.evidence.some(id => world.suppressedSpanIds.has(id) || world.erasedSpanIds.has(id))) continue;
    if (o.at.floorOrder > (world.amnesiaCutoffs.get(actor)?.get(o.claim)?.floorOrder ?? -1)) note(o.claim, o.at.floorOrder);
  }
  for (const slot of world.stateSlots.values()) if (slot.scope === 'belief:' + actor) protectedClaims.add(slot.claim);
  return (claimId: string) => {
    const floor = last.get(claimId), claim = world.claims.get(claimId);
    if (!claim || floor === undefined) return 1;
    if (world.pins.has(claimId) || protectedClaims.has(claimId) || ('locked' in claim && claim.locked)
      || pending.has(claimId)) return 0;
    const age = Math.max(0, currentFloor - floor - 5);
    const salience = Math.min(1, Math.max(0, claim.salience ?? 0.5));
    return age / (age + 40) * (1 - 0.8 * salience);
  };
}

export function computeActorMemoryFuzziness(world: WorldSnapshot, actorId: string, claimId: string, currentFloor: number) {
  return actorMemoryFuzzinessIndex(world, actorId, currentFloor)(claimId);
}

export function describeBeliefRevisionState(world: WorldSnapshot, actorId: string, claimId: string) {
  const actor = world.mergedEntities.get(actorId) ?? actorId;
  const history = [...world.assertionHistory.values()].flatMap(a => {
    if (a.claim !== claimId || a.scope.kind !== 'belief' || a.scope.holder !== actor) return [];
    return [{ assertionId: a.id, attitude: a.scope.attitude, acquiredAt: { ...a.acquiredAt },
      active: world.assertions.has(a.id), supersededAt: structuredClone(world.supersededAt.get(a.id)),
      retractionReason: world.retractions.get(a.id)?.reason }];
  });
  return { actorId: actor, claimId, history, active: history.find(row => row.active),
    revised: history.some(row => row.supersededAt && !row.retractionReason) };
}

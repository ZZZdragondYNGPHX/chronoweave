import { maxBy } from './maxBy';
import { compileDeltaToRevision, projectWorld, projectGraphFromWorld, isKnowledgeQualifier, requiredKnowledgeClaims, RevisionWriter, type ClaimId, type Revision, type WorldSnapshot } from './cognitive';
import type { ContinuityAlert } from '../types/covenant';
import { hashJson } from './hash';
import { matchesProseHashes } from './proseValidity';
import { createEmptyManualOverrides } from '../types/graph';
import type { AlertGuessBelief, AlertKnowledgeGrant, FloorDelta, FloorDeltaStatus, GraphEdge, ManualGraphOverrides, ProjectedGraph } from '../types/graph';

export function isFloorDeltaValid<T extends Pick<FloorDelta, 'proseHash' | 'status'>>(delta: T | null | undefined): delta is T {
  return !!delta && delta.proseHash !== '' && delta.status !== 'error' && delta.status !== 'pending';
}

export function effectiveFloorDeltaStatus(delta: Pick<FloorDelta, 'proseHash' | 'status'> | null | undefined): FloorDeltaStatus {
  if (!delta) return 'unextracted';
  if (delta.status === 'error' || delta.status === 'pending') return delta.status;
  if (delta.proseHash === '') return 'stale_edit';
  return 'ok';
}

const beforeGrant = new WeakMap<GraphEdge, GraphEdge>();
export function getEdgeBeforeAlertGrant(edge: GraphEdge): GraphEdge {
  return beforeGrant.get(edge) ?? edge;
}
export interface ProjectionOptions {
  /** 当前活动正文的哈希用于判定同一 Swipe 的来源是否仍然有效。 */
  currentProse?: ReadonlyMap<number, string>;
  currentRawProse?: ReadonlyMap<number, string>;
  currentProseHashes?: ReadonlyMap<number, string>;
  /** Extracted branch identity remains stable until re-extraction. */
  branchProseHashes?: ReadonlyMap<number, string>;
  currentPairedUserProseHashes?: ReadonlyMap<number, string>;
  /** Host role for legacy deltas with neither a source revision nor same-floor spans. */
  userFloorIds?: ReadonlySet<number>;
  hiddenFloorIds?: ReadonlySet<number>;
  entityOnlyFloors?: ReadonlySet<number>;
  branchFloorSwipes?: ProjectedGraph['activeFloorSwipes'];
  /** Delta provenance outside a historical slice, keyed by floor and Swipe. */
  branchDeltaHashes?: ReadonlyMap<string, string>;
}

// Runtime-only provenance permits exact historical replay without changing persisted nodes.
const projectionSources = new WeakMap<ProjectedGraph, {
  chatId: string; activeFloorSwipes: ProjectedGraph['activeFloorSwipes']; deltas: FloorDelta[];
  manualOverrides: ManualGraphOverrides; options: ProjectionOptions;
  activeAlertGrants?: Map<string, AlertKnowledgeGrant>;
  confirmedRestatements?: Map<ClaimId, GraphEdge[]>;
  projectedFloorEventIds?: Map<number, Set<string>>;
  skippedEventFloors?: Set<number>;
}>();
export const getProjectionSource = (graph: ProjectedGraph) => projectionSources.get(graph);
export function inheritProjectionSource(target: ProjectedGraph, source: ProjectedGraph): void {
  const provenance = projectionSources.get(source);
  if (provenance) projectionSources.set(target, provenance);
}

export function resolveMergedEntityId(id: string, merged: ReadonlyMap<string, string> | Record<string, string> = {}): string {
  const visited: string[] = [];
  const next = (key: string) => typeof merged.get === 'function' ? merged.get(key)
    : Object.hasOwn(merged, key) ? (merged as Record<string, string>)[key] : undefined;
  while (next(id) && !visited.includes(id)) { visited.push(id); id = next(id)!; }
  return visited.includes(id) ? [...visited.slice(visited.indexOf(id))].sort()[0] : id;
}

export function stampRestatementDependencies(
  revision: Revision,
  dependencies: ReadonlyMap<ClaimId, ReadonlySet<ClaimId>>,
  evidenceSpans?: ReadonlyArray<{ id: string; eventIds: string[] }>,
): Revision {
  if (!dependencies.size) return revision;
  const triggerSpans = new Map<ClaimId, Set<string>>();
  for (const triggerId of dependencies.keys()) triggerSpans.set(triggerId, new Set());
  const claimSpans = new Map<ClaimId, Set<string>>();
  for (const op of revision.operations) {
    if (op.kind !== 'assert') continue;
    const set = claimSpans.get(op.value.claim) ?? new Set<string>();
    for (const spanId of op.value.evidence) set.add(spanId);
    claimSpans.set(op.value.claim, set);
    const tSet = triggerSpans.get(op.value.claim);
    if (tSet) for (const spanId of op.value.evidence) tSet.add(spanId);
  }
  for (const span of evidenceSpans ?? []) {
    for (const eventId of span.eventIds) {
      const spans = triggerSpans.get(eventId);
      if (span.eventIds.length === 1) spans?.add(span.id);
      else spans?.delete(span.id);
    }
  }
  const expanded = new Map<ClaimId, Set<ClaimId>>();
  const add = (claimId: ClaimId, prereqs: Iterable<ClaimId>) => {
    const set = expanded.get(claimId) ?? new Set<ClaimId>();
    for (const id of prereqs) if (id && id !== claimId) set.add(id);
    if (set.size) expanded.set(claimId, set);
  };
  for (const [triggerId, prereqs] of dependencies) add(triggerId, prereqs);
  // 同源派生出的身份/状态命题若完全依赖违规复述片段，必须继承相同的认知前置依赖。
  for (const op of revision.operations) {
    if (op.kind !== 'upsert_claim' || op.claim.predicate === 'event') continue;
    const spans = claimSpans.get(op.claim.id);
    if (!spans?.size) continue;
    for (const [triggerId, prereqs] of dependencies) {
      const tSpans = triggerSpans.get(triggerId);
      if (tSpans?.size && [...spans].every(id => tSpans.has(id))) add(op.claim.id, prereqs);
    }
  }
  if (!expanded.size) return revision;
  return {
    ...revision,
    operations: revision.operations.map(op => {
      if (op.kind !== 'upsert_claim') return op;
      const required = expanded.get(op.claim.id);
      if (!required) return op;
      const merged = new Set<ClaimId>(required);
      for (const id of requiredKnowledgeClaims(op.claim)) if (id !== op.claim.id) merged.add(id);
      const qualifiers = { ...op.claim.qualifiers };
      for (const key of Object.keys(qualifiers)) {
        if (isKnowledgeQualifier(key)) delete qualifiers[key];
      }
      [...merged].sort().forEach((value, index) => {
        qualifiers[index ? 'requiresKnowledge_' + index : 'requiresKnowledge'] = { kind: 'text', value };
      });
      return { ...op, claim: { ...op.claim, qualifiers } };
    }),
  };
}

export function alertClaimId(alert: ContinuityAlert, assertionClaim: (id: string) => string | undefined) {
  const edgeId = alert.relatedEdgeIds?.[0];
  return alert.prerequisiteClaimIds?.[0] ?? alert.relatedEventIds[0] ?? (edgeId && assertionClaim(edgeId));
}

const alertGuessPrefix = 'R_ALERT_GUESS_';
export const alertGuessAssertionId = (alertId: string) => alertGuessPrefix + hashJson([alertId]);
export const isAlertGuessAssertionId = (id: string) => id.startsWith(alertGuessPrefix);
export function hasValidAlertGuessId({ id, alertId }: AlertGuessBelief): boolean {
  return id === alertGuessAssertionId(alertId);
}

const alertKnowledgePrefix = 'R_ALERT_KNOWS_';
export function alertKnowledgeEdgeId(alertId: string): string {
  return alertKnowledgePrefix + hashJson([alertId]);
}
export const isAlertKnowledgeId = (id: string): boolean => id.startsWith(alertKnowledgePrefix);
export const isAlertKnowledge = (edge: GraphEdge) => isAlertKnowledgeId(edge.id);
export function hasValidAlertKnowledgeId({ id, alertId }: AlertKnowledgeGrant): boolean {
  return id === alertKnowledgeEdgeId(alertId);
}

export function hasHiddenPair(delta: FloorDelta, hidden?: ReadonlySet<number>): boolean {
  const floor = delta.floorId - 1;
  return !!hidden?.has(floor) && (!!delta.pairedUserProseHash
    || delta.evidenceSpans.some(span => span.role === 'user' && span.floorId === floor)
    || !!delta.revision?.operations.some(op => op.kind === 'register_source' && op.source.role === 'user' && op.source.floorId === floor));
}

export function projectGraph(chatId: string, activeFloorSwipes: ProjectedGraph['activeFloorSwipes'], deltas: FloorDelta[], manualOverrides: ManualGraphOverrides = createEmptyManualOverrides(), options: ProjectionOptions = {}): ProjectedGraph {
  // 隐藏配对楼使整次联合抽取失效。历史切面同样不能回放内嵌修订或由旧字段重编译。
  if (options.hiddenFloorIds?.size) deltas = deltas.map(delta => hasHiddenPair(delta, options.hiddenFloorIds)
    ? { ...delta, revision: undefined, proseHash: '', evidenceSpans: [], upsertEvents: [], upsertEdges: [],
      upsertEntities: [], continuityAlerts: [], nextTurnHooks: undefined } : delta);
  const newest = new Map<string, FloorDelta>();
  for (const delta of deltas.filter(d => d.chatId === chatId)) {
    const key = `${delta.floorId}:${delta.swipeId}`;
    if (!newest.has(key) || newest.get(key)!.extractedAt <= delta.extractedAt) newest.set(key, delta);
  }
  const activePaths = new Map(activeFloorSwipes.map(path => [path.floorId, path.swipeId]));
  const branchPaths = options.branchFloorSwipes ? new Map(options.branchFloorSwipes.map(path => [path.floorId, path.swipeId])) : activePaths;
  const inferredHashes = !options.branchProseHashes && options.currentProse && options.currentProseHashes
    ? new Map(options.currentProseHashes) : undefined;
  const branchProseHashes = options.branchProseHashes ?? inferredHashes ?? options.currentProseHashes;
  const floorProseHashes = new Map<number, string>(), blockedFloors = new Set<number>();
  for (const path of activeFloorSwipes) {
    const delta = newest.get(`${path.floorId}:${path.swipeId}`);
    if (delta && !matchesProseHashes(delta, options.currentProseHashes?.get(path.floorId),
      options.currentPairedUserProseHashes ? options.currentPairedUserProseHashes.get(path.floorId) : delta.pairedUserProseHash,
      options.currentProse?.get(path.floorId), branchPaths.get(path.floorId - 1), options.currentRawProse?.get(path.floorId))) {
      blockedFloors.add(path.floorId);
    } else if (delta && inferredHashes?.has(path.floorId)) {
      inferredHashes.set(path.floorId, delta.proseHash);
    }
    const proseHash = branchProseHashes?.get(path.floorId) ?? (delta?.proseHash || undefined);
    if (proseHash) floorProseHashes.set(path.floorId, proseHash);
  }

  if (inferredHashes) options = { ...options, branchProseHashes: inferredHashes };

  // A decision can be made after the historical cut. Only its branch identity crosses the cut.
  const matchesBranch = (path: AlertKnowledgeGrant['sourcePath']) => path.every(({ floorId, swipeId, proseHash }) => {
    if (branchPaths.get(floorId) !== swipeId || blockedFloors.has(floorId)) return false;
    const key = `${floorId}:${swipeId}`;
    const deltaHash = newest.get(key)?.proseHash ?? options.branchDeltaHashes?.get(key);
    if (deltaHash === '') return false;
    const hash = branchProseHashes ? branchProseHashes.get(floorId) : deltaHash;
    return !proseHash || (hash === undefined ? branchProseHashes === undefined : hash === proseHash);
  });

  const activeAlertGrants = new Map<string, AlertKnowledgeGrant>();
  const decisions = (manualOverrides.alertKnowledgeGrants ?? []).filter(grant => matchesBranch(grant.sourcePath))
    .sort((a, b) => a.createdAt - b.createdAt);
  const confirmed = new Map<string, GraphEdge>();
  const confirmedRestatements = new Map<ClaimId, GraphEdge[]>();
  for (const grant of decisions) {
    if (!hasValidAlertKnowledgeId(grant)) continue;
    // The path selects the latest decision. Floor invalidations always target the same edge ID.
    if (grant.active && grant.edge) {
      confirmed.set(grant.alertId, grant.edge);
      activeAlertGrants.set(grant.id, grant);
    } else {
      activeAlertGrants.delete(grant.id);
    }
  }
  const guesses = new Map<string, AlertGuessBelief>();
  for (const guess of (manualOverrides.alertGuessBeliefs ?? []).filter(g => matchesBranch(g.sourcePath))
    .sort((a, b) => a.createdAt - b.createdAt)) {
    if (!hasValidAlertGuessId(guess)) continue;
    if (guess.active) guesses.set(guess.alertId, guess);
    else guesses.delete(guess.alertId);
  }
  const additionsByFloor = new Map<number, GraphEdge[]>();
  const grantAlerts = new Map<string, ContinuityAlert>();
  for (const [id, grant] of activeAlertGrants) {
    const edge = grant.edge!;
    if (activePaths.get(edge.sourceFloor) !== edge.sourceSwipeId || blockedFloors.has(edge.sourceFloor)
      || options.entityOnlyFloors?.has(edge.sourceFloor)) continue;
    if (isAlertKnowledgeId(id)) {
      const delta = newest.get(`${edge.sourceFloor}:${edge.sourceSwipeId}`);
      const hidden = options.hiddenFloorIds;
      if (hidden?.has(edge.sourceFloor) || !isFloorDeltaValid(delta) || delta.proseHash !== floorProseHashes.get(edge.sourceFloor)) continue;
      if (delta.pairedUserProseHash && !activePaths.has(delta.floorId - 1)) continue;
      const alert = delta.continuityAlerts?.find(item => item.kind === 'epistemic_leak'
        && item.floorId === edge.sourceFloor && item.swipeId === edge.sourceSwipeId
        && (grant ? item.id === grant.alertId : alertKnowledgeEdgeId(item.id) === id));
      if (!alert || (alert.sourcePath && !matchesBranch(alert.sourcePath))) continue;
      if (edge.id !== id || edge.fromId !== alert.involvedEntityIds[0]) continue;
      grantAlerts.set(id, alert);
    }
    const group = additionsByFloor.get(edge.sourceFloor) ?? [];
    group.push({ ...edge, id });
    additionsByFloor.set(edge.sourceFloor, group);
  }
  // 旧版抽取会把告警前提写入本楼及后续去重楼的 revision。投影时清除这些旧标记，
  // 再按当前分支的有效裁决重建，不改原始账本和人工修订。
  const auditPrerequisites = new Set<ClaimId>();
  const revisions: Revision[] = [];
  const priorClaim = (id: string) => {
    for (let i = revisions.length - 1; i >= 0; i--) for (const op of revisions[i].operations) {
      if (op.kind === 'assert' && op.value.id === id && op.value.scope.kind === 'world') return op.value.claim;
    }
  };
  const reservedId = (id: string) => isAlertKnowledgeId(id) || isAlertGuessAssertionId(id);
  const erasedContentHashes = new Set<string>();
  const floorStatuses = new Map<number, FloorDeltaStatus>(), entityKinds = new Map<string, string>();
  const projectedFloorEventIds = new Map<number, Set<string>>(), skippedEventFloors = new Set<number>();
  for (const path of [...activeFloorSwipes].sort((a,b) => a.floorId - b.floorId)) {
    const delta = newest.get(path.floorId + ':' + path.swipeId);
    if (!delta) continue;
    if (delta.revision?.operations.some(op => op.kind === 'register_source' && op.source.privacyErased)) {
      if (delta.proseHash) erasedContentHashes.add(delta.proseHash);
      for (const op of delta.revision.operations) {
        if (op.kind === 'register_source' && op.source.privacyErased) erasedContentHashes.add(op.source.contentHash);
      }
    }
    const { floorId } = path;
    const status = isFloorDeltaValid(delta) && blockedFloors.has(floorId) ? 'stale_edit' : effectiveFloorDeltaStatus(delta);
    floorStatuses.set(floorId, status);
    projectedFloorEventIds.set(floorId, new Set(delta.upsertEvents.map(e => e.id)));
    if (status !== 'ok' || options.hiddenFloorIds?.has(floorId) || options.entityOnlyFloors?.has(floorId)) skippedEventFloors.add(floorId);
    if (status !== 'ok') continue;
    const revision = delta.revision ?? compileDeltaToRevision(delta, { entityKinds,
      role: options.userFloorIds?.has(floorId) && !delta.evidenceSpans.some(span => span.floorId === floorId) ? 'user' : undefined });

    const additions = additionsByFloor.get(floorId)?.filter(edge =>
      edge.toId === alertClaimId(grantAlerts.get(edge.id)!, priorClaim));
    const reservedAssertions = revision.operations.flatMap(op => op.kind === 'assert' && reservedId(op.value.id) ? [op.value] : []);
    const reserved = new Set(reservedAssertions.flatMap(a => a.observations));
    const dependencies = new Map<ClaimId, Set<ClaimId>>();
    const floorGuesses = (delta.continuityAlerts ?? []).flatMap(alert => {
      if (alert.kind !== 'epistemic_leak' || alert.floorId !== floorId || alert.swipeId !== path.swipeId
        || (alert.sourcePath && !matchesBranch(alert.sourcePath))) return [];
      const prerequisite = alertClaimId(alert, priorClaim);
      if (!prerequisite) return [];
      const required = alert.prerequisiteClaimIds ?? [prerequisite];
      for (const id of required) auditPrerequisites.add(id);
      if (alert.resolution === 'dismissed' || skippedEventFloors.has(floorId)
        || delta.pairedUserProseHash && !activePaths.has(floorId - 1)) return [];
      const triggers = alert.triggerEventIds ?? alert.relatedEventIds.slice(1, 2);
      // 人工确认后若授权被收回，只检查原复述事件是否直接引用已撤权事实。
      const grant = confirmed.get(alert.id);
      if (grant?.toId === prerequisite && grant.fromId === alert.involvedEntityIds[0]) {
        for (const id of triggers) {
          const edges = confirmedRestatements.get(id) ?? [];
          edges.push(grant);
          confirmedRestatements.set(id, edges);
        }
      }
      const guess = guesses.get(alert.id);
      if (!guess || guess.claimId !== prerequisite || guess.floorId !== floorId || guess.swipeId !== path.swipeId
        || guess.actorId !== alert.involvedEntityIds[0] || !guess.sourcePath.some(s => s.floorId === floorId && s.swipeId === path.swipeId)) return [];
      // 只有人工标记为猜测的复述才隔离同源命题，疑似告警不改变观察权限。
      for (const trigger of triggers) {
        const claims = dependencies.get(trigger) ?? new Set<ClaimId>();
        for (const id of required) if (id !== trigger) claims.add(id);
        if (claims.size) dependencies.set(trigger, claims);
      }
      return [guess];
    });
    let row = reservedAssertions.length || additions?.length || dependencies.size || floorGuesses.length
      ? { ...revision, operations: revision.operations.filter(op =>
      (op.kind !== 'assert' || !reservedId(op.value.id))
      && (op.kind !== 'record_observation' || !reserved.has(op.observation.id))) } : revision;
    if (delta.revision && auditPrerequisites.size) {
      row = { ...row, operations: row.operations.map(op => {
        if (op.kind !== 'upsert_claim' || !op.claim.qualifiers) return op;
        let qualifiers;
        for (const [key, value] of Object.entries(op.claim.qualifiers)) {
          if (!isKnowledgeQualifier(key) || value.kind !== 'text' || !auditPrerequisites.has(value.value)) continue;
          qualifiers ??= { ...op.claim.qualifiers };
          delete qualifiers[key];
        }
        return qualifiers ? { ...op, claim: { ...op.claim, qualifiers } } : op;
      }) };
    }
    if (dependencies.size) row.operations = stampRestatementDependencies(row, dependencies, delta.evidenceSpans).operations;
    revisions.push(row);
    if (!options.hiddenFloorIds?.has(floorId)) {
      for (const op of row.operations) if (op.kind === 'upsert_entity') entityKinds.set(op.entity.id, op.entity.kind);
    }
    for (const { actorId, claimId, alertId } of floorGuesses) {
      const at = { sourceId: row.sourceId!, floorOrder: floorId, sequence: delta.evidenceSpans.length };
      new RevisionWriter(row).assert(claimId, { kind: 'belief', holder: actorId, attitude: 'suspects' },
        { at, spans: [] }, { id: alertGuessAssertionId(alertId) });
    }
    for (const edge of additions ?? []) {
      const { id, fromId, toId, locked, ...edgeInfo } = edge;
      if (locked) row.operations.push({ kind: 'pin', targetKind: 'assertion', id, sourceId: row.sourceId });
      const at = { sourceId: row.sourceId!, floorOrder: floorId, sequence: edge.sequence ?? 0 };
      const supporting = new Set(revisions.flatMap(r => r.operations.flatMap(op =>
        op.kind === 'assert' && op.value.scope.kind === 'world' && op.value.claim === toId ? op.value.evidence : [])));
      const spans = revisions.flatMap(r => r.operations.flatMap(op => op.kind === 'upsert_span' && supporting.has(op.span.id)
        && op.span.perception.audience === 'scene' && !op.span.perception.excluded?.includes(fromId) ? [op.span] : []));
      const assertion = new RevisionWriter(row).observe(toId, fromId, { at, spans }, { id, via: 'remembered', attitude: edge.kind === 'MISBELIEVES' ? 'rejects' : 'accepts' });
      Object.assign(assertion, { edgeInfo });
    }
  }
  const frontier = maxBy(activeFloorSwipes, p => p.floorId, 0);
  revisions.push(...[...manualOverrides.revisions].sort((a,b) => a.createdAt - b.createdAt)
    .map(r => r.effectiveFloor === undefined ? { ...r, effectiveFloor: frontier } : r));
  const world = projectWorld(chatId, activeFloorSwipes, revisions, { ...options, floorStatuses, erasedContentHashes });
  for (const [floor, status] of world.floorDeltaStatus) if (status === 'stale_edit') skippedEventFloors.add(floor);
  return deriveGraph(world, { chatId, activeFloorSwipes, deltas, manualOverrides, options, activeAlertGrants,
    confirmedRestatements, projectedFloorEventIds, skippedEventFloors });
}

export function deriveGraph(world: WorldSnapshot, source: NonNullable<ReturnType<typeof getProjectionSource>>) {
  const { manualOverrides, options, deltas } = source;
  const graph = projectGraphFromWorld(world, manualOverrides);
  const editedEntities = new Set(manualOverrides.revisions.flatMap(r => r.operations.flatMap(op =>
    op.kind === 'upsert_entity' && (!r.sourceId || world.sources.has(r.sourceId)) ? [op.entity.id] : [])));
  const embeddingKeys = graph.embeddingKeys = new Map<string, string>();
  const embeddingVersions = graph.embeddingVersions = new Map<string, number>();
  const invalidated = graph.invalidatedEmbeddingIds = new Set<string>();
  for (const path of graph.activeFloorSwipes) {
    const hash = (options.branchProseHashes ?? options.currentProseHashes)?.get(path.floorId);
    if (hash) graph.floorProseHashes!.set(path.floorId, hash);
  }
  const live = new Map([...world.sources.values()].map(s => [s.floorId, s]));
  for (const delta of deltas) {
    const origin = live.get(delta.floorId);
    if (delta.chatId !== graph.chatId || origin?.swipeId !== delta.swipeId || origin.createdAt !== delta.extractedAt) continue;
    for (const [kind, nodes] of [['entity', delta.upsertEntities], ['event', delta.upsertEvents], ['span', delta.evidenceSpans]] as const) {
      for (const node of nodes) {
        const current = graph.entities.get(node.id) ?? graph.events.get(node.id) ?? graph.spans.get(node.id);
        if (!current) continue;
        embeddingKeys.set(node.id, [delta.floorId, delta.swipeId, kind, node.id].join('::'));
        embeddingVersions.set(node.id, delta.extractedAt);
        if (node.embeddingMetadata && (!current.embedding || node.embedding)) {
          current.embeddingMetadata = { ...node.embeddingMetadata };
        }
        if (current.embedding) invalidated.delete(node.id);
        else if (editedEntities.has(node.id) || 'atom' in current && 'atom' in node && (node.atom !== current.atom || node.causalNotes !== current.causalNotes)
          || 'name' in current && 'name' in node && (node.name !== current.name || node.summary !== current.summary
            || JSON.stringify(node.aliases) !== JSON.stringify(current.aliases))) invalidated.add(node.id);
        else { invalidated.delete(node.id); if (node.embedding) current.embedding = node.embedding.slice(); }
      }
    }
  }
  const canonical = (id: string) => world.mergedEntities.get(id) ?? id;
  const exists = (id: string) => graph.entities.has(id) || graph.events.has(id);
  const grants = new Map<string, number[]>();
  const pair = (edge: GraphEdge) => JSON.stringify([edge.fromId, edge.toId]);
  for (const [id, edge] of graph.edges) {
    edge.fromId = canonical(edge.fromId); edge.toId = canonical(edge.toId);
    if (source.activeAlertGrants?.get(id)?.edge?.locked !== undefined) edge.locked = world.pins.has(id);
    if (edge.kind !== 'STATE' && (!exists(edge.fromId) || !exists(edge.toId))) graph.edges.delete(id);
    else if (edge.kind === 'KNOWS' && isAlertKnowledgeId(id) && (edge.invalidAtFloor ?? Infinity) > Math.max(edge.sourceFloor, edge.validFromFloor)) {
      const key = pair(edge), floors = grants.get(key) ?? [];
      floors.push(edge.validFromFloor);
      grants.set(key, floors);
    }
  }
  // Derive expiry from this projection only, after locks, merges and deletions.
  if (grants.size) for (const edge of graph.edges.values()) {
    if (edge.kind !== 'UNAWARE_OF' && edge.kind !== 'MISBELIEVES') continue;
    const start = Math.max(edge.sourceFloor, edge.validFromFloor);
    let expiry = edge.invalidAtFloor ?? Infinity;
    for (const floor of grants.get(pair(edge)) ?? []) if (floor >= start) expiry = Math.min(expiry, floor);
    if (expiry < (edge.invalidAtFloor ?? Infinity)) {
      const projected = { ...edge, invalidAtFloor: expiry };
      beforeGrant.set(projected, edge);
      graph.edges.set(edge.id, projected);
    }
  }
  for (const [id, span] of graph.spans) {
    span.entityIds = [...new Set(span.entityIds.map(canonical))].filter(id => graph.entities.has(id));
    if (span.eventIds.some(id => !graph.events.has(id))) graph.spans.delete(id);
  }
  projectionSources.set(graph, { ...source, activeFloorSwipes: graph.activeFloorSwipes });
  return graph;
}

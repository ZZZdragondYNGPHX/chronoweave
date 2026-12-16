import type { ManualOverrideAction } from '../../types/runtime';
import type { ProjectedGraph } from '../../types/graph';
import type { Revision, RevisionOp } from '../../types/cognitive';
import { getEdgeBeforeAlertGrant } from '../ledger';
import { originalClaimLocation, projectWorldAsOf } from './worldModel';
import { claimSignature } from './deletion';
import { RevisionWriter } from './commitCompiler';
import { hashJson } from '../hash';
import { normalizeFloorTimeMark } from '../timeline';
import { predicateScope, statePredicate } from './predicateRegistry';

export function manualRevision(graph: ProjectedGraph, action: ManualOverrideAction, createdAt: number, ordinal: number): Revision {
  const { world, chatId } = graph;
  if (!world) throw new Error('缺少认知快照');
  const operations: RevisionOp[] = [];
  const revision: Revision = { chatId, createdAt, operations, id: 'manual_' + hashJson([chatId, createdAt, ordinal, action]),
    effectiveFloor: graph.activeFloorSwipes.at(-1)?.floorId ?? 0 };
  if (action.type === 'unpin_dangling') {
    if (world.pins.has(action.targetId)) throw new Error('当前分支该锁定仍有效，已取消解除悬空锁定');
    const pin = world.danglingPins.get(action.targetId);
    if (!pin) throw new Error('找不到悬空锁定');
    if (action.expectedSourceId !== undefined && action.expectedSourceId !== pin.sourceId
      || action.expectedSpanId !== undefined && action.expectedSpanId !== pin.spanId) throw new Error('悬空锁定来源已变更，请刷新后重试');
    operations.push({ kind: 'unpin', id: action.targetId });
    return revision;
  }
  if (action.type === 'record_actor_amnesia') {
    const floor = action.atFloor ?? revision.effectiveFloor!;
    if (!Number.isSafeInteger(floor) || floor < 0 || floor > revision.effectiveFloor!) throw new Error('失忆楼层无效');
    const slice = floor === revision.effectiveFloor ? world : projectWorldAsOf(world, floor, { preserveDeletions: true });
    const actor = slice.mergedEntities.get(action.actorId) ?? action.actorId;
    const belief = [...slice.assertions.values()].find(a => a.scope.kind === 'belief'
      && a.scope.holder === actor && a.claim === action.claimId);
    if (!belief || slice.entities.get(actor)?.kind !== 'character') throw new Error('找不到该角色在指定楼层持有的信念');
    revision.effectiveFloor = floor;
    const sourcePath = graph.activeFloorSwipes.filter(p => p.floorId <= floor).map(({ floorId, swipeId }) =>
      ({ floorId, swipeId, proseHash: graph.floorProseHashes?.get(floorId) }));
    if (sourcePath.at(-1)?.floorId !== floor) throw new Error('失忆楼层无效');
    revision.sourceId = [...slice.sources.values()].find(s => s.floorId === floor)?.id;
    operations.push({ kind: 'retract', targetKind: 'assertion', id: belief.id, reason: 'amnesia', sourcePath,
      at: { sourceId: revision.sourceId ?? belief.acquiredAt.sourceId, floorOrder: floor, sequence: Number.MAX_SAFE_INTEGER } });
    return revision;
  }
  if ('floorId' in action) {
    const { floorId, swipeId } = action;
    const clear = action.type === 'clear_floor_time_override';
    operations.push({ kind: 'set_time_mark', floorId, swipeId, clear, mark: clear ? null : normalizeFloorTimeMark(action.mark) ?? null });
    return revision;
  }
  if (action.type === 'merge_entities') {
    const from = action.sourceEntityId, into = action.targetEntityId;
    if (world.entities.get(from)?.kind !== world.entities.get(into)?.kind) throw new Error('不同类型的实体无法合并');
    operations.push({ kind: 'merge_entity', from, into });
    return revision;
  }
  const id = 'entityId' in action ? action.entityId : 'eventId' in action ? action.eventId : action.edgeId;
  const targetKind = 'entityId' in action ? 'entity' : 'eventId' in action ? 'claim' : 'assertion';
  const assertion = targetKind === 'claim' ? [...world.assertions.values()].find(a => a.claim === id && a.scope.kind === 'world')
    ?? [...world.assertions.values()].find(a => a.claim === id) : world.assertions.get(id) ?? world.assertionHistory.get(id);
  const mention = targetKind === 'entity' ? [...world.mentions].reverse().find(m => m.entityId === id && m.sourceId === world.entitySources.get(id)) : undefined;
  const sourceId = assertion?.acquiredAt.sourceId ?? world.entitySources.get(id);
  const source = sourceId && world.sources.get(sourceId);
  revision.sourceId = sourceId ?? [...world.sources.values()].find(s => s.floorId === graph.entities.get(id)?.lastFloor)?.id;
  switch (action.type) {
    case 'toggle_lock_edge':
    case 'toggle_lock_event':
    case 'toggle_lock_entity':
      operations.push(world.pins.has(id) || world.danglingPins.has(id) ? { kind: 'unpin', id } :
        { kind: 'pin', id, targetKind, sourceId, spanId: assertion?.evidence[0] ?? mention?.spanId,
          expectedContentHash: source ? source.contentHash : undefined });
      break;
    case 'delete_entity':
    case 'delete_edge':
    case 'delete_event': {
      const deletion: RevisionOp = { kind: 'retract', id, targetKind, reason: 'user_delete' };
      operations.push(deletion);
      if (action.type === 'delete_entity') for (const [alias, target] of world.mergedEntities) {
        if (target === id) operations.push({ kind: 'retract', id: alias, targetKind: 'entity', reason: 'user_delete' });
      }
      if (action.type === 'delete_event') {
        // 片段还可能支撑状态命题，不能只看图上展示的 eventIds。
        const linked = new Set(assertion?.evidence);
        const shared = new Set<string>();
        for (const a of world.assertionHistory.values()) {
          if (a.claim !== id && !world.assertions.has(a.id)) continue;
          for (const span of a.evidence) (a.claim === id ? linked : shared).add(span);
        }
        for (const observation of world.observations.values()) {
          for (const span of observation.evidence) (observation.claim === id ? linked : shared).add(span);
        }
        for (const span of graph.spans.values()) {
          if (!span.eventIds.includes(id)) continue;
          linked.add(span.id);
          if (span.eventIds.some(other => other !== id && graph.events.has(other))) shared.add(span.id);
        }
        const claim = world.claims.get(id);
        if (source && claim) {
          deletion.contentHash = source.contentHash;
          Object.assign(deletion, originalClaimLocation(world, id));
          deletion.claimSignature = claimSignature(claim, world.entities);
          const ranges = [...linked].flatMap(key => {
            const span = world.spans.get(key);
            return span?.sourceId === source.id ? [{ start: span.start, end: span.end }] : [];
          });
          if (ranges.length) deletion.erasedRanges = ranges;
        }
        const common = [...linked].filter(span => shared.has(span));
        if (common.length) operations.push({ kind: 'suppress_spans', mode: 'privacy_erase', spans: common, preserveClaims: true });
        const spans = [...linked].filter(span => !shared.has(span));
        if (spans.length) operations.push({ kind: 'suppress_spans', mode: 'privacy_erase', spans });
      }
      break;
    }
    case 'patch_entity': {
      const current = world.entities.get(id), currentNode = graph.entities.get(id);
      if (!current) throw new Error('节点不存在');
      if (action.patch.kind !== undefined && action.patch.kind !== current.kind) throw new Error('实体类型创建后不可修改');
      const { name, aliases, summary, embedding, embeddingMetadata } = action.patch;
      const entity = { ...current, canonicalName: name ?? current.canonicalName, aliases: aliases ?? current.aliases,
        summary: summary ?? current.summary, embedding,
        ...(embedding !== undefined ? { embeddingMetadata: embeddingMetadata ?? (embedding === currentNode?.embedding ? currentNode?.embeddingMetadata : undefined) } : { embeddingMetadata: undefined }) };
      operations.push({ kind: 'upsert_entity', entity });
      break;
    }
    case 'patch_event': {
      const current = graph.events.get(id), claim = world.claims.get(id);
      if (!current || !claim || !assertion) throw new Error('节点不存在');
      const { actorIds, targetIds, atom, salience, modality, sceneTag, verbatimQuotes, openLoop, causalNotes,
        retrievalCues, mvuDiffNotes, mvuDiscrepancy } = { ...current, ...action.patch };
      const keptEmbedding = atom === current.atom && causalNotes === current.causalNotes;
      const nextEmbedding = action.patch.embedding ?? (keptEmbedding ? current.embedding : undefined);
      const nextMetadata = action.patch.embedding !== undefined
        ? action.patch.embeddingMetadata
        : (keptEmbedding ? current.embeddingMetadata : undefined);
      const updated = { ...claim, subject: actorIds[0] ?? claim.subject, actorIds, targetIds, summary: atom,
        value: { kind: 'text' as const, value: atom }, salience, modality, sceneTag, verbatimQuotes, openLoop,
        causalNotes, retrievalCues, mvuDiffNotes, mvuDiscrepancy, embedding: nextEmbedding, embeddingMetadata: nextMetadata };
      operations.push({ kind: 'upsert_claim', claim: updated });
      const scope = modality === 'FACT' ? { kind: 'world' as const }
        : { kind: 'belief' as const, holder: updated.subject, attitude: 'accepts' as const };
      const prior = [...world.assertions.values()].find(a => a.claim === id && a.scope.kind === scope.kind
        && (a.scope.kind !== 'belief' || a.scope.holder === updated.subject));
      if (scope.kind === 'belief' && assertion.scope.kind === 'world') {
        operations.push({ kind: 'retract', targetKind: 'assertion', id: assertion.id, reason: 'correction' });
      }
      operations.push({ kind: 'assert', value: { id: 'as_' + revision.id, recordedIn: revision.id, claim: id,
        acquiredAt: assertion.acquiredAt, evidence: assertion.evidence, scope,
        observations: scope.kind === 'belief' ? prior?.observations ?? [] : [], supersedes: prior ? [prior.id] : [] } });
      break;
    }
    case 'patch_edge': {
      const edge = graph.edges.get(id);
      if (!edge || !assertion) throw new Error('节点不存在');
      const original = getEdgeBeforeAlertGrant(edge);
      const { fromId, toId, id: _, locked: _ignored, ...edgeInfo } = { ...original, ...action.patch };
      const { kind, label } = edgeInfo;
      if (kind === original.kind && fromId === original.fromId && toId === original.toId
        && (kind !== 'STATE' || label === original.label && edgeInfo.scope === original.scope)) {
        const value = { ...assertion, recordedIn: revision.id, edgeInfo };
        operations.push({ kind: 'assert', value });
        break;
      }
      const writer = new RevisionWriter(revision);
      const at = assertion.acquiredAt;
      if (kind === 'KNOWS' || kind === 'MISBELIEVES') {
        if (!world.claims.has(toId)) throw new Error('认知边缺少目标命题');
        const value = writer.observe(toId, fromId, { at, spans: [] }, {
          id, via: 'remembered', attitude: kind === 'KNOWS' ? 'accepts' : 'rejects',
        });
        Object.assign(value, { edgeInfo });
        break;
      }
      const { predicate, reverse } = kind === 'STATE'
        ? statePredicate(label, world.entities.get(fromId)?.kind, world.entities.get(toId)?.kind)
        : { predicate: kind === 'CONCEALS' ? 'intent_conceal' : 'relation', reverse: false };
      const claimId = assertion.scope.kind === 'world' ? assertion.claim : 'cl_' + revision.id;
      operations.push({ kind: 'upsert_claim', claim: { id: claimId, predicate, subject: reverse ? toId : fromId,
        value: kind === 'STATE' || kind === 'SYNONYM' ? { kind: 'entity', id: reverse ? fromId : toId } : { kind: 'text', value: toId },
        qualifiers: { kind: { kind: 'text', value: kind }, label: { kind: 'text', value: label },
          scope: { kind: 'text', value: edgeInfo.scope ?? predicateScope(label) } } } });
      const value = writer.assert(claimId, { kind: 'world' }, { at, spans: [] }, { id });
      Object.assign(value, { edgeInfo });
      break;
    }
  }
  return revision;
}

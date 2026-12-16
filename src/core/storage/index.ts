import type { FloorDelta, GraphExportBundle } from '../../types/graph';
import type { Revision, SpanId } from '../../types/cognitive';
import { canonicalJson, hashChatId } from '../hash';
import { MemoryFileTransport } from './fileTransport';
import { manifestReferences, manifestServerPath } from './manifestStore';
import { CommitCoordinator, withChatLock, type GraphStorageOptions } from './commitCoordinator';
import { compileDeltaToRevision } from '../cognitive/bridge';
import { makeSource } from '../cognitive/commitCompiler';
import { chapterAssertionDigest } from '../epistemic';
import { computeChapterFingerprints, projectChapterGraph, refreshChapterStatuses } from '../chapterCompactor';
import { isFloorDeltaValid } from '../ledger';
import { splitEmbeddings, DerivedIndexStore, type StoredEmbedding } from './derivedIndexStore';
import { SnapshotRepository } from './snapshotRepository';
import { erasureTargets, scrubMemory, type EraseTargets } from './privacyErase';
import { revisionBuckets } from './revisionRepository';
import { encodeExportBundle, parseExportBundle, validateRevisionDag } from './bundleCodec';

export { parseManifest } from './manifestStore';
export { parseExportBundle, parseDeltaKey } from './bundleCodec';
export type { GraphStorageOptions } from './commitCoordinator';
export type { StoredEmbedding } from './derivedIndexStore';
export type { DeltaStatusUpdate } from './snapshotRepository';
export { RevisionRepository, type RevisionChunkPayload } from './revisionRepository';

// 备份里没有宿主的当前 Swipe。优先采用章节记录的区间路径，其余楼层按断言定位来源并补齐配对玩家楼。
function chapterPaths(deltas: FloorDelta[], ids: readonly string[] = [], storedSwipes?: ReadonlyArray<{ floorId: number; swipeId: number }>) {
  const assertions = new Set(ids);
  const chosen = new Map<number, { swipeId: number; at: number; referenced: boolean }>();
  for (const d of deltas) {
    const row = d.revision ?? compileDeltaToRevision(d);
    const referenced = row.operations.some(op => op.kind === 'assert' && assertions.has(op.value.id));
    for (const op of row.operations) {
      if (op.kind !== 'register_source') continue;
      const { floorId, swipeId } = op.source;
      const old = chosen.get(floorId);
      if (!old || (old.referenced === referenced ? old.at < d.extractedAt : referenced)) {
        chosen.set(floorId, { swipeId, at: d.extractedAt, referenced });
      }
    }
    if (d.pairedUserProseHash && d.floorId > 0 && !chosen.has(d.floorId - 1)) {
      chosen.set(d.floorId - 1, { swipeId: 0, at: -1, referenced: false });
    }
  }
  for (const path of storedSwipes ?? []) {
    chosen.set(path.floorId, { swipeId: path.swipeId, at: Infinity, referenced: true });
  }
  return [...chosen].sort(([a], [b]) => a - b).map(([floorId, { swipeId }]) => ({ floorId, swipeId }));
}

function rebindBundle(bundle: GraphExportBundle, chatId: string) {
  const { manualOverrides, deltas, chapters = [] } = bundle;
  const sparseDeferred = new Set<number>();
  const paths = chapters.map((chapter, index) => {
    const active = chapterPaths(deltas, chapter.sourceAssertionIds, chapter.sourceFloorSwipes);
    if (chapter.status !== 'ok') {
      chapter.status = 'stale';
      chapter.sourceDeltaHash = '';
      return active;
    }
    const covered = new Set(active.map(p => p.floorId));
    const complete = !!chapter.sourceFloorSwipes?.length
      || Array.from({ length: chapter.floorEnd - chapter.floorStart + 1 }, (_, i) => chapter.floorStart + i).every(f => covered.has(f));
    if (!complete) {
      sparseDeferred.add(index);
      return active;
    }
    if (refreshChapterStatuses([chapter], active, deltas, manualOverrides)[0].status !== 'ok') {
      chapter.status = 'stale';
      chapter.sourceDeltaHash = '';
    }
    return active;
  });
  const ids = new Map<string, string>();
  const map = (id: string) => ids.get(id) ?? id;
  for (const delta of deltas) {
    const before = splitEmbeddings(delta).delta;
    delta.chatId = chatId;
    delta.key = [chatId, delta.floorId, delta.swipeId].join('::');
    // 持久化的命题和断言沿用原标识。只有按 Delta 编译的标识需要按目标聊天重新派生。
    if (delta.revision || !isFloorDeltaValid(delta)) continue;
    const from = compileDeltaToRevision(before), to = compileDeltaToRevision({ ...before, chatId, key: delta.key });
    ids.set(from.id, to.id);
    from.operations.forEach((op, index) => {
      const next = to.operations[index];
      if (op.kind === 'register_source' && next.kind === op.kind) ids.set(op.source.id, next.source.id);
      if (op.kind === 'upsert_claim' && next.kind === op.kind) ids.set(op.claim.id, next.claim.id);
      if (op.kind === 'record_observation' && next.kind === op.kind) ids.set(op.observation.id, next.observation.id);
      if (op.kind === 'assert' && next.kind === op.kind) ids.set(op.value.id, next.value.id);
    });
  }
  const rows = [...bundle.revisions ?? [], ...manualOverrides.revisions, ...deltas.flatMap(d => d.revision ?? [])];
  for (const row of rows) for (const op of row.operations) {
    if (op.kind === 'register_source' && makeSource(op.source).id === op.source.id) {
      ids.set(op.source.id, makeSource({ ...op.source, chatId }).id);
    }
  }
  for (const row of rows) {
    row.chatId = chatId;
    row.id = map(row.id);
    if (row.parent) row.parent = map(row.parent);
    if (row.sourceId) row.sourceId = map(row.sourceId);
    for (const op of row.operations) {
      if ('id' in op) op.id = map(op.id);
      if ('at' in op && op.at) op.at.sourceId = map(op.at.sourceId);
      switch (op.kind) {
        case 'register_source':
          op.source = { ...op.source, chatId, id: map(op.source.id), parent: op.source.parent && map(op.source.parent) };
          break;
        case 'upsert_span': op.span.sourceId = map(op.span.sourceId); break;
        case 'record_mention':
          op.mention.sourceId = map(op.mention.sourceId);
          op.mention.at.sourceId = map(op.mention.at.sourceId);
          break;
        case 'upsert_claim': op.claim.id = map(op.claim.id); break;
        case 'record_observation':
          op.observation.id = map(op.observation.id);
          op.observation.claim = map(op.observation.claim);
          op.observation.at.sourceId = map(op.observation.at.sourceId);
          break;
        case 'assert':
          op.value.id = map(op.value.id);
          op.value.recordedIn = row.id;
          op.value.claim = map(op.value.claim);
          op.value.acquiredAt.sourceId = map(op.value.acquiredAt.sourceId);
          op.value.observations = op.value.observations.map(map);
          if (op.value.supersedes) op.value.supersedes = op.value.supersedes.map(map);
          break;
        case 'pin': if (op.sourceId) op.sourceId = map(op.sourceId); break;
        case 'resolve_loop':
          op.claimId = map(op.claimId);
          if (op.supersededByClaimId) op.supersededByClaimId = map(op.supersededByClaimId);
          break;
      }
    }
  }
  for (const guess of manualOverrides.alertGuessBeliefs ?? []) guess.claimId = map(guess.claimId);
  chapters.forEach((chapter, index) => {
    chapter.chatId = chatId;
    if (chapter.sourceAssertionIds) chapter.sourceAssertionIds = chapter.sourceAssertionIds.map(map).sort();
    chapter.milestoneEventIds = chapter.milestoneEventIds.map(map);
    if (chapter.status !== 'ok') return;
    if (sparseDeferred.has(index)) {
      const active = paths[index];
      const graph = projectChapterGraph(chatId, active, deltas, chapter.floorEnd, manualOverrides);
      if (graph.world && chapter.sourceAssertionIds) chapter.sourceAssertionDigest = chapterAssertionDigest(graph.world,
        chapter.sourceAssertionIds, chapter.perspectiveScope === 'actor' || chapter.perspectiveScope === 'shared');
      return;
    }
    const active = paths[index];
    const graph = projectChapterGraph(chatId, active, deltas, chapter.floorEnd, manualOverrides);
    if (graph.world && chapter.sourceAssertionIds) chapter.sourceAssertionDigest = chapterAssertionDigest(graph.world,
      chapter.sourceAssertionIds, chapter.perspectiveScope === 'actor' || chapter.perspectiveScope === 'shared');
    Object.assign(chapter, computeChapterFingerprints(active, deltas, chapter.floorStart, chapter.floorEnd, graph, chapter));
  });
  bundle.chatId = chatId;
}

export class GraphStorage extends SnapshotRepository {

  constructor(options: GraphStorageOptions = {}) {
    const coordinator = new CommitCoordinator(options);
    super(coordinator, new DerivedIndexStore(coordinator));
  }

  get transport() { return this.coordinator.transport; }

  getRevisions(chatId: string): Promise<Revision[]> {
    return this.revisions.getRevisions(chatId);
  }

  appendRevisions(chatId: string, revisions: readonly Revision[]): Promise<void> {
    return this.revisions.appendRevisions(chatId, revisions);
  }

  replaceRevisions(chatId: string, revisions: readonly Revision[]): Promise<void> {
    return this.revisions.replaceRevisions(chatId, revisions);
  }

  eraseMemory(chatId: string, targets: EraseTargets): Promise<void> {
    return this.revisions.eraseMemory(chatId, targets);
  }

  eraseSpans(chatId: string, spanIds: readonly SpanId[]): Promise<void> {
    return this.revisions.eraseSpans(chatId, spanIds);
  }

  getEmbeddingsForChat(chatId: string): Promise<Map<string, StoredEmbedding>> {
    return this.indexes.getEmbeddingsForChat(chatId);
  }

  deleteSpanEmbeddingsBefore(chatId: string, beforeFloorId: number): Promise<number> {
    return this.indexes.deleteSpanEmbeddingsBefore(chatId, beforeFloorId);
  }

  clearChunkCache(): Promise<void> {
    return this.indexes.clearChunkCache();
  }

  async deleteChat(chatId: string): Promise<void> {
    await withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest) return;
      await this.coordinator.finishErasureUnlocked(manifest);
      // Preserve the root on any failure so every remaining shard can be retried by deleteChat.
      for (const path of manifestReferences(manifest)) {
        await this.transport.deleteFile(path);
        await this.coordinator.chunkCache?.delete(path);
      }
      await this.transport.deleteFile(manifestServerPath(hashChatId(chatId)));
      for (const [id, owner] of this.recallChatMap) if (owner === chatId) this.recallChatMap.delete(id);
    });
  }
  async exportChatBundle(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<GraphExportBundle> {
    return parseExportBundle(await this.exportJson(chatId, options));
  }
  async importChatBundle(bundle: GraphExportBundle, targetChatId?: string): Promise<void> {
    return this.importJson(JSON.stringify(bundle), targetChatId);
  }
  exportChat(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<GraphExportBundle> {
    return this.exportChatBundle(chatId, options);
  }
  importChat(bundle: GraphExportBundle, targetChatId?: string): Promise<void> {
    return this.importChatBundle(bundle, targetChatId);
  }

  async exportJson(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<string> {
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      const includeEmbeddings = options?.includeEmbeddings === true;
      const [snapshot, revisions] = await Promise.all([
        this.readSnapshotUnlocked(chatId, manifest, includeEmbeddings),
        this.revisions.readUnlocked(chatId, manifest),
      ]);
      // Delta 已携带规范修订，或可确定性编译。备份中只额外保存独立修订和 DAG 引用的祖先。
      const parents = new Set(revisions.map(r => r.parent));
      const included = new Set(snapshot.deltas.filter(isFloorDeltaValid).map(d =>
        d.revision?.id ?? compileDeltaToRevision(includeEmbeddings ? splitEmbeddings(d).delta : d).id));
      const separate = revisions.filter(r => !included.has(r.id) || parents.has(r.id));
      if (separate.length) snapshot.revisions = separate;
      return encodeExportBundle(snapshot, includeEmbeddings);
    });
  }

  async importJson(json: string, targetChatId?: string): Promise<void> {
    const bundle = parseExportBundle(json);
    const chatId = targetChatId ?? bundle.chatId;
    if (chatId !== bundle.chatId) rebindBundle(bundle, chatId);
    const revisions = bundle.revisions ?? [];
    const targets = erasureTargets([...revisions, ...bundle.manualOverrides.revisions]);
    if (targets) scrubMemory(targets, { ...bundle, overrides: bundle.manualOverrides });
    const snapshot = this.prepareSnapshotImport(chatId, bundle);
    const byId = new Map(revisions.map(r => [r.id, r]));
    for (const rows of snapshot.dirtyDeltaBuckets.values()) for (const delta of rows ?? []) {
      if (!isFloorDeltaValid(delta)) continue;
      const row = delta.revision ?? compileDeltaToRevision(delta);
      const prior = byId.get(row.id);
      if (prior && canonicalJson(prior) !== canonicalJson(row)) throw new Error('Delta 与 Revision 副本不一致');
      if (!prior) {
        byId.set(row.id, row);
        revisions.push(row);
      }
    }
    validateRevisionDag(revisions);
    await withChatLock(chatId, async () => {
      const existingManifest = await this.coordinator.readManifestUnlocked(chatId);

      await this.coordinator.commitChatChangesUnlocked({
        chatId,
        baseManifest: existingManifest,
        ...snapshot,
        dirtyRevisionBuckets: revisionBuckets(revisions),
        replaceAll: true, privacyErase: !!targets,
      });

      for (const [recallId, ownerChatId] of this.recallChatMap) {
        if (ownerChatId === chatId) this.recallChatMap.delete(recallId);
      }
    });
  }

  async close(): Promise<void> {
    await this.coordinator.chunkCache?.close();
  }
}

export function createMemoryGraphStorage(
  options: Omit<GraphStorageOptions, 'transport'> & { transport?: MemoryFileTransport } = {},
): GraphStorage {
  return new GraphStorage({
    ...options,
    transport: options.transport ?? new MemoryFileTransport(),
  });
}

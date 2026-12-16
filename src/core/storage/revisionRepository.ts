import type { CovenantMetaPayload } from '../../types/covenant';
import type { Revision, RevisionOp, SpanId } from '../../types/cognitive';
import type { FloorDelta } from '../../types/graph';
import { hashJson } from '../hash';
import { object, validateRevisionDag, validateRevisionRows, validateRevisions } from './bundleCodec';
import type { CommitCoordinator } from './commitCoordinator';
import type { DerivedIndexStore } from './derivedIndexStore';
import { DELTA_BUCKET_SIZE, type ChatStorageManifest } from './manifestStore';
import type { ChatMetaPayload } from './snapshotRepository';
import { erasureTargets, scrubMemory, type EraseTargets } from './privacyErase';

export interface RevisionChunkPayload {
  version: 3;
  chatId: string;
  bucket: number;
  revisions: Revision[];
}

// 手工修订没有楼层，时间戳也可能相同。按追加位置分桶，原样保留 DAG 的回放顺序。
const REVISION_BUCKET_SIZE = 100;
const decoder = new TextDecoder();

export function revisionBuckets(rows: readonly Revision[], start = 0) {
  const buckets = new Map<string, Revision[] | null>();
  for (let i = Math.floor(start / REVISION_BUCKET_SIZE); i * REVISION_BUCKET_SIZE < rows.length; i++) {
    buckets.set(String(i), rows.slice(i * REVISION_BUCKET_SIZE, (i + 1) * REVISION_BUCKET_SIZE));
  }
  return buckets;
}

function parseChunk(bytes: Uint8Array, chatId: string, bucket: number, last: boolean): Revision[] {
  const payload: unknown = JSON.parse(decoder.decode(bytes));
  if (!object(payload) || payload.version !== 3 || payload.chatId !== chatId || payload.bucket !== bucket
    || !Array.isArray(payload.revisions) || !payload.revisions.length || payload.revisions.length > REVISION_BUCKET_SIZE
    || (!last && payload.revisions.length !== REVISION_BUCKET_SIZE)) throw new Error('本地 Revision 分片无效');
  validateRevisionRows(payload.revisions, chatId);
  return payload.revisions;
}

type EraseSnapshot = { meta: ChatMetaPayload; deltas: FloorDelta[] };

export class RevisionRepository {
  constructor(
    private readonly coordinator: CommitCoordinator,
    private readonly indexes: DerivedIndexStore,
    private readonly loadSnapshot: (chatId: string, manifest: ChatStorageManifest | null) => Promise<EraseSnapshot>,
    private readonly loadCovenants: (chatId: string, manifest: ChatStorageManifest) => Promise<CovenantMetaPayload>,
  ) {}

  async readUnlocked(chatId: string, manifest: ChatStorageManifest | null): Promise<Revision[]> {
    const chunks = Object.entries(manifest?.revisionChunks ?? {}).sort(([a], [b]) => Number(a) - Number(b));
    const rows = (await Promise.all(chunks.map(([bucket, path], index) => {
      if (Number(bucket) !== index) throw new Error('本地 Revision 分桶不连续');
      return this.coordinator.readChunkParsedUnlocked(path, bytes => parseChunk(bytes, chatId, index, index === chunks.length - 1));
    }))).flat();
    validateRevisionDag(rows);
    return rows;
  }

  getRevisions(chatId: string): Promise<Revision[]> {
    return this.coordinator.withChatLock(chatId, async () =>
      this.readUnlocked(chatId, await this.coordinator.readManifestUnlocked(chatId)));
  }

  async appendRevisions(chatId: string, revisions: readonly Revision[]): Promise<void> {
    if (!revisions.length) return;
    const added = structuredClone(revisions);
    validateRevisionRows(added, chatId);
    await this.coordinator.withChatLock(chatId, async () => {
      const baseManifest = await this.coordinator.readManifestUnlocked(chatId);
      const existing = await this.readUnlocked(chatId, baseManifest);
      const rows = existing.concat(structuredClone(added));
      validateRevisionDag(rows);
      const targets = erasureTargets(added);
      if (targets) {
        const plan = await this.prepareErasureUnlocked(chatId, baseManifest, targets, undefined, rows);
        for (const [bucket, list] of revisionBuckets(rows, existing.length)) plan.dirtyRevisionBuckets.set(bucket, list);
        await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest, ...plan });
        return;
      }
      const previous = erasureTargets(existing);
      if (previous) scrubMemory(previous, { deltas: [], revisions: rows.slice(existing.length) });
      await this.coordinator.commitChatChangesUnlocked({
        chatId, baseManifest, dirtyRevisionBuckets: revisionBuckets(rows, existing.length),
      });
    });
  }

  async replaceRevisions(chatId: string, revisions: readonly Revision[]): Promise<void> {
    const rows = structuredClone(revisions);
    validateRevisions(rows, chatId);
    await this.coordinator.withChatLock(chatId, async () => {
      const baseManifest = await this.coordinator.readManifestUnlocked(chatId);
      const targets = erasureTargets(rows);
      const draft = structuredClone(rows);
      const erased = targets && await this.prepareErasureUnlocked(chatId, baseManifest, targets, undefined, draft);
      const dirtyRevisionBuckets = revisionBuckets(draft);
      for (const key of Object.keys(baseManifest?.revisionChunks ?? {})) {
        if (!dirtyRevisionBuckets.has(key)) dirtyRevisionBuckets.set(key, null);
      }
      if (dirtyRevisionBuckets.size) {
        await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest, ...erased, dirtyRevisionBuckets });
      }
    });
  }

  eraseSpans(chatId: string, spanIds: readonly SpanId[]): Promise<void> {
    return this.eraseMemory(chatId, { spanIds });
  }

  async eraseMemory(chatId: string, targets: EraseTargets): Promise<void> {
    if (!targets.spanIds?.length && !targets.claimIds?.length && !targets.sharedSpanIds?.length && !targets.deletions?.length) return;
    await this.coordinator.withChatLock(chatId, async () => {
      const baseManifest = await this.coordinator.readManifestUnlocked(chatId);
      const plan = await this.prepareErasureUnlocked(chatId, baseManifest, targets);
      await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest, ...plan });
    });
  }

  /** 只准备变更。调用方在同一把锁内连同人工修订一次发布。 */
  async prepareErasureUnlocked(chatId: string, manifest: ChatStorageManifest | null, targets: EraseTargets,
    snapshot?: EraseSnapshot, suppliedRows?: Revision[]) {
    const { meta, deltas } = snapshot ?? await this.loadSnapshot(chatId, manifest);
    const rows = suppliedRows ?? await this.readUnlocked(chatId, manifest);
    const nextCovenantMeta = manifest?.covenantMetaFile ? await this.loadCovenants(chatId, manifest) : undefined;
    const { changed, dirty, removeVector, floors } = scrubMemory(targets, { ...meta, deltas, revisions: rows, covenants: nextCovenantMeta });
    if (!suppliedRows) {
      const parent = rows.at(-1)?.id;
      const operations: RevisionOp[] = [...new Set(targets.claimIds)].map(id =>
        ({ kind: 'retract', id, targetKind: 'claim', reason: 'user_delete' }));
      operations.push(...targets.deletions ?? []);
      if (targets.sharedSpanIds?.length) operations.push({ kind: 'suppress_spans', mode: 'privacy_erase',
        spans: [...targets.sharedSpanIds], preserveClaims: true });
      const spans = [...new Set(targets.spanIds)];
      if (spans.length) operations.push({ kind: 'suppress_spans', spans, mode: 'privacy_erase' });
      const audit: Revision = { id: 'rev_' + hashJson([chatId, parent, operations]), chatId, parent, createdAt: Date.now(), operations };
      rows.push(audit);
      changed.add(audit);
    }
    validateRevisions(rows, chatId);
    const dirtyRevisionBuckets = revisionBuckets(rows);
    for (const [bucket, revisions] of dirtyRevisionBuckets) {
      if (!revisions?.some(row => changed.has(row))) dirtyRevisionBuckets.delete(bucket);
    }
    const bucketOf = (d: FloorDelta) => String(Math.floor(d.floorId / DELTA_BUCKET_SIZE));
    const affected = new Set([...dirty].map(bucketOf));
    const dirtyDeltaBuckets = new Map<string, FloorDelta[]>();
    for (const delta of deltas) {
      const key = bucketOf(delta);
      if (!affected.has(key)) continue;
      if (!dirtyDeltaBuckets.has(key)) dirtyDeltaBuckets.set(key, []);
      dirtyDeltaBuckets.get(key)!.push(delta);
    }
    // 召回快照中的查询、原文和 Wire 均可能包含已删除内容。
    if (floors.size) meta.recalls = [];
    const { dirtyVectorBuckets } = await this.indexes.pruneVectorsUnlocked(manifest, removeVector);
    return { dirtyRevisionBuckets, dirtyVectorBuckets, dirtyDeltaBuckets, nextMeta: meta, nextCovenantMeta, privacyErase: true };
  }
}

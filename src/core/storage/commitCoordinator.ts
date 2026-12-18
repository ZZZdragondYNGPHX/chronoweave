import type { SimulationChunkPayload, SimulationDelta, SimulationMetaPayload } from '../../types/simulation';
import type { CovenantMetaPayload } from '../../types/covenant';
import type { FloorDelta } from '../../types/graph';
import type { Revision } from '../../types/cognitive';
import { devLogger } from '../devLogger';
import { hashChatId } from '../hash';
import { MemoryFileTransport, normalizeServerPath, toServerPath, type ChunkCache, type LocalFileTransport } from './fileTransport';
import { deltaChunkFileName, manifestFileName, manifestServerPath, metaFileName, covenantMetaFileName,
  simMetaFileName, simChunkFileName, parseManifest, vectorChunkFileName, revisionChunkFileName, manifestReferences,
  type ChatStorageManifest } from './manifestStore';
import type { ChatMetaPayload, DeltaChunkPayload } from './snapshotRepository';
import type { RevisionChunkPayload } from './revisionRepository';
import { encodeVectorChunk, type VectorRecord } from './derivedIndexStore';

const TEXT_ENCODER = new TextEncoder();
export interface GraphStorageOptions {
  transport?: LocalFileTransport;
  chunkCache?: ChunkCache | null;
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  return new DOMException(typeof reason === 'string' && reason ? reason : '已取消', 'AbortError');
}

function createNonce(): string {
  return Math.random().toString(36).slice(2, 8).padEnd(6, '0');
}

function encodeJsonBytes(value: unknown): Uint8Array {
  return TEXT_ENCODER.encode(JSON.stringify(value));
}

class ManifestConflictError extends Error {
  constructor() { super('本地记忆 Manifest 版本冲突'); }
}

// Only errors from decoding or validating bytes belong here. Fetch, cache and
// stream failures can also be TypeErrors, even with no useful error message.
class ShardParseError extends Error {}

export function isDeterministicShardCorruption(error: unknown): boolean {
  if (!(error instanceof ShardParseError)) return false;
  return error.cause instanceof SyntaxError || error.cause instanceof TypeError
    || /^(?:本地推演|本地默契|推演 |默契|备份 )/.test(error.message);
}

// 同一宿主内按 chat 串行，Web Locks 可用时覆盖同源标签页。多设备间没有共享锁，
// 提交前的版本比较只能发现已落盘的冲突，无法替代服务端原子条件写入。
const CHAT_LOCKS_SYMBOL = Symbol.for('chronoweave.storage.chatLocks');
const chatLocks: Map<string, Promise<void>> =
  ((globalThis as Record<symbol, Map<string, Promise<void>> | undefined>)[CHAT_LOCKS_SYMBOL] ??= new Map());

async function runWithCrossTabLock<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
  const webLocks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (webLocks && typeof webLocks.request === 'function') {
    return await webLocks.request(`chronoweave:chat:${hashChatId(chatId)}`, () => fn());
  }
  return await fn();
}

export function withChatLock<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
  const locks = chatLocks;
  const previous = locks.get(chatId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => current);
  locks.set(chatId, tail);

  return previous.then(() => runWithCrossTabLock(chatId, async () => {
    for (let attempt = 0; ; attempt++) {
      try { return await fn(); }
      catch (error) {
        if (!(error instanceof ManifestConflictError) || attempt >= 4) throw error;
      }
    }
  })).finally(() => {
    release();
    if (locks.get(chatId) === tail) locks.delete(chatId);
  });
}

export interface CommitPlan {
  chatId: string;
  baseManifest: ChatStorageManifest | null;
  nextMeta?: ChatMetaPayload;
  nextSimMeta?: SimulationMetaPayload;
  nextCovenantMeta?: CovenantMetaPayload;
  dirtyRevisionBuckets?: Map<string, Revision[] | null>;
  dirtySimBuckets?: Map<string, SimulationDelta[] | null>;
  dirtyDeltaBuckets?: Map<string, FloorDelta[] | null>;
  dirtyVectorBuckets?: Map<string, VectorRecord[] | null>;
  replaceAll?: boolean;
  privacyErase?: boolean;
  signal?: AbortSignal;
  shouldAbort?: () => boolean;
  shouldProceed?: () => boolean;
}

export class CommitCoordinator {
  readonly transport: LocalFileTransport;
  readonly chunkCache: ChunkCache | null;
  readonly withChatLock = withChatLock;
  private readonly pendingCacheErase = new Map<string, 'running' | 'retry' | 'done'>();

  constructor(options: GraphStorageOptions = {}) {
    this.transport = options.transport ?? new MemoryFileTransport();
    this.chunkCache = options.chunkCache ?? null;
  }

  async readManifestUnlocked(chatId: string, signal?: AbortSignal): Promise<ChatStorageManifest | null> {
    const path = manifestServerPath(hashChatId(chatId));
    // Manifest is mutable and MUST NEVER be read from or stored in IndexedDbChunkCache.
    const bytes = await this.transport.readBytes(path, { noCache: true, signal });
    if (!bytes) return null;
    const manifest = parseManifest(bytes, chatId);
    this.retryCacheErase(manifest);
    return manifest;
  }

  async readChunkParsedUnlocked<T>(
    path: string,
    parse: (bytes: Uint8Array) => T,
    signal?: AbortSignal,
  ): Promise<T> {
    const normalized = normalizeServerPath(path);
    signal?.throwIfAborted();
    if (this.chunkCache && !this.pendingCacheErase.has(normalized)) {
      const cached = await this.chunkCache.get(normalized);
      if (cached) {
        try {
          return parse(cached);
        } catch {
          await this.evictCachedChunk(normalized);
        }
      }
    }
    const bytes = await this.transport.readBytes(normalized, { signal });
    if (!bytes) {
      throw new Error(`本地记忆分片丢失: ${normalized}`);
    }
    let parsed: T;
    try {
      parsed = parse(bytes);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new ShardParseError(error.message, { cause: error });
    }
    if (this.chunkCache) {
      await this.chunkCache.set(normalized, bytes);
    }
    return parsed;
  }

  private async bestEffortDeleteFile(path: string, evictCache: boolean): Promise<void> {
    if (evictCache) await this.evictCachedChunk(path);
    try {
      await this.transport.deleteFile(path);
    } catch (error) {
      devLogger.log('warn', 'storage', `清理旧本地分片失败: ${path}`, error);
    }
  }

  private async evictCachedChunk(path: string, privacyErase = false) {
    if (!this.chunkCache) return;
    try {
      await this.chunkCache.delete(path, privacyErase);
      if (privacyErase) this.pendingCacheErase.set(path, 'done');
    } catch (error) {
      if (privacyErase) this.pendingCacheErase.set(path, 'retry');
      devLogger.log('warn', 'storage', privacyErase ? '本机缓存擦除失败，下次提交时重试' : '本机旧缓存删除失败', { path, error });
    }
  }

  private retryCacheErase(manifest: ChatStorageManifest, retryFailed = false) {
    if (!this.chunkCache) return;
    // 旧版清单只有 pendingErase。缓存事务不占用聊天写锁，也不影响主分片删除。
    for (const path of manifest.pendingCacheErase ?? manifest.pendingErase ?? []) {
      const status = this.pendingCacheErase.get(path);
      if (status && !(retryFailed && status === 'retry')) continue;
      this.pendingCacheErase.set(path, 'running');
      void this.evictCachedChunk(path, true);
    }
  }

  async finishErasureUnlocked(manifest: ChatStorageManifest | null): Promise<void> {
    if (!manifest) return;
    this.retryCacheErase(manifest, true);
    const paths = manifest.pendingErase ?? [];
    if (!paths.length) return;
    const results = await Promise.allSettled(paths.map(path => this.transport.deleteFile(path)));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), '隐私擦除已提交，旧分片清理失败');
  }

  async commitChatChangesUnlocked(plan: CommitPlan): Promise<ChatStorageManifest | null> {
    plan.signal?.throwIfAborted();
    if (plan.shouldAbort?.()) throw createAbortError();
    if (plan.shouldProceed && !plan.shouldProceed()) return null;

    await this.finishErasureUnlocked(plan.baseManifest);
    const chatHash = hashChatId(plan.chatId);
    const nextRevision = (plan.baseManifest?.revision ?? 0) + 1;
    const nonce = createNonce();

    const nextManifest: ChatStorageManifest = {
      version: 3,
      chatId: plan.chatId,
      revision: nextRevision,
      updatedAt: Date.now(),
      metaFile: plan.replaceAll ? null : (plan.baseManifest?.metaFile ?? null),
      revisionChunks: plan.replaceAll ? {} : { ...plan.baseManifest?.revisionChunks },
      deltaChunks: plan.replaceAll ? {} : { ...(plan.baseManifest?.deltaChunks ?? {}) },
      vectorChunks: plan.replaceAll ? {} : { ...(plan.baseManifest?.vectorChunks ?? {}) },
      simMetaFile: plan.replaceAll ? null : (plan.baseManifest?.simMetaFile ?? null),
      simChunks: plan.replaceAll ? {} : { ...(plan.baseManifest?.simChunks ?? {}) },
      covenantMetaFile: plan.replaceAll ? undefined : plan.baseManifest?.covenantMetaFile,
    };

    const stagedUploads: Array<{
      fileName: string;
      bytes: Uint8Array;
      apply: (serverPath: string) => void;
    }> = [];

    if (plan.nextMeta !== undefined) {
      stagedUploads.push({
        fileName: metaFileName(chatHash, nextRevision, nonce),
        bytes: encodeJsonBytes(plan.nextMeta),
        apply: serverPath => { nextManifest.metaFile = serverPath; },
      });
    }

    if (plan.nextSimMeta !== undefined) {
      stagedUploads.push({ fileName: simMetaFileName(chatHash, nextRevision, nonce), bytes: encodeJsonBytes(plan.nextSimMeta),
        apply: path => { nextManifest.simMetaFile = path; } });
    }
    if (plan.nextCovenantMeta !== undefined) {
      stagedUploads.push({ fileName: covenantMetaFileName(chatHash, nextRevision, nonce), bytes: encodeJsonBytes(plan.nextCovenantMeta),
        apply: path => { nextManifest.covenantMetaFile = path; } });
    }
    for (const [bucket, deltas] of plan.dirtySimBuckets ?? []) {
      if (!deltas?.length) delete nextManifest.simChunks![bucket];
      else {
        const payload: SimulationChunkPayload = { version: 3, chatId: plan.chatId, bucket: Number(bucket), deltas };
        stagedUploads.push({ fileName: simChunkFileName(chatHash, bucket, nextRevision, nonce), bytes: encodeJsonBytes(payload),
          apply: path => { nextManifest.simChunks![bucket] = path; } });
      }
    }

    for (const [bucket, revisions] of plan.dirtyRevisionBuckets ?? []) {
      if (!revisions?.length) delete nextManifest.revisionChunks![bucket];
      else {
        const payload: RevisionChunkPayload = { version: 3, chatId: plan.chatId, bucket: Number(bucket), revisions };
        stagedUploads.push({ fileName: revisionChunkFileName(chatHash, bucket, nextRevision, nonce), bytes: encodeJsonBytes(payload),
          apply: path => { nextManifest.revisionChunks![bucket] = path; } });
      }
    }

    if (plan.dirtyDeltaBuckets) {
      for (const [bucket, deltas] of plan.dirtyDeltaBuckets) {
        if (!deltas || deltas.length === 0) {
          delete nextManifest.deltaChunks[bucket];
        } else {
          const payload: DeltaChunkPayload = {
            version: 3,
            chatId: plan.chatId,
            bucket: Number(bucket),
            deltas,
          };
          stagedUploads.push({
            fileName: deltaChunkFileName(chatHash, bucket, nextRevision, nonce),
            bytes: encodeJsonBytes(payload),
            apply: serverPath => { nextManifest.deltaChunks[bucket] = serverPath; },
          });
        }
      }
    }

    if (plan.dirtyVectorBuckets) {
      for (const [bucket, records] of plan.dirtyVectorBuckets) {
        if (!records || records.length === 0) {
          delete nextManifest.vectorChunks[bucket];
        } else {
          stagedUploads.push({
            fileName: vectorChunkFileName(chatHash, bucket, nextRevision, nonce),
            bytes: encodeVectorChunk(records),
            apply: serverPath => { nextManifest.vectorChunks[bucket] = serverPath; },
          });
        }
      }
    }

    const attemptedPaths = new Set<string>();
    const uploadedForCache: Array<{ path: string; bytes: Uint8Array }> = [];
    const cleanupStaged = async (referenced = new Set<string>()) => {
      if (!attemptedPaths.size) return;
      await Promise.all([...attemptedPaths].filter(path => !referenced.has(path)).map(path => this.bestEffortDeleteFile(path, false)));
    };

    let manifestWriteAttempted = false;
    try {
      if (stagedUploads.length) {
        const results = await Promise.allSettled(stagedUploads.map(async item => {
          const expectedPath = toServerPath(item.fileName);
          attemptedPaths.add(expectedPath);
          const serverPath = normalizeServerPath(await this.transport.writeBytes(item.fileName, item.bytes, plan.signal));
          if (serverPath !== expectedPath) throw new Error('本地分片上传返回的路径与预期不符');
          item.apply(serverPath);
          uploadedForCache.push({ path: serverPath, bytes: item.bytes });
        }));
        const firstRejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (firstRejected) throw firstRejected.reason;
      }

      if (plan.signal?.aborted) throw createAbortError(plan.signal.reason);
      if (plan.shouldAbort?.()) throw createAbortError();
      if (plan.shouldProceed && !plan.shouldProceed()) {
        await cleanupStaged();
        return null;
      }

      const latest = await this.readManifestUnlocked(plan.chatId, plan.signal);
      if ((latest?.revision ?? 0) !== (plan.baseManifest?.revision ?? 0)) throw new ManifestConflictError();
      if (plan.signal?.aborted) throw createAbortError(plan.signal.reason);
      if (plan.shouldAbort?.()) throw createAbortError();
      if (plan.shouldProceed && !plan.shouldProceed()) {
        await cleanupStaged();
        return null;
      }

      if (plan.privacyErase) {
        const active = manifestReferences(nextManifest);
        nextManifest.pendingErase = [...manifestReferences(plan.baseManifest)].filter(path => !active.has(path));
      }
      // 只继承当前聊天尚未完成的任务，普通写入和整库替换也不能丢失重试记录。
      const previous = latest?.pendingCacheErase ?? (this.chunkCache ? latest?.pendingErase : undefined) ?? [];
      const completed: string[] = [], pending: string[] = [];
      for (const path of previous) {
        if (this.pendingCacheErase.get(path) === 'done') completed.push(path);
        else pending.push(path);
      }
      if (this.chunkCache && nextManifest.pendingErase) pending.push(...nextManifest.pendingErase);
      if (pending.length) nextManifest.pendingCacheErase = pending;

      // Single atomic commit point: overwrite manifest without abort signal so a server-committed
      // manifest can never have its newly referenced chunks deleted by a client-side race.
      const manifestName = manifestFileName(chatHash);
      const expectedManifestPath = toServerPath(manifestName);
      manifestWriteAttempted = true;
      const manifestPath = normalizeServerPath(await this.transport.writeBytes(manifestName, encodeJsonBytes(nextManifest)));
      if (manifestPath !== expectedManifestPath) throw new Error('本地 Manifest 上传返回的路径与预期不符');
      for (const path of completed) this.pendingCacheErase.delete(path);
    } catch (error) {
      if (manifestWriteAttempted) {
        // A lost response can follow a successful write. Only collect proven-unreferenced files;
        // if our own manifest landed, also collect obsolete chunks replaced by this commit.
        let persisted: ChatStorageManifest | null;
        try {
          persisted = await this.readManifestUnlocked(plan.chatId);
        } catch {
          // 无法确认提交结果，保留可能已被引用的分片。
          throw error;
        }
        const active = manifestReferences(persisted);
        await cleanupStaged(active);
        if (persisted && persisted.revision === nextManifest.revision && persisted.updatedAt === nextManifest.updatedAt
          && [...attemptedPaths].every(path => active.has(path))) {
          await this.collectObsolete(plan.baseManifest, persisted);
        }
      } else await cleanupStaged();
      throw error;
    }

    await this.collectObsolete(plan.baseManifest, nextManifest);
    if (this.chunkCache && uploadedForCache.length) {
      await Promise.all(uploadedForCache.map(({ path, bytes }) => this.chunkCache!.set(path, bytes)));
    }
    return nextManifest;
  }

  private async collectObsolete(previous: ChatStorageManifest | null, current: ChatStorageManifest): Promise<void> {
    if (current.pendingErase) return this.finishErasureUnlocked(current);
    const referenced = manifestReferences(current);
    const obsolete = [...manifestReferences(previous)].filter(path => !referenced.has(path));
    await Promise.all(obsolete.map(path => this.bestEffortDeleteFile(path, true)));
  }
}

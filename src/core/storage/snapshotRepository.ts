import { createEmptyManualSimulationOverrides, type SimulationChunkPayload, type SimulationDelta, type SimulationExportSlice, type SimulationInjectionSnapshot, type SimulationMetaPayload, type ManualSimulationOverrides, type SimulationSource } from '../../types/simulation';
import { createEmptyManualCovenantOverrides, type ContinuityAlert, type ContinuityAlertReview, type CovenantMetaPayload, type ManualCovenantOverrides, type StageDeliveryRecord } from '../../types/covenant';
import type { ChapterSummaryNode, FloorDelta, GraphExportBundle, ManualGraphOverrides } from '../../types/graph';
import { createEmptyManualOverrides } from '../../types/graph';
import type { RecallSnapshot } from '../../types/recall';
import { erasureTargets, scrubMemory } from './privacyErase';
import { devLogger } from '../devLogger';
import { isFloorDeltaValid } from '../ledger';
import { compileDeltaToRevision, type Revision } from '../cognitive';
import { revisionBuckets, RevisionRepository } from './revisionRepository';
import { validateDeltaRevision, validateManualOverrides, validateRevisions, parseDeltaKey, object, simGroups, stageDelivery, covenantOverridesSchema, validateSimDelta, validateSimulationSlice, validateCovenantOverrides } from './bundleCodec';
import { createAbortError, isDeterministicShardCorruption, withChatLock, type CommitCoordinator, type CommitPlan } from './commitCoordinator';
import { CHAPTER_VECTOR_BUCKET, DELTA_BUCKET_SIZE, type ChatStorageManifest } from './manifestStore';
import { splitChapter, splitEmbeddings, vectorBucket, type DerivedIndexStore, type VectorRecord } from './derivedIndexStore';

const TEXT_DECODER = new TextDecoder();

export interface ChatMetaPayload {
  version: 3;
  chatId: string;
  overrides: ManualGraphOverrides;
  chapters: Array<Omit<ChapterSummaryNode, 'embedding'>>;
  recalls: RecallSnapshot[];
}

export interface DeltaChunkPayload {
  version: 3;
  chatId: string;
  bucket: number;
  deltas: FloorDelta[];
}

interface DeltaMutationContext {
  loadDeltas: () => Promise<FloorDelta[]>;
}
type GraphUpdater = (current: ManualGraphOverrides) => void;
type LockedGraphUpdater = (current: ManualGraphOverrides, context: DeltaMutationContext) => void | Promise<void>;
type GraphCommit = { overrides: ManualGraphOverrides; committed: boolean };
type SimulationMutation = ManualSimulationOverrides | void | false;
type SimulationMutator = (current: ManualSimulationOverrides, context: DeltaMutationContext) => SimulationMutation | Promise<SimulationMutation>;
type CovenantMutation = ManualCovenantOverrides | void | false;
interface CovenantMutationContext extends DeltaMutationContext {
  loadOverrides: () => Promise<ManualGraphOverrides>;
  updateOverrides: (updater: (current: ManualGraphOverrides) => void) => Promise<ManualGraphOverrides>;
}

export interface DeltaStatusUpdate {
  key: string; expectedExtractedAt?: number; expectedStatus?: FloorDelta['status']; expectedProseHash?: string; expectedInputHash?: string;
  status: FloorDelta['status']; invalidateProseHash?: boolean; errorMessage?: string;
  skipIfValid?: boolean;
  skipIfValidProseHash?: string;
  skipIfValidPairedUserProseHash?: string;
}

interface DeltaSaveOptions {
  // Evaluate against the current simulation under the same lock as the floor revision.
  reception?: { appendOnly?: boolean; apply: (delta: FloorDelta, simulation: SimulationExportSlice) => boolean };
  skipIfValid?: boolean;
  observeBeforeSave?: (previous: FloorDelta | undefined, later: FloorDelta[], overrides: ManualGraphOverrides) => void;
  prepareDelta?: (delta: FloorDelta, overrides: ManualGraphOverrides) => void;
  updateOverrides?: (overrides: ManualGraphOverrides) => void;
}

interface SimulationSaveOptions {
  checkLatest?: (readers: DeltaMutationContext & { loadSimulation: () => Promise<SimulationExportSlice> }) => boolean | Promise<boolean>;
}

// Legacy stale statuses can be projected as valid, but remain replaceable on disk.
function hasPublishedDelta(existing: FloorDelta | undefined, proseHash: string | undefined, pairedUserProseHash?: string): boolean {
  return !!proseHash && isFloorDeltaValid(existing) && existing.status === 'ok' && existing.proseHash === proseHash
    && (existing.pairedUserProseHash ?? '') === (pairedUserProseHash ?? '');
}

const deltaBucket = (floorId: number): string => String(Math.floor(floorId / DELTA_BUCKET_SIZE));
const compareDeltas = (a: FloorDelta, b: FloorDelta): number => a.floorId - b.floorId || a.swipeId - b.swipeId || a.key.localeCompare(b.key);
const compareChapters = (a: { floorStart: number; floorEnd: number; id: string }, b: { floorStart: number; floorEnd: number; id: string }): number =>
  a.floorStart - b.floorStart || a.floorEnd - b.floorEnd || a.id.localeCompare(b.id);
const compareNumericBuckets = (a: string, b: string): number => Number(a) - Number(b);
const isGenerationRecall = (row: RecallSnapshot) => typeof row.rollContextKey === 'string' && !!row.rollContextKey.trim();
const newestRecallFirst = (a: RecallSnapshot, b: RecallSnapshot) => b.timestamp - a.timestamp;

function retainRecalls(rows: RecallSnapshot[]): RecallSnapshot[] {
  rows.sort(newestRecallFirst);
  const kept = rows.slice(0, 3);
  // X-Ray previews share the three slots, but must leave one for the last generation.
  if (rows.length > 3 && !kept.some(isGenerationRecall)) {
    const generation = rows.find(isGenerationRecall);
    if (generation) kept[2] = generation;
  }
  return kept;
}

function createEmptyMeta(chatId: string): ChatMetaPayload {
  return {
    version: 3,
    chatId,
    overrides: createEmptyManualOverrides(),
    chapters: [],
    recalls: [],
  };
}

function parseMetaChunk(bytes: Uint8Array, expectedChatId: string): ChatMetaPayload {
  const parsed = JSON.parse(TEXT_DECODER.decode(bytes)) as Partial<ChatMetaPayload>;
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 3 || parsed.chatId !== expectedChatId) {
    throw new Error('本地记忆元数据分片无效');
  }
  validateManualOverrides(parsed.overrides, expectedChatId);
  return {
    version: 3,
    chatId: parsed.chatId,
    overrides: parsed.overrides ?? createEmptyManualOverrides(),
    chapters: Array.isArray(parsed.chapters) ? parsed.chapters : [],
    recalls: Array.isArray(parsed.recalls) ? parsed.recalls : [],
  };
}

function parseDeltaChunk(bytes: Uint8Array, expectedChatId: string): FloorDelta[] {
  const parsed = JSON.parse(TEXT_DECODER.decode(bytes)) as Partial<DeltaChunkPayload>;
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 3 || parsed.chatId !== expectedChatId || !Array.isArray(parsed.deltas)) {
    throw new Error('本地记忆楼层分片无效');
  }
  for (const delta of parsed.deltas) validateDeltaRevision(delta);
  return parsed.deltas;
}

type AffectedSource = (source: SimulationSource) => boolean;
function referencesAffectedSource(value: { source?: SimulationSource; sourcePath?: SimulationSource[] }, affected: AffectedSource): boolean {
  return !!(value.source && affected(value.source) || value.sourcePath?.some(affected));
}

function invalidateSources(overrides: ManualGraphOverrides, rows: FloorDelta[], affected: AffectedSource) {
  const sources = new Set(rows.filter(affected).map(row => (row.revision ?? compileDeltaToRevision(row)).sourceId));
  const before = JSON.stringify(overrides);
  if (overrides.alertGuessBeliefs) overrides.alertGuessBeliefs = overrides.alertGuessBeliefs.filter(guess =>
    !referencesAffectedSource(guess, affected) && !affected(guess));
  if (overrides.alertKnowledgeGrants) overrides.alertKnowledgeGrants = overrides.alertKnowledgeGrants.filter(grant =>
    !referencesAffectedSource(grant, affected) && (!grant.edge || !affected({ floorId: grant.edge.sourceFloor, swipeId: grant.edge.sourceSwipeId })));
  overrides.revisions = overrides.revisions.filter(row => {
    if (row.sourceId && sources.has(row.sourceId)) {
      if (!row.operations.some(op => op.kind === 'retract' && op.reason === 'user_delete' && op.contentHash && op.claimSignature)) return false;
      delete row.sourceId;
    }
    return !row.operations.some(op => op.kind === 'set_time_mark' && affected(op));
  });
  return before !== JSON.stringify(overrides);
}

export class SnapshotRepository {
  protected readonly recallChatMap = new Map<string, string>();

  protected readonly revisions: RevisionRepository;

  constructor(protected readonly coordinator: CommitCoordinator, protected readonly indexes: DerivedIndexStore) {
    this.revisions = new RevisionRepository(coordinator, indexes, async (chatId, manifest) => ({
      meta: await this.readMetaUnlocked(chatId, manifest),
      deltas: await this.readAllDeltasUnlocked(chatId, manifest),
    }), (chatId, manifest) => this.readCovenantMetaUnlocked(chatId, manifest));
  }

  /** 同一次 Manifest 发布替换抽取修订与 Delta，保留独立追加的修订。 */
  private async revisionChanges(chatId: string, manifest: ChatStorageManifest | null, buckets: Map<string, FloorDelta[] | null>, cached?: Revision[]) {
    const existing = cached ?? await this.revisions.readUnlocked(chatId, manifest);
    const replaced = new Set<string>();
    for (const bucket of buckets.keys()) {
      const before = await this.readDeltaBucketUnlocked(chatId, manifest, bucket);
      for (const d of before) if (isFloorDeltaValid(d)) replaced.add(d.revision?.id ?? compileDeltaToRevision(d).id);
    }
    const rows = existing.filter(r => !replaced.has(r.id));
    for (const list of buckets.values()) for (const delta of list ?? []) {
      if (!isFloorDeltaValid(delta)) continue;
      validateDeltaRevision(delta);
      rows.push(delta.revision ?? compileDeltaToRevision(delta));
    }
    const ids = new Set(rows.map(row => row.id));
    // 保留 existing 作为分片差异基线。父链修复与跨桶 Delta 副本必须一起发布。
    const detached = new Set<string>();
    for (const [index, row] of rows.entries()) {
      if (!row.parent || ids.has(row.parent)) continue;
      const { parent, ...root } = row;
      rows[index] = root;
      detached.add(row.id);
      for (const op of row.operations) {
        if (op.kind !== 'register_source' || op.source.id !== row.sourceId) continue;
        const key = deltaBucket(op.source.floorId);
        if (buckets.has(key)) continue;
        const siblings = await this.readDeltaBucketUnlocked(chatId, manifest, key);
        if (siblings.some(d => d.revision?.id === row.id)) buckets.set(key, siblings);
      }
    }
    for (const list of buckets.values()) for (const delta of list ?? []) {
      const row = delta.revision;
      if (row?.parent && (detached.has(row.id) || !isFloorDeltaValid(delta))) delete row.parent;
    }
    validateRevisions(rows, chatId);
    const changes = revisionBuckets(rows);
    for (const [key, old] of revisionBuckets(existing)) {
      if (!changes.has(key)) changes.set(key, null);
      else if (JSON.stringify(changes.get(key)) === JSON.stringify(old)) changes.delete(key);
    }
    return changes;
  }

  private async readMetaUnlocked(chatId: string, manifest: ChatStorageManifest | null, signal?: AbortSignal): Promise<ChatMetaPayload> {
    if (!manifest?.metaFile) return createEmptyMeta(chatId);
    return this.coordinator.readChunkParsedUnlocked(manifest.metaFile, bytes => parseMetaChunk(bytes, chatId), signal);
  }

  private async readDeltaBucketUnlocked(
    chatId: string,
    manifest: ChatStorageManifest | null,
    bucket: string,
    signal?: AbortSignal,
  ): Promise<FloorDelta[]> {
    const path = manifest?.deltaChunks[bucket];
    if (!path) return [];
    return this.coordinator.readChunkParsedUnlocked(path, bytes => parseDeltaChunk(bytes, chatId), signal);
  }

  private async readAllDeltasUnlocked(
    chatId: string,
    manifest: ChatStorageManifest | null,
    signal?: AbortSignal,
  ): Promise<FloorDelta[]> {
    if (!manifest) return [];
    const buckets = Object.keys(manifest.deltaChunks).sort(compareNumericBuckets);
    if (!buckets.length) return [];
    const chunks = await Promise.all(
      buckets.map(bucket => this.readDeltaBucketUnlocked(chatId, manifest, bucket, signal)),
    );
    return chunks.flat().sort(compareDeltas);
  }

  private async readSimBucketUnlocked(chatId: string, manifest: ChatStorageManifest | null, bucket: string, signal?: AbortSignal): Promise<SimulationDelta[]> {
    const path = manifest?.simChunks?.[bucket];
    if (!path) return [];
    return this.coordinator.readChunkParsedUnlocked(path, bytes => {
      const payload = JSON.parse(TEXT_DECODER.decode(bytes)) as SimulationChunkPayload;
      if (payload.version !== 3 || payload.chatId !== chatId || payload.bucket !== Number(bucket) || !Array.isArray(payload.deltas)) throw new Error('本地推演分片无效');
      for (const delta of payload.deltas) {
        validateSimDelta(delta, chatId);
        if (deltaBucket(delta.floorId) !== bucket) throw new Error('本地推演分片楼层无效');
      }
      return payload.deltas;
    }, signal);
  }
  private async readSimulationMetaUnlocked(chatId: string, manifest: ChatStorageManifest | null, signal?: AbortSignal): Promise<SimulationMetaPayload> {
    if (manifest?.simMetaFile) {
      const meta = await this.coordinator.readChunkParsedUnlocked(manifest.simMetaFile, bytes => {
        const value = JSON.parse(TEXT_DECODER.decode(bytes)) as SimulationMetaPayload;
        if (value.version !== 3 || value.chatId !== chatId) throw new Error('本地推演元数据无效');
        validateSimulationSlice({ deltas: [], overrides: value.overrides, injectionSnapshot: value.injectionSnapshot }, chatId);
        return value;
      }, signal);
      return meta;
    }
    return { version: 3, chatId, overrides: createEmptyManualSimulationOverrides(), injectionSnapshot: null };
  }
  private async readSimulationUnlocked(chatId: string, manifest: ChatStorageManifest | null, signal?: AbortSignal): Promise<SimulationExportSlice> {
    const { overrides, injectionSnapshot } = await this.readSimulationMetaUnlocked(chatId, manifest, signal);
    const buckets = Object.keys(manifest?.simChunks ?? {}).sort(compareNumericBuckets);
    const deltas = (await Promise.all(buckets.map(bucket => this.readSimBucketUnlocked(chatId, manifest, bucket, signal)))).flat().sort((a, b) => a.floorId - b.floorId || a.swipeId - b.swipeId);
    return { deltas, overrides, injectionSnapshot };
  }
  async loadSimulation(chatId: string): Promise<SimulationExportSlice> {
    return withChatLock(chatId, async () => this.readSimulationUnlocked(chatId, await this.coordinator.readManifestUnlocked(chatId)));
  }
  async putSimulationDelta(delta: SimulationDelta, signal?: AbortSignal, shouldProceed?: () => boolean, options?: SimulationSaveOptions): Promise<boolean> {
    validateSimDelta(delta, delta.chatId);
    delta = structuredClone(delta);
    return await withChatLock(delta.chatId, async () => {
      signal?.throwIfAborted();
      if (shouldProceed && !shouldProceed()) return false;
      const manifest = await this.coordinator.readManifestUnlocked(delta.chatId, signal), bucket = deltaBucket(delta.floorId);
      // Both readers must use the same manifest and be rebuilt on every revision retry.
      let latest: SimulationExportSlice | undefined;
      if (options?.checkLatest && !await options.checkLatest({
        loadDeltas: () => this.readAllDeltasUnlocked(delta.chatId, manifest, signal),
        loadSimulation: async () => latest ??= await this.readSimulationUnlocked(delta.chatId, manifest, signal),
      })) return false;
      const existing = latest ? latest.deltas.filter(item => deltaBucket(item.floorId) === bucket)
        : await this.readSimBucketUnlocked(delta.chatId, manifest, bucket, signal);
      const previous = existing.find(item => item.key === delta.key);
      const pathChanged = JSON.stringify(previous?.sourcePath) !== JSON.stringify(delta.sourcePath);
      const ticks = new Map((previous?.ticks ?? []).map(tick => [tick.id, { ...tick,
        ...(!tick.sourcePath && pathChanged ? { sourcePath: previous?.sourcePath ?? [{ floorId: delta.floorId, swipeId: delta.swipeId }] } : {}) }]));
      for (const tick of delta.ticks) ticks.set(tick.id, tick);
      const merged = { ...delta, ticks: [...ticks.values()].sort((a, b) => a.createdAt - b.createdAt) };
      const deltas = [...existing.filter(item => item.key !== delta.key), merged].sort((a, b) => a.floorId - b.floorId || a.swipeId - b.swipeId);
      const committed = await this.coordinator.commitChatChangesUnlocked({ chatId: delta.chatId, baseManifest: manifest, dirtySimBuckets: new Map([[bucket, deltas]]), signal, shouldProceed });
      return committed !== null;
    });
  }
  /** A revision conflict reruns the mutator with the latest persisted overrides. */
  mutateSimulationOverrides(chatId: string, mutator: SimulationMutator, signal?: AbortSignal, shouldProceed?: () => boolean): Promise<ManualSimulationOverrides> {
    return this.saveSimulationOverrides(chatId, mutator, signal, shouldProceed);
  }
  saveSimulationOverrides(chatId: string, value: ManualSimulationOverrides, signal?: AbortSignal): Promise<void>;
  saveSimulationOverrides(chatId: string, value: SimulationMutator, signal?: AbortSignal, shouldProceed?: () => boolean): Promise<ManualSimulationOverrides>;
  async saveSimulationOverrides(chatId: string, value: ManualSimulationOverrides | SimulationMutator, signal?: AbortSignal, shouldProceed?: () => boolean): Promise<ManualSimulationOverrides | void> {
    if (typeof value !== 'function') validateSimulationSlice({ deltas: [], overrides: value, injectionSnapshot: null }, chatId);
    const change = typeof value === 'function' ? value : structuredClone(value);
    return withChatLock(chatId, async () => {
      signal?.throwIfAborted();
      const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
      const { overrides: current, injectionSnapshot } = await this.readSimulationMetaUnlocked(chatId, manifest, signal);
      signal?.throwIfAborted();
      if (shouldProceed && !shouldProceed()) return current;
      let overrides: ManualSimulationOverrides;
      if (typeof change === 'function') {
        const draft = structuredClone(current);
        const result = await change(draft, { loadDeltas: () => this.readAllDeltasUnlocked(chatId, manifest, signal) });
        signal?.throwIfAborted();
        if (result === false) return current;
        overrides = result === undefined ? draft : result;
        validateSimulationSlice({ deltas: [], overrides, injectionSnapshot }, chatId);
        overrides = structuredClone(overrides);
      } else overrides = change;
      const committed = await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest: manifest,
        nextSimMeta: { version: 3, chatId, overrides, injectionSnapshot }, signal, shouldProceed });
      if (typeof change === 'function') return committed ? overrides : current;
    });
  }
  async saveSimulationInjectionSnapshot(snapshot: SimulationInjectionSnapshot, signal?: AbortSignal): Promise<void> {
    validateSimulationSlice({ deltas: [], overrides: createEmptyManualSimulationOverrides(), injectionSnapshot: snapshot }, snapshot.chatId);
    snapshot = structuredClone(snapshot);
    await withChatLock(snapshot.chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(snapshot.chatId, signal);
      const existing = await this.readSimulationMetaUnlocked(snapshot.chatId, manifest, signal);
      await this.coordinator.commitChatChangesUnlocked({ chatId: snapshot.chatId, baseManifest: manifest, nextSimMeta: { version: 3, chatId: snapshot.chatId, overrides: existing.overrides, injectionSnapshot: structuredClone(snapshot) }, signal });
    });
  }
  async resetSimulation(chatId: string, signal?: AbortSignal): Promise<void> {
    await withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
      if (!manifest || (!manifest.simMetaFile && !Object.keys(manifest.simChunks ?? {}).length)) return;
      const dirtySimBuckets = new Map<string, SimulationDelta[] | null>(Object.keys(manifest.simChunks ?? {}).map(bucket => [bucket, null]));
      await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest: manifest, dirtySimBuckets,
        nextSimMeta: { version: 3, chatId, overrides: createEmptyManualSimulationOverrides(), injectionSnapshot: null }, signal });
    });
  }
  private async simulationInvalidationPlanUnlocked(
    chatId: string, affected: AffectedSource, manifest: ChatStorageManifest | null, mode: 'strict' | 'floor' | 'swipe' = 'strict', signal?: AbortSignal,
  ): Promise<Pick<CommitPlan, 'nextSimMeta' | 'dirtySimBuckets'> | null> {
    if (!manifest?.simMetaFile && !Object.keys(manifest?.simChunks ?? {}).length) return null;
    const dirtySimBuckets = new Map<string, SimulationDelta[] | null>();
    const groups = Object.keys(simGroups) as Array<keyof typeof simGroups>;
    for (const bucket of Object.keys(manifest?.simChunks ?? {})) {
      let entries: SimulationDelta[];
      try {
        entries = await this.readSimBucketUnlocked(chatId, manifest, bucket, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (mode === 'strict') throw error;
        if (isDeterministicShardCorruption(error)) {
          devLogger.log('warn', 'simulation', `推演分片损坏，隔离分片 ${bucket}`, error);
          dirtySimBuckets.set(bucket, null);
        } else if (mode === 'swipe') throw error;
        else devLogger.log('warn', 'simulation', `推演分片读取失败，保留原分片 ${bucket}`, error);
        continue;
      }
      const kept: SimulationDelta[] = [];
      for (const delta of entries) {
        if (affected(delta)) continue;
        // A later floor can contain ticks from multiple branches. Its path is
        // only the fallback for ticks written without their own path.
        const dropPath = delta.sourcePath?.some(affected);
        const ticks = delta.ticks.filter(tick => {
          if (tick.sourcePath?.some(affected) ?? dropPath) return false;
          return !groups.some(group => tick[group].some(item => referencesAffectedSource(item, affected)));
        });
        if (!dropPath && ticks.length === delta.ticks.length) kept.push(delta);
        else if (ticks.length) kept.push({ ...delta, sourcePath: dropPath ? undefined : delta.sourcePath, ticks });
      }
      if (kept.length !== entries.length || kept.some((entry, i) => entry !== entries[i])) dirtySimBuckets.set(bucket, kept);
    }
    const chunks = dirtySimBuckets.size ? { dirtySimBuckets } : null;
    if (!manifest?.simMetaFile) return chunks;
    let meta: SimulationMetaPayload;
    try {
      meta = await this.readSimulationMetaUnlocked(chatId, manifest, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (mode === 'strict') throw error;
      if (!isDeterministicShardCorruption(error)) {
        if (mode === 'swipe') throw error;
        devLogger.log('warn', 'simulation', '推演元数据读取失败，保留原分片', error);
        return chunks;
      }
      devLogger.log('warn', 'simulation', '推演元数据损坏，重置为空覆盖', error);
      return { ...chunks, nextSimMeta: { version: 3, chatId, overrides: createEmptyManualSimulationOverrides(), injectionSnapshot: null } };
    }
    let changed = meta.injectionSnapshot !== null;
    for (const key of Object.keys(meta.overrides) as Array<keyof ManualSimulationOverrides>) {
      const entries = meta.overrides[key];
      if (!entries) continue;
      const kept = entries.filter(op => !referencesAffectedSource('state' in op ? op.state : op, affected)
        && !('item' in op && op.item && referencesAffectedSource(op.item, affected))
        && !('patch' in op && referencesAffectedSource(op.patch, affected)));
      if (kept.length === entries.length) continue;
      Object.assign(meta.overrides, { [key]: kept });
      changed = true;
    }
    return changed ? { ...chunks, nextSimMeta: { ...meta, injectionSnapshot: null } } : chunks;
  }
  async invalidateSimulationDeltasFromFloor(chatId: string, fromFloorId: number): Promise<string[]> {
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      const plan = await this.simulationInvalidationPlanUnlocked(chatId, source => source.floorId >= fromFloorId, manifest);
      if (!plan) return [];
      const before = (await this.readSimulationUnlocked(chatId, manifest)).deltas;
      const removed = before.filter(delta => plan.dirtySimBuckets?.has(deltaBucket(delta.floorId)) && !plan.dirtySimBuckets.get(deltaBucket(delta.floorId))?.some(item => item.key === delta.key)).map(delta => delta.key);
      await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest: manifest, ...plan }); return removed;
    });
  }
  private async readCovenantMetaUnlocked(chatId: string, manifest: ChatStorageManifest | null, signal?: AbortSignal): Promise<CovenantMetaPayload> {
    if (!manifest?.covenantMetaFile) return { version: 3, chatId, overrides: createEmptyManualCovenantOverrides() };
    return this.coordinator.readChunkParsedUnlocked(manifest.covenantMetaFile, bytes => {
      const meta: unknown = JSON.parse(TEXT_DECODER.decode(bytes));
      if (!object(meta) || meta.version !== 3 || meta.chatId !== chatId) throw new Error('本地默契元数据无效');
      return { version: 3, chatId, overrides: validateCovenantOverrides(meta.overrides) };
    }, signal);
  }
  async loadCovenantOverrides(chatId: string): Promise<ManualCovenantOverrides> {
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      return (await this.readCovenantMetaUnlocked(chatId, manifest)).overrides;
    });
  }
  async saveCovenantOverrides(chatId: string, overrides: ManualCovenantOverrides, signal?: AbortSignal): Promise<void> {
    overrides = structuredClone(validateCovenantOverrides(overrides));
    await withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
      await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest: manifest, nextCovenantMeta: { version: 3, chatId, overrides }, signal });
    });
  }
  /** A revision conflict reruns the mutator. Returning false skips the write. */
  async mutateCovenantOverrides(
    chatId: string,
    mutator: (current: ManualCovenantOverrides, context: CovenantMutationContext) => CovenantMutation | Promise<CovenantMutation>,
    signal?: AbortSignal,
    shouldProceed?: () => boolean,
  ): Promise<ManualCovenantOverrides> {
    return withChatLock(chatId, async () => {
      signal?.throwIfAborted();
      const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
      const meta = await this.readCovenantMetaUnlocked(chatId, manifest, signal);
      signal?.throwIfAborted();
      if (shouldProceed && !shouldProceed()) return meta.overrides;
      const draft = structuredClone(meta.overrides);
      // Read both drafts under the same lock. A retry must rebuild both from the new manifest.
      let graphMeta: ChatMetaPayload | undefined, nextMeta: ChatMetaPayload | undefined;
      const loadGraph = async () => graphMeta ??= await this.readMetaUnlocked(chatId, manifest, signal);
      const result = await mutator(draft, {
        loadDeltas: () => this.readAllDeltasUnlocked(chatId, manifest, signal),
        loadOverrides: async () => (await loadGraph()).overrides,
        updateOverrides: async updater => {
          nextMeta = await loadGraph();
          return this.updateOverrides(chatId, updater, nextMeta);
        },
      });
      signal?.throwIfAborted();
      if (result === false) return meta.overrides;
      const overrides = structuredClone(validateCovenantOverrides(result === undefined ? draft : result));
      const committed = await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest: manifest, nextMeta,
        nextCovenantMeta: { ...meta, overrides }, signal, shouldProceed });
      return committed ? overrides : meta.overrides;
    });
  }
  async recordStageDelivery(chatId: string, delivery: StageDeliveryRecord, maxKeep = 60, signal?: AbortSignal, shouldProceed?: () => boolean): Promise<void> {
    stageDelivery(delivery);
    delivery = structuredClone(delivery);
    const limit = Number.isFinite(maxKeep) ? Math.max(0, Math.trunc(maxKeep)) : 60;
    await this.mutateCovenantOverrides(chatId, overrides => {
      if (overrides.deliveries.some(item => item.id === delivery.id)) return false;
      overrides.deliveries.push(delivery);
      overrides.deliveries.sort((a, b) => a.createdAt - b.createdAt);
      if (overrides.deliveries.length > limit) overrides.deliveries.splice(0, overrides.deliveries.length - limit);
    }, signal, shouldProceed);
  }
  async resetCovenants(chatId: string, signal?: AbortSignal): Promise<void> {
    await withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
      if (!manifest) return;
      const meta = manifest.metaFile ? await this.readMetaUnlocked(chatId, manifest, signal) : undefined;
      const changed = meta?.overrides.alertKnowledgeGrants?.length || meta?.overrides.alertGuessBeliefs?.length;
      if (meta) delete meta.overrides.alertGuessBeliefs;
      if (meta) delete meta.overrides.alertKnowledgeGrants;
      if (!changed && !manifest.covenantMetaFile) return;
      await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest: manifest, signal, nextMeta: changed ? meta : undefined,
        nextCovenantMeta: { version: 3, chatId, overrides: createEmptyManualCovenantOverrides() } });
    });
  }
  private async covenantInvalidationPlanUnlocked(
    chatId: string, affected: AffectedSource, manifest: ChatStorageManifest | null, mode: 'floor' | 'swipe', signal?: AbortSignal,
  ): Promise<Pick<CommitPlan, 'nextCovenantMeta'> | null> {
    if (!manifest?.covenantMetaFile) return null;
    let meta: CovenantMetaPayload;
    try {
      meta = await this.readCovenantMetaUnlocked(chatId, manifest, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!isDeterministicShardCorruption(error)) {
        if (mode === 'swipe') throw error;
        devLogger.log('warn', 'covenant', '默契元数据读取失败，保留原分片', error);
        return null;
      }
      devLogger.log('warn', 'covenant', '默契元数据损坏，重置为空覆盖', error);
      return { nextCovenantMeta: { version: 3, chatId, overrides: createEmptyManualCovenantOverrides() } };
    }
    let changed = false;
    for (const key of Object.keys(covenantOverridesSchema) as Array<keyof ManualCovenantOverrides>) {
      const entries = meta.overrides[key];
      const kept = entries.filter(item => !referencesAffectedSource(item, affected)
        && !('floorId' in item && affected(item))
        && !('snapshot' in item && item.snapshot && referencesAffectedSource(item.snapshot, affected))
        && !('patch' in item && referencesAffectedSource(item.patch, affected))
        && !('participant' in item && referencesAffectedSource(item.participant, affected))
        && !('entry' in item && (affected(item.entry) || referencesAffectedSource(item.entry, affected))));
      if (kept.length === entries.length) continue;
      Object.assign(meta.overrides, { [key]: kept });
      changed = true;
    }
    return changed ? { nextCovenantMeta: meta } : null;
  }

  async getDeltas(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<FloorDelta[]> {
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest) return [];
      const deltas = await this.readAllDeltasUnlocked(chatId, manifest);
      if (options?.includeEmbeddings !== false) await this.indexes.attachVectorsUnlocked(manifest, deltas, []);
      return deltas;
    });
  }

  async getChapters(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<ChapterSummaryNode[]> {
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest?.metaFile) return [];
      const meta = await this.readMetaUnlocked(chatId, manifest);
      const chapters: ChapterSummaryNode[] = meta.chapters
        .map(chapter => structuredClone(chapter))
        .sort(compareChapters);
      if (options?.includeEmbeddings !== false) await this.indexes.attachVectorsUnlocked(manifest, [], chapters, true);
      return chapters;
    });
  }

  async saveChapter(chapter: ChapterSummaryNode, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await withChatLock(chapter.chatId, async () => {
      signal?.throwIfAborted();
      const manifest = await this.coordinator.readManifestUnlocked(chapter.chatId, signal);
      signal?.throwIfAborted();
      const meta = await this.readMetaUnlocked(chapter.chatId, manifest, signal);
      const split = splitChapter(chapter);
      const nextChapters = [...meta.chapters.filter(item => item.id !== chapter.id), split.meta].sort(compareChapters);

      const hasExistingChapterVectors = Boolean(manifest && Object.hasOwn(manifest.vectorChunks, CHAPTER_VECTOR_BUCKET));
      const existingVectors = hasExistingChapterVectors
        ? await this.indexes.readVectorBucketUnlocked(manifest, CHAPTER_VECTOR_BUCKET, signal)
        : [];
      const remainingVectors = existingVectors.filter(record => !(record.kind === 'chapter' && record.nodeId === chapter.id));
      if (split.vector) remainingVectors.push(split.vector);

      const dirtyVectorBuckets = new Map<string, VectorRecord[] | null>();
      if (remainingVectors.length > 0) {
        dirtyVectorBuckets.set(CHAPTER_VECTOR_BUCKET, remainingVectors);
      } else if (hasExistingChapterVectors) {
        dirtyVectorBuckets.set(CHAPTER_VECTOR_BUCKET, null);
      }

      await this.coordinator.commitChatChangesUnlocked({
        chatId: chapter.chatId,
        baseManifest: manifest,
        nextMeta: { ...meta, chapters: nextChapters },
        dirtyVectorBuckets,
        signal,
      });
    });
  }

  async deleteChapter(chatId: string, chapterId: string): Promise<void> {
    await withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest?.metaFile && !manifest?.vectorChunks[CHAPTER_VECTOR_BUCKET]) return;
      const meta = await this.readMetaUnlocked(chatId, manifest);
      const nextChapters = meta.chapters.filter(item => item.id !== chapterId);
      const chapterRemoved = nextChapters.length !== meta.chapters.length;

      const hasExistingVectors = Boolean(manifest && Object.hasOwn(manifest.vectorChunks, CHAPTER_VECTOR_BUCKET));
      const existingVectors = hasExistingVectors
        ? await this.indexes.readVectorBucketUnlocked(manifest, CHAPTER_VECTOR_BUCKET)
        : [];
      const nextVectors = existingVectors.filter(record => !(record.kind === 'chapter' && record.nodeId === chapterId));
      const vectorRemoved = nextVectors.length !== existingVectors.length;

      if (!chapterRemoved && !vectorRemoved) return;

      const dirtyVectorBuckets = new Map<string, VectorRecord[] | null>();
      if (vectorRemoved) {
        dirtyVectorBuckets.set(CHAPTER_VECTOR_BUCKET, nextVectors.length ? nextVectors : null);
      }

      await this.coordinator.commitChatChangesUnlocked({
        chatId,
        baseManifest: manifest,
        ...(chapterRemoved ? { nextMeta: { ...meta, chapters: nextChapters } } : {}),
        dirtyVectorBuckets,
      });
    });
  }

  /** A late semantic judgment may append alerts only to the exact committed extraction. */
  async appendContinuityAlerts(expected: FloorDelta, alerts: NonNullable<FloorDelta['continuityAlerts']>,
    signal: AbortSignal, shouldProceed: () => boolean): Promise<boolean> {
    const { chatId, floorId, key } = expected;
    return withChatLock(chatId, async () => {
      signal.throwIfAborted();
      if (!shouldProceed()) return false;
      const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
      if (!manifest) return false;
      const bucket = deltaBucket(floorId);
      const rows = await this.readDeltaBucketUnlocked(chatId, manifest, bucket, signal);
      const row = rows.find(d => d.key === key);
      if (!row || row.extractedAt !== expected.extractedAt || row.inputHash !== expected.inputHash
        || !hasPublishedDelta(row, expected.proseHash, expected.pairedUserProseHash) || !shouldProceed()) return false;
      const ids = new Set(row.continuityAlerts?.map(a => a.id));
      const additions = alerts.filter(a => !ids.has(a.id) && a.floorId === floorId && a.swipeId === row.swipeId);
      if (!additions.length) return true;
      row.continuityAlerts = [...row.continuityAlerts ?? [], ...additions];
      return !!await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest: manifest,
        dirtyDeltaBuckets: new Map([[bucket, rows]]), signal, shouldProceed });
    });
  }

  /** 所有楼层的解读与分支裁决使用同一份清单提交，任何楼层换版都放弃整批。 */
  async applyContinuityAlertReviews(groups: ReadonlyMap<FloorDelta, readonly ContinuityAlert[]>,
    reviews: ReadonlyMap<string, ContinuityAlertReview>, signal: AbortSignal, shouldProceed: () => boolean, expectedRevisionCount: number,
    updateResolutions?: (overrides: ManualCovenantOverrides, manual: ManualGraphOverrides, closed: Set<string>) => string[]): Promise<string[] | null> {
    const chatId = groups.keys().next().value?.chatId;
    if (!chatId || !reviews.size) return null;
    return withChatLock(chatId, async () => {
      signal.throwIfAborted();
      if (!shouldProceed()) return null;
      const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
      if (!manifest) return null;
      const manual = await this.readMetaUnlocked(chatId, manifest, signal);
      if (manual.overrides.revisions.length !== expectedRevisionCount || !shouldProceed()) return null;
      const dirtyDeltaBuckets = new Map<string, FloorDelta[]>();
      const pending = new Map(reviews);
      const closed = new Set<string>();
      for (const [expected, alerts] of groups) {
        if (!shouldProceed() || expected.chatId !== chatId) return null;
        const bucket = deltaBucket(expected.floorId);
        const rows = dirtyDeltaBuckets.get(bucket) ?? await this.readDeltaBucketUnlocked(chatId, manifest, bucket, signal);
        const row = rows.find(d => d.key === expected.key);
        if (!row || row.extractedAt !== expected.extractedAt || row.inputHash !== expected.inputHash
          || !hasPublishedDelta(row, expected.proseHash, expected.pairedUserProseHash) || !shouldProceed()) return null;
        const stored = new Map(row.continuityAlerts?.map(alert => [alert.id, alert]));
        for (const { id } of alerts) {
          const alert = stored.get(id), review = pending.get(id);
          if (!review || !alert || alert.floorId !== row.floorId || alert.swipeId !== row.swipeId) return null;
          if (alert.resolution !== 'open') closed.add(id);
          alert.auditReview = structuredClone(review);
          pending.delete(id);
        }
        dirtyDeltaBuckets.set(bucket, rows);
      }
      if (pending.size) return null;
      let autoDismissedIds: string[] = [];
      let nextCovenantMeta: CovenantMetaPayload | undefined;
      if (updateResolutions) {
        const meta = await this.readCovenantMetaUnlocked(chatId, manifest, signal);
        if (!shouldProceed()) return null;
        autoDismissedIds = updateResolutions(meta.overrides, manual.overrides, closed);
        if (autoDismissedIds.length) nextCovenantMeta = { ...meta, overrides: validateCovenantOverrides(meta.overrides) };
      }
      if (!shouldProceed()) return null;
      const committed = await this.coordinator.commitChatChangesUnlocked({ chatId, baseManifest: manifest, nextCovenantMeta,
        dirtyDeltaBuckets, signal, shouldProceed });
      return committed ? autoDismissedIds : null;
    });
  }

  async updateDeltaStatuses(updates: DeltaStatusUpdate[]): Promise<string[]> {
    if (!updates.length) return [];
    const grouped = new Map<string, Array<{ update: DeltaStatusUpdate; floorId: number }>>();
    for (const update of updates) {
      const parsed = parseDeltaKey(update.key);
      if (!parsed) continue;
      const list = grouped.get(parsed.chatId) ?? [];
      list.push({ update, floorId: parsed.floorId });
      grouped.set(parsed.chatId, list);
    }

    const updated: string[] = [];
    for (const [chatId, items] of grouped) {
      const chatUpdated = await withChatLock(chatId, async () => {
        const manifest = await this.coordinator.readManifestUnlocked(chatId);
        if (!manifest) return [];
        const neededBuckets = [...new Set(items.map(item => deltaBucket(item.floorId)))]
          .filter(bucket => Object.hasOwn(manifest.deltaChunks, bucket));
        if (!neededBuckets.length) return [];

        const bucketMaps = new Map<string, Map<string, FloorDelta>>();
        await Promise.all(neededBuckets.map(async bucket => {
          const deltas = await this.readDeltaBucketUnlocked(chatId, manifest, bucket);
          bucketMaps.set(bucket, new Map(deltas.map(delta => [delta.key, delta])));
        }));

        const dirtyBuckets = new Set<string>();
        const localUpdated: string[] = [];
        for (const { update, floorId } of items) {
          const bucket = deltaBucket(floorId);
          const map = bucketMaps.get(bucket);
          const existing = map?.get(update.key);
          if (!existing) continue;
          if (update.expectedExtractedAt !== undefined && update.expectedExtractedAt !== existing.extractedAt) continue;
          if (update.expectedStatus !== undefined && update.expectedStatus !== existing.status) continue;
          if (update.expectedProseHash !== undefined && update.expectedProseHash !== existing.proseHash) continue;
          if (update.expectedInputHash !== undefined && update.expectedInputHash !== existing.inputHash) continue;
          if (update.skipIfValid && isFloorDeltaValid(existing)) continue;
          if (hasPublishedDelta(existing, update.skipIfValidProseHash, update.skipIfValidPairedUserProseHash)) continue;
          existing.status = update.status;
          if (update.invalidateProseHash) existing.proseHash = '';
          if (update.errorMessage !== undefined) existing.errorMessage = update.errorMessage;
          dirtyBuckets.add(bucket);
          localUpdated.push(update.key);
        }

        if (!dirtyBuckets.size) return [];
        const dirtyDeltaBuckets = new Map<string, FloorDelta[] | null>();
        for (const bucket of dirtyBuckets) {
          const list = [...bucketMaps.get(bucket)!.values()].sort(compareDeltas);
          dirtyDeltaBuckets.set(bucket, list);
        }
        await this.coordinator.commitChatChangesUnlocked({
          chatId,
          baseManifest: manifest,
          dirtyDeltaBuckets, dirtyRevisionBuckets: await this.revisionChanges(chatId, manifest, dirtyDeltaBuckets),
        });
        return localUpdated;
      });
      updated.push(...chatUpdated);
    }
    return updated;
  }

  async saveDeltaIfAbsent(delta: FloorDelta): Promise<boolean> {
    return withChatLock(delta.chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(delta.chatId);
      const dBucket = deltaBucket(delta.floorId);
      const existing = await this.readDeltaBucketUnlocked(delta.chatId, manifest, dBucket);
      if (existing.some(item => item.key === delta.key)) return false;

      const revisions = await this.revisions.readUnlocked(delta.chatId, manifest);
      const targets = erasureTargets(revisions);
      const sanitized = targets ? structuredClone(delta) : delta;
      if (targets) scrubMemory(targets, { deltas: [sanitized] });
      const split = splitEmbeddings(sanitized);
      const nextDeltas = [...existing, split.delta].sort(compareDeltas);
      const dirtyDeltaBuckets = new Map<string, FloorDelta[] | null>([[dBucket, nextDeltas]]);

      const dirtyVectorBuckets = new Map<string, VectorRecord[] | null>();
      if (split.embeddings.length > 0) {
        const vBucket = vectorBucket(delta.floorId);
        const existingVectors = await this.indexes.readVectorBucketUnlocked(manifest, vBucket);
        const filtered = existingVectors.filter(
          record => !(record.kind !== 'chapter' && record.floorId === delta.floorId && record.swipeId === delta.swipeId),
        );
        dirtyVectorBuckets.set(vBucket, [...filtered, ...split.embeddings]);
      }

      await this.coordinator.commitChatChangesUnlocked({
        chatId: delta.chatId,
        baseManifest: manifest,
        dirtyRevisionBuckets: await this.revisionChanges(delta.chatId, manifest, dirtyDeltaBuckets, revisions),
        dirtyDeltaBuckets,
        dirtyVectorBuckets,
      });
      return true;
    });
  }

  deleteFromFloor(chatId: string, fromFloorId: number, fallbackProseHashes?: ReadonlyMap<string, string>): Promise<string[]> {
    return this.invalidateDeltasFromFloor(chatId, fromFloorId, fallbackProseHashes);
  }

  /** A deleted Swipe shifts every following index, even when the prose is identical. */
  async invalidateSwipesFromIndex(
    chatId: string, floorId: number, deletedSwipeId?: number, signal?: AbortSignal,
  ): Promise<void> {
    const first = deletedSwipeId !== undefined && Number.isSafeInteger(deletedSwipeId) && deletedSwipeId >= 0 ? deletedSwipeId : 0;
    const affected: AffectedSource = source => source.floorId === floorId && source.swipeId >= first;
    const keepDelta = (delta: FloorDelta) => !affected(delta);
    const keepVector = (record: VectorRecord) => record.kind === 'chapter' || !affected(record);
    await withChatLock(chatId, async () => {
      signal?.throwIfAborted();
      const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
      if (!manifest) return;
      const dBucket = deltaBucket(floorId), vBucket = vectorBucket(floorId);
      const [deltas, vectors, meta, simulation, covenants] = await Promise.all([
        this.readDeltaBucketUnlocked(chatId, manifest, dBucket, signal),
        this.indexes.readVectorBucketUnlocked(manifest, vBucket, signal),
        manifest.metaFile ? this.readMetaUnlocked(chatId, manifest, signal) : null,
        this.simulationInvalidationPlanUnlocked(chatId, affected, manifest, 'swipe', signal),
        this.covenantInvalidationPlanUnlocked(chatId, affected, manifest, 'swipe', signal),
      ]);
      signal?.throwIfAborted();
      const keptDeltas = deltas.filter(keepDelta);
      const keptVectors = vectors.filter(keepVector);
      const plan: CommitPlan = { chatId, baseManifest: manifest, signal, ...simulation, ...covenants };
      if (keptDeltas.length !== deltas.length) plan.dirtyDeltaBuckets = new Map([[dBucket, keptDeltas]]);
      if (keptVectors.length !== vectors.length) plan.dirtyVectorBuckets = new Map([[vBucket, keptVectors]]);
      if (meta && invalidateSources(meta.overrides, deltas, affected)) plan.nextMeta = meta;
      if (plan.dirtyDeltaBuckets) plan.dirtyRevisionBuckets = await this.revisionChanges(chatId, manifest, plan.dirtyDeltaBuckets);
      if (plan.dirtyDeltaBuckets || plan.dirtyVectorBuckets || plan.nextMeta || simulation || covenants) {
        await this.coordinator.commitChatChangesUnlocked(plan);
      }
    });
  }

  async invalidateDeltasFromFloor(
    chatId: string,
    floorId: number,
    fallbackProseHashes?: ReadonlyMap<string, string>,
  ): Promise<string[]> {
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest) return [];

      // Cold/hot invariant: never reads vectorChunks.
      const hasMeta = manifest.metaFile !== null;
      const [allDeltas, meta] = await Promise.all([
        this.readAllDeltasUnlocked(chatId, manifest),
        hasMeta ? this.readMetaUnlocked(chatId, manifest) : Promise.resolve(null),
      ]);

      const affected: AffectedSource = source => source.floorId >= floorId;
      const overridesChanged = meta && invalidateSources(meta.overrides, allDeltas, affected);
      const byBucket = new Map<string, FloorDelta[]>();
      const dirtyBucketKeys = new Set<string>();
      const updated: string[] = [];

      for (const existing of allDeltas) {
        const bucket = deltaBucket(existing.floorId);
        let list = byBucket.get(bucket);
        if (!list) {
          list = [];
          byBucket.set(bucket, list);
        }
        if (existing.floorId >= floorId) {
          existing.status = 'stale_edit';
          existing.proseHash = '';
          dirtyBucketKeys.add(bucket);
          updated.push(existing.key);
        }
        list.push(existing);
      }

      const [simulationChanges, covenantChanges] = await Promise.all([
        this.simulationInvalidationPlanUnlocked(chatId, affected, manifest, 'floor'),
        this.covenantInvalidationPlanUnlocked(chatId, affected, manifest, 'floor'),
      ]);
      if (!dirtyBucketKeys.size && !overridesChanged && !simulationChanges && !covenantChanges) return updated;

      const dirtyDeltaBuckets = new Map<string, FloorDelta[] | null>();
      for (const bucket of dirtyBucketKeys) {
        dirtyDeltaBuckets.set(bucket, byBucket.get(bucket)!.sort(compareDeltas));
      }

      await this.coordinator.commitChatChangesUnlocked({
        chatId,
        baseManifest: manifest,
        ...(overridesChanged && meta ? { nextMeta: meta } : {}),
        ...simulationChanges,
        ...covenantChanges,
        dirtyRevisionBuckets: await this.revisionChanges(chatId, manifest, dirtyDeltaBuckets),
        dirtyDeltaBuckets,
      });
      return updated;
    });
  }

  saveDelta(delta: FloorDelta, signal: AbortSignal | undefined, shouldProceed: (() => boolean) | undefined, options: DeltaSaveOptions): Promise<boolean>;
  saveDelta(delta: FloorDelta, signal?: AbortSignal, shouldProceed?: () => boolean): Promise<void>;
  async saveDelta(delta: FloorDelta, signal?: AbortSignal, shouldProceed?: () => boolean, options?: DeltaSaveOptions): Promise<boolean | void> {
    const written = await this.writeDeltas([delta], signal, shouldProceed, options);
    if (options) return written;
  }

  async saveDeltas(deltas: FloorDelta[], signal?: AbortSignal, shouldProceed?: () => boolean, options?: { skipIfValid?: boolean }): Promise<void> {
    await this.writeDeltas(deltas, signal, shouldProceed, options);
  }

  private async writeDeltas(deltas: FloorDelta[], signal?: AbortSignal, shouldProceed?: () => boolean, options?: DeltaSaveOptions): Promise<boolean> {
    signal?.throwIfAborted();
    if (!deltas.length) return false;
    const deduped = [...new Map(deltas.map(delta => [delta.key, delta])).values()];
    const byChat = new Map<string, FloorDelta[]>();
    for (const delta of deduped) {
      const list = byChat.get(delta.chatId) ?? [];
      list.push(delta);
      byChat.set(delta.chatId, list);
    }

    let written = false;
    for (const [chatId, chatDeltas] of byChat) {
      const committed = await withChatLock(chatId, async () => {
        signal?.throwIfAborted();
        if (shouldProceed && !shouldProceed()) return null;
        const manifest = await this.coordinator.readManifestUnlocked(chatId, signal);
        const incomingByDeltaBucket = new Map<string, FloorDelta[]>();
        for (const delta of chatDeltas) {
          const dBucket = deltaBucket(delta.floorId);
          const dList = incomingByDeltaBucket.get(dBucket) ?? [];
          dList.push(delta);
          incomingByDeltaBucket.set(dBucket, dList);
        }

        const meta = manifest?.metaFile
          ? await this.readMetaUnlocked(chatId, manifest, signal) : undefined;
        const dirtyDeltaBuckets = new Map<string, FloorDelta[] | null>();
        const revisions = await this.revisions.readUnlocked(chatId, manifest);
        const erased = erasureTargets([...revisions, ...meta?.overrides.revisions ?? []]);
        const incomingVectorsByBucket = new Map<string, { replacedFloors: Set<string>; vectors: VectorRecord[] }>();
        let nextSimMeta: SimulationMetaPayload | undefined;
        const accepted: FloorDelta[] = [];
        const replacements = new Map<string, Map<string, FloorDelta>>();
        await Promise.all([...incomingByDeltaBucket.entries()].map(async ([bucket, incoming]) => {
          const existing = await this.readDeltaBucketUnlocked(chatId, manifest, bucket, signal);
          const map = new Map(existing.map(item => [item.key, item]));
          for (const item of incoming) {
            if (options?.skipIfValid && hasPublishedDelta(map.get(item.key), item.proseHash, item.pairedUserProseHash)) continue;
            if (options?.observeBeforeSave) {
              const laterBuckets = Object.keys(manifest?.deltaChunks ?? {}).filter(id => Number(id) > Number(bucket));
              const later = await Promise.all(laterBuckets.map(id => this.readDeltaBucketUnlocked(chatId, manifest, id, signal)));
              options.observeBeforeSave(map.get(item.key), [...existing.filter(delta => delta.floorId > item.floorId), ...later.flat()],
                meta?.overrides ?? createEmptyManualOverrides());
            }
            options?.prepareDelta?.(item, meta?.overrides ?? createEmptyManualOverrides());
            let draft = item;
            if (options?.reception) {
              const prior = map.get(item.key);
              if (options.reception.appendOnly && (!prior || prior.extractedAt !== item.extractedAt
                || prior.inputHash !== item.inputHash || !hasPublishedDelta(prior, item.proseHash, item.pairedUserProseHash))) continue;
              draft = structuredClone(options.reception.appendOnly ? prior! : item);
              const simulation = await this.readSimulationUnlocked(chatId, manifest, signal);
              if (options.reception.apply(draft, simulation)) {
                const { overrides, injectionSnapshot } = simulation;
                validateSimulationSlice({ deltas: [], overrides, injectionSnapshot }, chatId);
                nextSimMeta = { version: 3, chatId, overrides, injectionSnapshot };
              } else if (options.reception.appendOnly) continue;
            }
            accepted.push(erased ? structuredClone(draft) : draft);
            replacements.set(bucket, map);
          }
        }));
        if (!accepted.length) return null;
        // 同批重抽的转述边和实体副本可跨楼、跨桶引用已擦除的证据。
        if (erased) scrubMemory(erased, { deltas: accepted });
        for (const item of accepted) {
          const { delta, embeddings } = splitEmbeddings(item);
          replacements.get(deltaBucket(delta.floorId))!.set(delta.key, delta);
          // An appended reception changes no indexed prose or vectors.
          if (options?.reception?.appendOnly) continue;
          const vBucket = vectorBucket(delta.floorId);
          const entry = incomingVectorsByBucket.get(vBucket) ?? { replacedFloors: new Set<string>(), vectors: [] };
          entry.replacedFloors.add(`${delta.floorId}::${delta.swipeId}`);
          entry.vectors.push(...embeddings);
          incomingVectorsByBucket.set(vBucket, entry);
        }
        for (const [bucket, map] of replacements) dirtyDeltaBuckets.set(bucket, [...map.values()].sort(compareDeltas));

        const dirtyVectorBuckets = new Map<string, VectorRecord[] | null>();
        await Promise.all([...incomingVectorsByBucket.entries()].map(async ([bucket, { replacedFloors, vectors }]) => {
          const hasExistingChunk = Boolean(manifest && Object.hasOwn(manifest.vectorChunks, bucket));
          if (!hasExistingChunk && vectors.length === 0) return;
          const existing = hasExistingChunk
            ? await this.indexes.readVectorBucketUnlocked(manifest, bucket, signal)
            : [];
          const kept = existing.filter(
            record => record.kind === 'chapter' || !replacedFloors.has(`${record.floorId}::${record.swipeId}`),
          );
          const merged = [...kept, ...vectors];
          if (merged.length > 0) {
            dirtyVectorBuckets.set(bucket, merged);
          } else if (hasExistingChunk) {
            dirtyVectorBuckets.set(bucket, null);
          }
        }));

        let nextMeta: ChatMetaPayload | undefined;
        if (options?.updateOverrides && meta) {
          const before = JSON.stringify(meta.overrides);
          options.updateOverrides(meta.overrides);
          if (JSON.stringify(meta.overrides) !== before) nextMeta = meta;
        }
        return this.coordinator.commitChatChangesUnlocked({
          chatId,
          baseManifest: manifest,
          nextMeta, nextSimMeta,
          dirtyRevisionBuckets: await this.revisionChanges(chatId, manifest, dirtyDeltaBuckets, revisions),
          dirtyDeltaBuckets,
          dirtyVectorBuckets,
          signal,
          shouldProceed,
        });
      });
      if (committed) written = true;
    }
    return written;
  }

  async getOverrides(chatId: string): Promise<ManualGraphOverrides> {
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest?.metaFile) return createEmptyManualOverrides();
      const meta = await this.readMetaUnlocked(chatId, manifest);
      return structuredClone(meta.overrides);
    });
  }

  async saveOverrides(chatId: string, value: ManualGraphOverrides): Promise<void> {
    validateManualOverrides(value, chatId);
    await this.updateOverrides(chatId, current => {
      current.revisions = structuredClone(value.revisions);
      if (value.alertKnowledgeGrants) current.alertKnowledgeGrants = structuredClone(value.alertKnowledgeGrants);
      else delete current.alertKnowledgeGrants;
      if (value.alertGuessBeliefs) current.alertGuessBeliefs = structuredClone(value.alertGuessBeliefs);
      else delete current.alertGuessBeliefs;
    });
  }

  updateOverrides(chatId: string, updater: GraphUpdater, staged?: ChatMetaPayload): Promise<ManualGraphOverrides>;
  updateOverrides(chatId: string, updater: LockedGraphUpdater, staged: undefined, shouldProceed: (() => boolean) | undefined): Promise<GraphCommit>;
  async updateOverrides(chatId: string, ...args: [GraphUpdater, ChatMetaPayload?] | [LockedGraphUpdater, undefined, (() => boolean) | undefined]): Promise<ManualGraphOverrides | GraphCommit> {
    // The enclosing covenant mutation publishes the staged graph and resolution together.
    if (args[1]) {
      await args[0](args[1].overrides);
      return structuredClone(args[1].overrides);
    }
    const [updater, , shouldProceed] = args;
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      const meta = await this.readMetaUnlocked(chatId, manifest);
      const current = structuredClone(meta.overrides);
      let loaded: Promise<FloorDelta[]> | undefined;
      const loadDeltas = () => loaded ??= this.readAllDeltasUnlocked(chatId, manifest);
      await updater(current, { loadDeltas });
      validateManualOverrides(current, chatId);
      const prior = new Set(meta.overrides.revisions.map(row => row.id));
      const targets = erasureTargets(current.revisions.filter(row => !prior.has(row.id)));
      const nextMeta = { ...meta, overrides: current };
      const changes = targets ? await this.revisions.prepareErasureUnlocked(chatId, manifest, targets,
        { meta: nextMeta, deltas: await loadDeltas() }) : { nextMeta };
      const committed = await this.coordinator.commitChatChangesUnlocked({ chatId, shouldProceed, baseManifest: manifest, ...changes });
      const overrides = structuredClone(committed ? current : meta.overrides);
      return args.length === 3 ? { overrides, committed: !!committed } : overrides;
    });
  }

  async saveRecall(snapshot: RecallSnapshot, signal?: AbortSignal, shouldAbort?: () => boolean): Promise<RecallSnapshot[]> {
    signal?.throwIfAborted();
    if (shouldAbort?.()) throw createAbortError();
    return withChatLock(snapshot.chatId, async () => {
      signal?.throwIfAborted();
      if (shouldAbort?.()) throw createAbortError();
      const manifest = await this.coordinator.readManifestUnlocked(snapshot.chatId, signal);
      signal?.throwIfAborted();
      if (shouldAbort?.()) throw createAbortError();

      const meta = await this.readMetaUnlocked(snapshot.chatId, manifest, signal);
      const incoming: RecallSnapshot = {
        ...structuredClone(snapshot),
        seedScores: snapshot.seedScores.slice(0, 60),
      };
      const retained = retainRecalls([incoming, ...meta.recalls.filter(row => row.id !== snapshot.id)]);
      const evictedRows = meta.recalls.filter(row => !retained.includes(row));
      const kept = retained.map(row => (
        row.seedScores.length > 60 ? { ...row, seedScores: row.seedScores.slice(0, 60) } : row
      ));

      await this.coordinator.commitChatChangesUnlocked({
        chatId: snapshot.chatId,
        baseManifest: manifest,
        nextMeta: { ...meta, recalls: kept },
        signal,
        shouldAbort,
      });

      this.recallChatMap.set(snapshot.id, snapshot.chatId);
      if (this.recallChatMap.size > 256) {
        const oldestKey = this.recallChatMap.keys().next().value;
        if (oldestKey !== undefined) this.recallChatMap.delete(oldestKey);
      }
      return structuredClone(evictedRows);
    });
  }

  async commitGenerationRecall(chatId: string, recallId: string, rollContextKey: string, shouldAbort?: () => boolean): Promise<void> {
    if (!rollContextKey || shouldAbort?.()) return;
    await withChatLock(chatId, async () => {
      if (shouldAbort?.()) return;
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest?.metaFile) return;
      const meta = await this.readMetaUnlocked(chatId, manifest);
      if (!meta.recalls.some(row => row.id === recallId)) return;
      const updated = meta.recalls.map(row => (
        row.id === recallId ? { ...structuredClone(row), rollContextKey } : row
      ));
      const kept = retainRecalls(updated).map(row => (
        row.seedScores.length > 60 ? { ...row, seedScores: row.seedScores.slice(0, 60) } : row
      ));
      await this.coordinator.commitChatChangesUnlocked({
        chatId,
        baseManifest: manifest,
        nextMeta: { ...meta, recalls: kept },
        shouldAbort,
      });
    });
  }

  async rollbackRecall(id: string, restored: ReadonlyArray<RecallSnapshot> = []): Promise<void> {
    const chatId = this.recallChatMap.get(id) ?? restored[0]?.chatId;
    if (!chatId) return;
    await withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest?.metaFile && restored.length === 0) return;
      const meta = await this.readMetaUnlocked(chatId, manifest);
      const filtered = meta.recalls.filter(row => row.id !== id);
      const hasMatchingRestored = restored.some(row => row.chatId === chatId);
      if (filtered.length === meta.recalls.length && !hasMatchingRestored) {
        this.recallChatMap.delete(id);
        return;
      }
      const byId = new Map(filtered.map(row => [row.id, row]));
      for (const row of restored) {
        if (row.chatId === chatId) {
          byId.set(row.id, structuredClone(row));
          this.recallChatMap.set(row.id, chatId);
        }
      }
      const nextRecalls = retainRecalls([...byId.values()]);
      await this.coordinator.commitChatChangesUnlocked({
        chatId,
        baseManifest: manifest,
        nextMeta: { ...meta, recalls: nextRecalls },
      });
      this.recallChatMap.delete(id);
    });
  }

  async getLatestRecall(chatId: string): Promise<RecallSnapshot | null> {
    return this.readLatestRecall(chatId, false);
  }

  async getLatestGenerationRecall(chatId: string): Promise<RecallSnapshot | null> {
    return this.readLatestRecall(chatId, true);
  }

  private async readLatestRecall(chatId: string, generationOnly: boolean): Promise<RecallSnapshot | null> {
    return withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest?.metaFile) return null;
      const meta = await this.readMetaUnlocked(chatId, manifest);
      const latest = [...meta.recalls].sort(newestRecallFirst).find(row => !generationOnly || isGenerationRecall(row));
      return latest ? structuredClone(latest) : null;
    });
  }

  protected async readSnapshotUnlocked(
    chatId: string, manifest: ChatStorageManifest | null, includeEmbeddings: boolean,
  ): Promise<GraphExportBundle> {
    const [deltas, meta] = await Promise.all([
      this.readAllDeltasUnlocked(chatId, manifest),
      this.readMetaUnlocked(chatId, manifest),
    ]);
    const chapters: ChapterSummaryNode[] = meta.chapters
      .map(chapter => structuredClone(chapter))
      .sort(compareChapters);

    if (includeEmbeddings && manifest) await this.indexes.attachVectorsUnlocked(manifest, deltas, chapters);

    const [simulation, covenantMeta] = await Promise.all([
      this.readSimulationUnlocked(chatId, manifest),
      this.readCovenantMetaUnlocked(chatId, manifest),
    ]);
    return {
      ...(manifest?.simMetaFile || Object.keys(manifest?.simChunks ?? {}).length ? { simulation } : {}),
      ...(Object.values(covenantMeta.overrides).some(entries => entries.length) ? { covenants: { overrides: covenantMeta.overrides } } : {}),
      version: 2,
      exportedAt: Date.now(),
      chatId,
      ...(chapters.length ? { chapters } : {}),
      deltas,
      manualOverrides: meta.overrides,
    };
  }

  protected prepareSnapshotImport(chatId: string, bundle: GraphExportBundle) {
    const stale = new Set(bundle.deltas.filter(d => !d.proseHash).map(d => d.floorId + ':' + d.swipeId));
    if (stale.size) {
      const affected = (s: SimulationSource) => stale.has(s.floorId + ':' + s.swipeId);
      invalidateSources(bundle.manualOverrides, bundle.deltas, affected);
      const decisions = bundle.covenants?.overrides;
      if (decisions) decisions.alertResolutions = decisions.alertResolutions.filter(op => !referencesAffectedSource(op, affected));
    }
    const dirtyDeltaBuckets = new Map<string, FloorDelta[] | null>();
    const dirtyVectorBuckets = new Map<string, VectorRecord[] | null>();

    const chapterMetas: Array<Omit<ChapterSummaryNode, 'embedding'>> = [];
    const chapterVectors: VectorRecord[] = [];
    for (const chapter of bundle.chapters ?? []) {
      const split = splitChapter({ ...chapter, chatId });
      chapterMetas.push(split.meta);
      if (split.vector) chapterVectors.push(split.vector);
    }
    chapterMetas.sort(compareChapters);
    if (chapterVectors.length) {
      dirtyVectorBuckets.set(CHAPTER_VECTOR_BUCKET, chapterVectors);
    }

    for (const imported of bundle.deltas) {
      const split = splitEmbeddings({
        ...imported,
        chatId,
        key: `${chatId}::${imported.floorId}::${imported.swipeId}`,
      });
      const dBucket = deltaBucket(split.delta.floorId);
      const dList = dirtyDeltaBuckets.get(dBucket) ?? [];
      dList.push(split.delta);
      dirtyDeltaBuckets.set(dBucket, dList);

      if (split.embeddings.length) {
        const vBucket = vectorBucket(split.delta.floorId);
        const vList = dirtyVectorBuckets.get(vBucket) ?? [];
        vList.push(...split.embeddings);
        dirtyVectorBuckets.set(vBucket, vList);
      }
    }
    for (const list of dirtyDeltaBuckets.values()) list?.sort(compareDeltas);

    const simulation = bundle.simulation;
    const remapPathKey = (key: string) => {
      const parsed = parseDeltaKey(key);
      return parsed ? `${chatId}::${parsed.floorId}::${parsed.swipeId}` : key;
    };
    const dirtySimBuckets = new Map<string, SimulationDelta[]>();
    for (const delta of simulation?.deltas ?? []) {
      const bucket = deltaBucket(delta.floorId), list = dirtySimBuckets.get(bucket) ?? [];
      list.push({ ...delta, chatId, key: remapPathKey(delta.key) }); dirtySimBuckets.set(bucket, list);
    }
    return {
      dirtySimBuckets,
      ...(simulation ? { nextSimMeta: { version: 3 as const, chatId, overrides: simulation.overrides,
        injectionSnapshot: simulation.injectionSnapshot ? { ...simulation.injectionSnapshot, chatId } : null } } : {}),
      ...(bundle.covenants ? { nextCovenantMeta: { version: 3 as const, chatId, overrides: bundle.covenants.overrides } } : {}),
      nextMeta: {
        version: 3 as const,
        chatId,
        overrides: bundle.manualOverrides,
        chapters: chapterMetas,
        recalls: [],
      },
      dirtyDeltaBuckets,
      dirtyVectorBuckets,
    };
  }
}

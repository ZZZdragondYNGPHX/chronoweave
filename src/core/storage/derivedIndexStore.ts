import type { ChapterSummaryNode, FloorDelta, VectorMetadata } from '../../types/graph';
import { devLogger } from '../devLogger';
import type { CommitCoordinator } from './commitCoordinator';
import { CHAPTER_VECTOR_BUCKET, VECTOR_BUCKET_SIZE, type ChatStorageManifest } from './manifestStore';

const VECTOR_MAGIC = [0x43, 0x57, 0x56, 0x31] as const; // 'CWV1'
const VECTOR_BINARY_VERSION = 1;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export type VectorRecordKind = 'entity' | 'event' | 'span' | 'chapter';

export interface VectorRecord extends VectorMetadata {
  floorId: number;
  swipeId: number;
  kind: VectorRecordKind;
  nodeId: string;
  extractedAt: number;
  vector: Float32Array;
}

export interface StoredEmbedding extends VectorMetadata { vector: Float32Array; extractedAt: number }
const embeddingGroups = [['upsertEntities', 'entity'], ['upsertEvents', 'event'], ['evidenceSpans', 'span']] as const;
const vectorKey = (floorId: number, swipeId: number, kind: string, nodeId: string) => `${floorId}::${swipeId}::${kind}::${nodeId}`;
export const vectorBucket = (floorId: number): string => String(Math.floor(floorId / VECTOR_BUCKET_SIZE));

export function splitEmbeddings(delta: FloorDelta): { delta: FloorDelta; embeddings: VectorRecord[] } {
  const cloned = structuredClone(delta);
  const embeddings: VectorRecord[] = [];
  for (const [group, kind] of embeddingGroups) {
    for (const node of cloned[group]) {
      if (node.embedding !== undefined) {
        embeddings.push({
          ...node.embeddingMetadata,
          floorId: cloned.floorId,
          swipeId: cloned.swipeId,
          kind,
          nodeId: node.id,
          extractedAt: cloned.extractedAt,
          vector: new Float32Array(node.embedding),
        });
        delete node.embedding;
      }
    }
  }
  return { delta: cloned, embeddings };
}

function attachVector(node: { embedding?: number[]; embeddingMetadata?: VectorMetadata }, record: StoredEmbedding) {
  node.embedding = Array.from(record.vector);
  const { disclosureScope, modelFingerprint, representationVersion } = record;
  if (disclosureScope !== undefined || modelFingerprint !== undefined || representationVersion !== undefined) {
    node.embeddingMetadata = {
      ...node.embeddingMetadata,
      ...(disclosureScope !== undefined && { disclosureScope }),
      ...(modelFingerprint !== undefined && { modelFingerprint }),
      ...(representationVersion !== undefined && { representationVersion }),
    };
  }
}

function mergeEmbeddings(deltas: FloorDelta[], vectors: ReadonlyMap<string, StoredEmbedding>): void {
  for (const delta of deltas) {
    for (const [group, kind] of embeddingGroups) {
      for (const node of delta[group]) {
        const record = vectors.get(vectorKey(delta.floorId, delta.swipeId, kind, node.id));
        if (record?.extractedAt === delta.extractedAt) attachVector(node, record);
      }
    }
  }
}

export function splitChapter(chapter: ChapterSummaryNode): {
  meta: Omit<ChapterSummaryNode, 'embedding'>;
  vector?: VectorRecord;
} {
  const cloned = structuredClone(chapter);
  const { embedding, ...meta } = cloned;
  return {
    meta,
    ...(embedding !== undefined
      ? {
          vector: {
            floorId: meta.floorStart,
            swipeId: meta.floorEnd,
            ...meta.embeddingMetadata,
            kind: 'chapter' as const,
            nodeId: meta.id,
            extractedAt: meta.createdAt,
            vector: new Float32Array(embedding),
          },
        }
      : {}),
  };
}

interface EncodedVectorMeta extends VectorMetadata {
  floorId: number;
  swipeId: number;
  kind: VectorRecordKind;
  nodeId: string;
  extractedAt: number;
  dim: number;
}

const VALID_VECTOR_KINDS = new Set<string>(['entity', 'event', 'span', 'chapter']);

export function encodeVectorChunk(records: ReadonlyArray<VectorRecord>): Uint8Array {
  const encodedMetas: Uint8Array[] = new Array(records.length);
  let totalSize = 12; // 4-byte magic + 4-byte version + 4-byte count
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const meta: EncodedVectorMeta = {
      floorId: rec.floorId,
      swipeId: rec.swipeId,
      kind: rec.kind,
      nodeId: rec.nodeId,
      extractedAt: rec.extractedAt,
      disclosureScope: rec.disclosureScope,
      modelFingerprint: rec.modelFingerprint,
      representationVersion: rec.representationVersion,
      dim: rec.vector.length,
    };
    const metaBytes = TEXT_ENCODER.encode(JSON.stringify(meta));
    encodedMetas[i] = metaBytes;
    totalSize += 4 + metaBytes.byteLength + rec.vector.length * 4;
  }

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = VECTOR_MAGIC[0];
  out[1] = VECTOR_MAGIC[1];
  out[2] = VECTOR_MAGIC[2];
  out[3] = VECTOR_MAGIC[3];
  view.setUint32(4, VECTOR_BINARY_VERSION, true);
  view.setUint32(8, records.length, true);

  let offset = 12;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const metaBytes = encodedMetas[i];
    view.setUint32(offset, metaBytes.byteLength, true);
    offset += 4;
    out.set(metaBytes, offset);
    offset += metaBytes.byteLength;

    const vec = rec.vector;
    const vecByteLen = vec.length * 4;
    if (vecByteLen > 0) {
      if (IS_LITTLE_ENDIAN) {
        out.set(new Uint8Array(vec.buffer, vec.byteOffset, vecByteLen), offset);
      } else {
        for (let j = 0; j < vec.length; j++) {
          view.setFloat32(offset + j * 4, vec[j], true);
        }
      }
      offset += vecByteLen;
    }
  }
  return out;
}

export function decodeVectorChunk(bytes: Uint8Array): VectorRecord[] {
  if (bytes.byteLength < 12) {
    throw new Error('向量分片文件头不完整');
  }
  if (
    bytes[0] !== VECTOR_MAGIC[0]
    || bytes[1] !== VECTOR_MAGIC[1]
    || bytes[2] !== VECTOR_MAGIC[2]
    || bytes[3] !== VECTOR_MAGIC[3]
  ) {
    throw new Error('向量分片文件魔数无效');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  if (version !== VECTOR_BINARY_VERSION) {
    throw new Error(`不支持的向量分片版本: ${version}`);
  }
  const count = view.getUint32(8, true);
  const records: VectorRecord[] = [];
  let offset = 12;

  for (let i = 0; i < count; i++) {
    if (offset + 4 > bytes.byteLength) {
      throw new Error(`向量分片第 ${i} 条记录头截断`);
    }
    const metaLen = view.getUint32(offset, true);
    offset += 4;
    if (offset + metaLen > bytes.byteLength) {
      throw new Error(`向量分片第 ${i} 条元数据截断`);
    }
    let meta: unknown;
    try {
      meta = JSON.parse(TEXT_DECODER.decode(bytes.subarray(offset, offset + metaLen)));
    } catch {
      throw new Error(`向量分片第 ${i} 条元数据 JSON 无效`);
    }
    offset += metaLen;

    if (!meta || typeof meta !== 'object') {
      throw new Error(`向量分片第 ${i} 条元数据格式无效`);
    }
    const m = meta as Partial<EncodedVectorMeta>;
    if (
      typeof m.floorId !== 'number' || !Number.isInteger(m.floorId) || m.floorId < 0
      || typeof m.swipeId !== 'number' || !Number.isInteger(m.swipeId) || m.swipeId < 0
      || typeof m.kind !== 'string' || !VALID_VECTOR_KINDS.has(m.kind)
      || typeof m.nodeId !== 'string'
      || typeof m.extractedAt !== 'number' || !Number.isFinite(m.extractedAt)
      || m.disclosureScope !== undefined && !['world', 'public', 'span', 'claim'].includes(m.disclosureScope)
      || m.modelFingerprint !== undefined && typeof m.modelFingerprint !== 'string'
      || m.representationVersion !== undefined && (!Number.isSafeInteger(m.representationVersion) || m.representationVersion < 1)
      || typeof m.dim !== 'number' || !Number.isInteger(m.dim) || m.dim < 0
    ) {
      throw new Error(`向量分片第 ${i} 条元数据字段无效`);
    }

    const vecByteLen = m.dim * 4;
    if (offset + vecByteLen > bytes.byteLength) {
      throw new Error(`向量分片第 ${i} 条浮点数据截断`);
    }

    let vector: Float32Array;
    if (vecByteLen === 0) {
      vector = new Float32Array(0);
    } else if (IS_LITTLE_ENDIAN) {
      // Use .slice().buffer to guarantee 4-byte alignment and detach from the chunk buffer.
      vector = new Float32Array(bytes.slice(offset, offset + vecByteLen).buffer);
    } else {
      vector = new Float32Array(m.dim);
      for (let j = 0; j < m.dim; j++) {
        vector[j] = view.getFloat32(offset + j * 4, true);
      }
    }
    offset += vecByteLen;

    records.push({
      floorId: m.floorId,
      swipeId: m.swipeId,
      kind: m.kind as VectorRecordKind,
      nodeId: m.nodeId,
      extractedAt: m.extractedAt,
      ...(m.disclosureScope !== undefined && { disclosureScope: m.disclosureScope }),
      ...(m.modelFingerprint !== undefined && { modelFingerprint: m.modelFingerprint }),
      ...(m.representationVersion !== undefined && { representationVersion: m.representationVersion }),
      vector,
    });
  }

  if (offset !== bytes.byteLength) {
    throw new Error('向量分片存在多余尾部字节');
  }
  return records;
}

export class DerivedIndexStore {
  constructor(private readonly coordinator: CommitCoordinator) {}

  async readVectorBucketUnlocked(
    manifest: ChatStorageManifest | null,
    bucket: string,
    signal?: AbortSignal,
  ): Promise<VectorRecord[]> {
    const path = manifest?.vectorChunks[bucket];
    if (!path) return [];
    return this.coordinator.readChunkParsedUnlocked(path, decodeVectorChunk, signal);
  }

  private async readVectorsUnlocked(manifest: ChatStorageManifest, buckets: Iterable<string>, optionalChapters = false) {
    const result = new Map<string, StoredEmbedding>();
    const chunks = await Promise.all([...buckets].map(async bucket => {
      try {
        return await this.readVectorBucketUnlocked(manifest, bucket);
      } catch (error) {
        if (!optionalChapters || bucket !== CHAPTER_VECTOR_BUCKET) throw error;
        devLogger.log('warn', 'storage', '章节向量分片读取失败，改用关键词召回', error);
        return [];
      }
    }));
    for (const records of chunks) {
      for (const record of records) {
        if (optionalChapters && record.kind === 'chapter' && (!record.vector.length || !record.vector.every(Number.isFinite))) {
          devLogger.log('warn', 'storage', '章节向量无效，改用关键词召回', { id: record.nodeId });
          continue;
        }
        const key = record.kind === 'chapter'
          ? record.nodeId
          : vectorKey(record.floorId, record.swipeId, record.kind, record.nodeId);
        result.set(key, { vector: record.vector, extractedAt: record.extractedAt, disclosureScope: record.disclosureScope,
          modelFingerprint: record.modelFingerprint, representationVersion: record.representationVersion });
      }
    }
    return result;
  }

  async attachVectorsUnlocked(manifest: ChatStorageManifest, deltas: FloorDelta[], chapters: ChapterSummaryNode[], optionalChapters = false) {
    const buckets = new Set(deltas.map(delta => vectorBucket(delta.floorId)));
    if (chapters.length) buckets.add(CHAPTER_VECTOR_BUCKET);
    if (!buckets.size) return;
    const vectors = await this.readVectorsUnlocked(manifest, buckets, optionalChapters);
    mergeEmbeddings(deltas, vectors);
    for (const chapter of chapters) {
      const record = vectors.get(chapter.id);
      if (record?.extractedAt === chapter.createdAt) attachVector(chapter, record);
      else if (optionalChapters && chapter.embeddingMetadata && !manifest.vectorChunks[CHAPTER_VECTOR_BUCKET]) {
        devLogger.log('warn', 'storage', '章节向量索引缺失，改用关键词召回', { id: chapter.id });
      }
    }
  }

  async getEmbeddingsForChat(chatId: string): Promise<Map<string, StoredEmbedding>> {
    return this.coordinator.withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      return manifest ? this.readVectorsUnlocked(manifest, Object.keys(manifest.vectorChunks), true) : new Map();
    });
  }

  async pruneVectorsUnlocked(
    manifest: ChatStorageManifest | null, remove: (record: VectorRecord) => boolean, beforeFloor?: number,
  ) {
    const dirtyVectorBuckets = new Map<string, VectorRecord[] | null>();
    let deletedCount = 0;
    for (const bucket of Object.keys(manifest?.vectorChunks ?? {})) {
      if (beforeFloor !== undefined && (bucket === CHAPTER_VECTOR_BUCKET || Number(bucket) * VECTOR_BUCKET_SIZE >= beforeFloor)) continue;
      const records = await this.readVectorBucketUnlocked(manifest, bucket);
      const kept = records.filter(record => !remove(record));
      if (kept.length === records.length) continue;
      deletedCount += records.length - kept.length;
      dirtyVectorBuckets.set(bucket, kept.length ? kept : null);
    }
    return { dirtyVectorBuckets, deletedCount };
  }

  async deleteSpanEmbeddingsBefore(chatId: string, beforeFloorId: number): Promise<number> {
    if (beforeFloorId <= 0) return 0;
    return this.coordinator.withChatLock(chatId, async () => {
      const manifest = await this.coordinator.readManifestUnlocked(chatId);
      if (!manifest) return 0;
      const { dirtyVectorBuckets, deletedCount } = await this.pruneVectorsUnlocked(
        manifest, record => record.kind === 'span' && record.floorId < beforeFloorId, beforeFloorId,
      );
      if (deletedCount === 0) return 0;
      await this.coordinator.commitChatChangesUnlocked({
        chatId,
        baseManifest: manifest,
        dirtyVectorBuckets,
      });
      return deletedCount;
    });
  }

  async clearChunkCache(): Promise<void> {
    await this.coordinator.chunkCache?.clear?.();
  }
}

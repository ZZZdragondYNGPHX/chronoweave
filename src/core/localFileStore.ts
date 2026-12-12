import type { ChapterSummaryNode, FloorDelta, ManualGraphOverrides } from '../types/graph';
import { createEmptyManualOverrides } from '../types/graph';
import type { RecallSnapshot } from '../types/recall';
import { devLogger } from './devLogger';
import { hashChatId } from './hash';

export const DELTA_BUCKET_SIZE = 100;
export const VECTOR_BUCKET_SIZE = 50;
export const CHAPTER_VECTOR_BUCKET = 'ch';
export const LEGACY_IDB_NAME = 'memograph-v1';
export const CHUNK_CACHE_DB_NAME = 'memograph-chunk-cache-v1';

const SAFE_FILENAME_RE = /^[a-zA-Z0-9_\-.]+$/;
const MANIFEST_PATH_RE = /_manifest\.json$/i;
const SERVER_PREFIX = 'user/files/';
const BASE64_CHUNK_SIZE = 8192;
const VECTOR_MAGIC = [0x4d, 0x47, 0x56, 0x32] as const; // 'MGV2'
const VECTOR_BINARY_VERSION = 2;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface ChatStorageManifest {
  version: 2;
  chatId: string;
  revision: number;
  updatedAt: number;
  metaFile: string | null;
  deltaChunks: Record<string, string>;
  vectorChunks: Record<string, string>;
  simMetaFile?: string | null;
  simChunks?: Record<string, string>;
  covenantMetaFile?: string | null;
}

export interface ChatMetaPayload {
  version: 2;
  chatId: string;
  overrides: ManualGraphOverrides;
  chapters: Array<Omit<ChapterSummaryNode, 'embedding'>>;
  recalls: RecallSnapshot[];
}

export interface DeltaChunkPayload {
  version: 2;
  chatId: string;
  bucket: number;
  deltas: FloorDelta[];
}

export type VectorRecordKind = 'entity' | 'event' | 'span' | 'chapter';

export interface VectorRecord {
  floorId: number;
  swipeId: number;
  kind: VectorRecordKind;
  nodeId: string;
  extractedAt: number;
  vector: Float32Array;
}

export interface LegacyMigrationStats {
  deltas: number;
  chapters: number;
  recalls: number;
  vectors: number;
  hasOverrides: boolean;
}

export interface LegacyMigrationData {
  deltas: FloorDelta[];
  overrides: ManualGraphOverrides;
  chapters: Array<Omit<ChapterSummaryNode, 'embedding'>>;
  recalls: RecallSnapshot[];
  vectors: VectorRecord[];
  stats: LegacyMigrationStats;
}

export type LegacyReadResult =
  | { status: 'found'; data: LegacyMigrationData }
  | { status: 'empty' }
  | { status: 'error'; error: unknown };

export interface ReadBytesOptions {
  noCache?: boolean;
  signal?: AbortSignal;
}

export interface LocalFileTransport {
  /** Upload or atomically overwrite a file by bare filename. Returns server path 'user/files/<filename>'. */
  writeBytes(fileName: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string>;
  /** Read raw bytes by server path ('user/files/<filename>'). Returns null on 404. */
  readBytes(path: string, options?: ReadBytesOptions): Promise<Uint8Array | null>;
  /** Delete file by server path ('user/files/<filename>'). 404 is treated as idempotent success. */
  deleteFile(path: string): Promise<void>;
}

export interface StFileHost {
  getRequestHeaders(): Promise<Record<string, string>>;
}

export interface ChunkCache {
  get(path: string): Promise<Uint8Array | null>;
  set(path: string, bytes: Uint8Array): Promise<void>;
  delete(path: string): Promise<void>;
  clear?(): Promise<void>;
  close(): Promise<void>;
}

export function validateFileName(name: string): void {
  if (!name || name.startsWith('.') || !SAFE_FILENAME_RE.test(name)) {
    throw new Error(`非法本地文件名: ${name}`);
  }
}

export function normalizeServerPath(path: string): string {
  const trimmed = path.replace(/^\/+/, '');
  if (!trimmed.startsWith(SERVER_PREFIX)) {
    throw new Error(`非法本地文件路径: ${path}`);
  }
  const fileName = trimmed.slice(SERVER_PREFIX.length);
  if (fileName.includes('/') || fileName.includes('\\')) {
    throw new Error(`非法本地文件路径: ${path}`);
  }
  validateFileName(fileName);
  return `${SERVER_PREFIX}${fileName}`;
}

export function toServerPath(fileNameOrPath: string): string {
  const trimmed = fileNameOrPath.replace(/^\/+/, '');
  if (trimmed.startsWith(SERVER_PREFIX)) {
    return normalizeServerPath(trimmed);
  }
  validateFileName(fileNameOrPath);
  return `${SERVER_PREFIX}${fileNameOrPath}`;
}

export function isManifestPath(path: string): boolean {
  return MANIFEST_PATH_RE.test(path);
}

export function manifestFileName(chatHash: string): string {
  const name = `mg_${chatHash}_manifest.json`;
  validateFileName(name);
  return name;
}

export function manifestServerPath(chatHash: string): string {
  return `${SERVER_PREFIX}${manifestFileName(chatHash)}`;
}

export function metaFileName(chatHash: string, revision: number, nonce: string): string {
  const name = `mg_${chatHash}_meta_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}

export function deltaChunkFileName(chatHash: string, bucket: string, revision: number, nonce: string): string {
  const name = `mg_${chatHash}_d${bucket}_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}

export function simMetaFileName(chatHash: string, revision: number, nonce: string): string {
  const name = `memograph_${chatHash}_sim_meta_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}
export function covenantMetaFileName(chatHash: string, revision: number, nonce: string): string {
  const name = `memograph_${chatHash}_cov_meta_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}
export function simChunkFileName(chatHash: string, bucket: string, revision: number, nonce: string): string {
  const name = `memograph_${chatHash}_sim_${bucket}_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}

export function vectorChunkFileName(chatHash: string, bucket: string, revision: number, nonce: string): string {
  const name = `mg_${chatHash}_v${bucket}_r${revision}_${nonce}.bin`;
  validateFileName(name);
  return name;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK_SIZE, bytes.byteLength));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

export function base64ToUint8Array(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export class StFileTransport implements LocalFileTransport {
  constructor(
    private readonly host: StFileHost,
    private readonly fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  ) {}

  async writeBytes(fileName: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    validateFileName(fileName);
    signal?.throwIfAborted();
    const headers = await this.host.getRequestHeaders();
    signal?.throwIfAborted();
    const response = await this.fetchImpl('/api/files/upload', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: fileName, data: uint8ArrayToBase64(bytes) }),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`本地文件写入失败 (${response.status}): ${fileName}${detail ? ` - ${detail.slice(0, 200)}` : ''}`);
    }
    let serverPath = `${SERVER_PREFIX}${fileName}`;
    try {
      const json = await response.json() as { path?: unknown };
      if (typeof json?.path === 'string' && json.path.trim()) {
        serverPath = json.path.trim();
      }
    } catch {
      // Server returned non-JSON 200; use canonical path.
    }
    return normalizeServerPath(serverPath);
  }

  async readBytes(path: string, options?: ReadBytesOptions): Promise<Uint8Array | null> {
    const normalized = toServerPath(path);
    options?.signal?.throwIfAborted();
    const url = options?.noCache ? `/${normalized}?t=${Date.now()}` : `/${normalized}`;
    const response = await this.fetchImpl(url, {
      method: 'GET',
      credentials: 'same-origin',
      ...(options?.noCache ? { cache: 'no-store' as const } : {}),
      signal: options?.signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`本地文件读取失败 (${response.status}): ${normalized}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async deleteFile(path: string): Promise<void> {
    const normalized = toServerPath(path);
    const headers = await this.host.getRequestHeaders();
    const response = await this.fetchImpl('/api/files/delete', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: normalized }),
    });
    if (response.status === 404 || response.ok) return;
    const detail = await response.text().catch(() => '');
    throw new Error(`本地文件删除失败 (${response.status}): ${normalized}${detail ? ` - ${detail.slice(0, 200)}` : ''}`);
  }
}

export class MemoryFileTransport implements LocalFileTransport {
  readonly files = new Map<string, Uint8Array>();

  async writeBytes(fileName: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    validateFileName(fileName);
    signal?.throwIfAborted();
    const path = `${SERVER_PREFIX}${fileName}`;
    this.files.set(path, bytes.slice());
    return path;
  }

  async readBytes(path: string, options?: ReadBytesOptions): Promise<Uint8Array | null> {
    const normalized = toServerPath(path);
    options?.signal?.throwIfAborted();
    const data = this.files.get(normalized);
    return data ? data.slice() : null;
  }

  async deleteFile(path: string): Promise<void> {
    const normalized = toServerPath(path);
    this.files.delete(normalized);
  }
}

interface EncodedVectorMeta {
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
      vector,
    });
  }

  if (offset !== bytes.byteLength) {
    throw new Error('向量分片存在多余尾部字节');
  }
  return records;
}

export function parseManifest(bytes: Uint8Array, expectedChatId: string): ChatStorageManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(TEXT_DECODER.decode(bytes));
  } catch {
    throw new Error('本地记忆 Manifest JSON 损坏');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('本地记忆 Manifest 格式无效');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 2) {
    throw new Error(`不支持的本地记忆 Manifest 版本: ${String(obj.version)}`);
  }
  if (typeof obj.chatId !== 'string') {
    throw new Error('本地记忆 Manifest 缺少 chatId');
  }
  if (obj.chatId !== expectedChatId) {
    throw new Error(`本地记忆 Manifest 归属校验失败: 期望 ${expectedChatId}，实际 ${obj.chatId}`);
  }
  if (typeof obj.revision !== 'number' || !Number.isInteger(obj.revision) || obj.revision < 0) {
    throw new Error('本地记忆 Manifest revision 无效');
  }
  if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt)) {
    throw new Error('本地记忆 Manifest updatedAt 无效');
  }
  // Cleanup can delete a referenced file without reading its contents. Check the
  // owner, shard kind and bucket against the same names used by the writer.
  const hash = hashChatId(expectedChatId);
  const shardPath = (value: unknown, label: string, name: (revision: number, nonce: string) => string): string => {
    if (typeof value !== 'string') throw new Error(`本地记忆 Manifest ${label} 路径无效`);
    const path = normalizeServerPath(value);
    const suffix = /_r(\d+)_([\w-]+)\.(?:json|bin)$/.exec(path);
    if (!suffix || path !== SERVER_PREFIX + name(Number(suffix[1]), suffix[2])) {
      throw new Error(`本地记忆 Manifest ${label} 归属无效`);
    }
    return path;
  };
  const metaFile = obj.metaFile === null ? null : shardPath(obj.metaFile, 'metaFile', metaFileName.bind(null, hash));
  const simMetaFile = obj.simMetaFile == null ? obj.simMetaFile : shardPath(obj.simMetaFile, 'simMetaFile', simMetaFileName.bind(null, hash));
  const covenantMetaFile = obj.covenantMetaFile == null ? obj.covenantMetaFile
    : shardPath(obj.covenantMetaFile, 'covenantMetaFile', covenantMetaFileName.bind(null, hash));

  const chunkNames = { deltaChunks: deltaChunkFileName, vectorChunks: vectorChunkFileName, simChunks: simChunkFileName };
  const parseChunkMap = (value: unknown, label: keyof typeof chunkNames): Record<string, string> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`本地记忆 Manifest ${label} 无效`);
    }
    const result: Record<string, string> = {};
    for (const [bucket, path] of Object.entries(value as Record<string, unknown>)) {
      if (!/^(0|[1-9]\d*)$/.test(bucket) && !(label === 'vectorChunks' && bucket === CHAPTER_VECTOR_BUCKET)) {
        throw new Error(`本地记忆 Manifest ${label}[${bucket}] 路径无效`);
      }
      result[bucket] = shardPath(path, `${label}[${bucket}]`, chunkNames[label].bind(null, hash, bucket));
    }
    return result;
  };

  return {
    version: 2,
    chatId: obj.chatId,
    revision: obj.revision,
    updatedAt: obj.updatedAt,
    metaFile,
    deltaChunks: parseChunkMap(obj.deltaChunks, 'deltaChunks'),
    vectorChunks: parseChunkMap(obj.vectorChunks, 'vectorChunks'),
    ...(simMetaFile !== undefined ? { simMetaFile } : {}),
    ...(obj.simChunks !== undefined ? { simChunks: parseChunkMap(obj.simChunks, 'simChunks') } : {}),
    ...(covenantMetaFile !== undefined ? { covenantMetaFile } : {}),
  };
}

export class IndexedDbChunkCache implements ChunkCache {
  private dbPromise?: Promise<IDBDatabase | null>;

  constructor(
    private readonly dbName = CHUNK_CACHE_DB_NAME,
    private readonly factory: IDBFactory | undefined = globalThis.indexedDB,
  ) {}

  private open(): Promise<IDBDatabase | null> {
    if (!this.factory) return Promise.resolve(null);
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase | null>(resolve => {
        try {
          const request = this.factory!.open(this.dbName, 1);
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains('chunks')) {
              db.createObjectStore('chunks');
            }
          };
          request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => {
              db.close();
              this.dbPromise = undefined;
            };
            resolve(db);
          };
          request.onerror = () => {
            this.dbPromise = undefined;
            resolve(null);
          };
          request.onblocked = () => {
            this.dbPromise = undefined;
            resolve(null);
          };
        } catch {
          this.dbPromise = undefined;
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  }

  async get(path: string): Promise<Uint8Array | null> {
    if (isManifestPath(path)) return null;
    try {
      const db = await this.open();
      if (!db) return null;
      return await new Promise<Uint8Array | null>(resolve => {
        try {
          const tx = db.transaction('chunks', 'readonly');
          const req = tx.objectStore('chunks').get(path);
          req.onsuccess = () => {
            const value = req.result;
            if (ArrayBuffer.isView(value)) {
              resolve(new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice());
            } else if (value && typeof (value as ArrayBuffer).byteLength === 'number' && typeof (value as ArrayBuffer).slice === 'function') {
              resolve(new Uint8Array((value as ArrayBuffer).slice(0)));
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    } catch {
      return null;
    }
  }

  async set(path: string, bytes: Uint8Array): Promise<void> {
    if (isManifestPath(path)) return;
    try {
      const db = await this.open();
      if (!db) return;
      const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.slice().buffer;
      await new Promise<void>(resolve => {
        try {
          const tx = db.transaction('chunks', 'readwrite');
          tx.objectStore('chunks').put(buffer, path);
          tx.oncomplete = () => resolve();
          tx.onerror = tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } catch {
      // Cache errors must never impact main storage path.
    }
  }

  async delete(path: string): Promise<void> {
    try {
      const db = await this.open();
      if (!db) return;
      await new Promise<void>(resolve => {
        try {
          const tx = db.transaction('chunks', 'readwrite');
          tx.objectStore('chunks').delete(path);
          tx.oncomplete = () => resolve();
          tx.onerror = tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } catch {
      // Cache errors must never impact main storage path.
    }
  }

  async clear(): Promise<void> {
    try {
      const db = await this.open();
      if (!db) return;
      await new Promise<void>(resolve => {
        try {
          const tx = db.transaction('chunks', 'readwrite');
          tx.objectStore('chunks').clear();
          tx.oncomplete = () => resolve();
          tx.onerror = tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } catch {
      // Ignore cache clear failures.
    }
  }

  async close(): Promise<void> {
    const pending = this.dbPromise;
    this.dbPromise = undefined;
    if (!pending) return;
    try {
      const db = await pending;
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

interface LegacyEmbeddingRow {
  key: string;
  chatId: string;
  floorKey: string;
  floorId: number;
  swipeId: number;
  kind: VectorRecordKind;
  nodeId: string;
  extractedAt: number;
  dim: number;
  buffer: ArrayBuffer | ArrayBufferView;
}

interface LegacyChapterRow {
  id: string;
  chatId: string;
  value: ChapterSummaryNode;
}

const LEGACY_EMBEDDING_GROUPS = [
  ['upsertEntities', 'entity'],
  ['upsertEvents', 'event'],
  ['evidenceSpans', 'span'],
] as const;

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function openExistingIndexedDbReadOnly(dbName: string, factory: IDBFactory): Promise<IDBDatabase | null> {
  if (typeof factory.databases === 'function') {
    try {
      const list = await factory.databases();
      if (!list.some(item => item.name === dbName)) return null;
    } catch {
      // Fall through to open + oldVersion === 0 abort check.
    }
  }

  return await new Promise<IDBDatabase | null>((resolve, reject) => {
    let abortedNewDb = false;
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(dbName);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        abortedNewDb = true;
        try {
          request.transaction?.abort();
        } catch {
          // Ignore if already aborted.
        }
      }
    };
    request.onsuccess = () => {
      if (abortedNewDb) {
        request.result.close();
        resolve(null);
        return;
      }
      resolve(request.result);
    };
    request.onerror = () => {
      if (abortedNewDb) {
        resolve(null);
        return;
      }
      reject(request.error ?? new Error(`无法打开旧数据库 ${dbName}`));
    };
    request.onblocked = () => {
      reject(new Error(`旧数据库 ${dbName} 被其他窗口占用`));
    };
  });
}

export async function readLegacyChatFromIndexedDb(
  chatId: string,
  factory: IDBFactory | null | undefined,
  dbName = LEGACY_IDB_NAME,
): Promise<LegacyReadResult> {
  if (!factory) return { status: 'empty' };
  let db: IDBDatabase | null = null;
  try {
    db = await openExistingIndexedDbReadOnly(dbName, factory);
    if (!db) return { status: 'empty' };

    const availableStores = (['deltas', 'overrides', 'recalls', 'embeddings', 'chapters'] as const)
      .filter(name => db!.objectStoreNames.contains(name));
    if (!availableStores.length) return { status: 'empty' };

    const tx = db.transaction(availableStores, 'readonly');
    const deltasPromise = availableStores.includes('deltas')
      ? idbRequest<FloorDelta[]>(tx.objectStore('deltas').index('chatId').getAll(chatId))
      : Promise.resolve<FloorDelta[]>([]);
    const overridesPromise = availableStores.includes('overrides')
      ? idbRequest<{ chatId: string; value: ManualGraphOverrides } | undefined>(tx.objectStore('overrides').get(chatId))
      : Promise.resolve(undefined);
    const recallsPromise = availableStores.includes('recalls')
      ? idbRequest<RecallSnapshot[]>(tx.objectStore('recalls').index('chatId').getAll(chatId))
      : Promise.resolve<RecallSnapshot[]>([]);
    const embeddingsPromise = availableStores.includes('embeddings')
      ? idbRequest<LegacyEmbeddingRow[]>(tx.objectStore('embeddings').index('chatId').getAll(chatId))
      : Promise.resolve<LegacyEmbeddingRow[]>([]);
    const chaptersPromise = availableStores.includes('chapters')
      ? idbRequest<LegacyChapterRow[]>(tx.objectStore('chapters').index('chatId').getAll(chatId))
      : Promise.resolve<LegacyChapterRow[]>([]);

    const [rawDeltas, overridesRow, rawRecalls, rawEmbeddings, rawChapters] = await Promise.all([
      deltasPromise,
      overridesPromise,
      recallsPromise,
      embeddingsPromise,
      chaptersPromise,
    ]);

    if (
      rawDeltas.length === 0
      && rawChapters.length === 0
      && rawRecalls.length === 0
      && !overridesRow
    ) {
      return { status: 'empty' };
    }

    const vectorsByKey = new Map<string, VectorRecord>();
    const cleanDeltas: FloorDelta[] = rawDeltas.map(raw => {
      const cloned = structuredClone(raw);
      for (const [group, kind] of LEGACY_EMBEDDING_GROUPS) {
        for (const node of cloned[group]) {
          if (node.embedding !== undefined) {
            const vecKey = `${cloned.floorId}::${cloned.swipeId}::${kind}::${node.id}`;
            vectorsByKey.set(vecKey, {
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
      return cloned;
    }).sort((a, b) => a.floorId - b.floorId || a.swipeId - b.swipeId || a.key.localeCompare(b.key));

    const cleanChapters: Array<Omit<ChapterSummaryNode, 'embedding'>> = rawChapters
      .map(row => {
        const cloned = structuredClone(row.value);
        const { embedding, ...chapterMeta } = cloned;
        if (embedding !== undefined) {
          vectorsByKey.set(`chapter::${chapterMeta.id}`, {
            floorId: chapterMeta.floorStart,
            swipeId: chapterMeta.floorEnd,
            kind: 'chapter',
            nodeId: chapterMeta.id,
            extractedAt: chapterMeta.createdAt,
            vector: new Float32Array(embedding),
          });
        }
        return chapterMeta;
      })
      .sort((a, b) => a.floorStart - b.floorStart || a.floorEnd - b.floorEnd);

    // v2 separate embeddings table takes precedence over legacy inline embeddings.
    for (const row of rawEmbeddings) {
      const dim = row.dim;
      if (typeof dim !== 'number' || !Number.isInteger(dim) || dim < 0) continue;
      const neededBytes = dim * 4;
      let vector: Float32Array;
      if (ArrayBuffer.isView(row.buffer)) {
        if (row.buffer.byteLength < neededBytes) continue;
        const viewBytes = new Uint8Array(row.buffer.buffer, row.buffer.byteOffset, neededBytes);
        vector = new Float32Array(viewBytes.slice().buffer);
      } else if (row.buffer && typeof (row.buffer as ArrayBuffer).byteLength === 'number' && typeof (row.buffer as ArrayBuffer).slice === 'function') {
        if ((row.buffer as ArrayBuffer).byteLength < neededBytes) continue;
        vector = new Float32Array((row.buffer as ArrayBuffer).slice(0, neededBytes));
      } else {
        continue;
      }
      const vecKey = row.kind === 'chapter'
        ? `chapter::${row.nodeId}`
        : `${row.floorId}::${row.swipeId}::${row.kind}::${row.nodeId}`;
      vectorsByKey.set(vecKey, {
        floorId: row.floorId,
        swipeId: row.swipeId,
        kind: row.kind,
        nodeId: row.nodeId,
        extractedAt: row.extractedAt,
        vector,
      });
    }

    const cleanRecalls = rawRecalls
      .map(row => ({ ...structuredClone(row), seedScores: row.seedScores.slice(0, 60) }))
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 3);

    const overrides = overridesRow?.value
      ? structuredClone(overridesRow.value)
      : createEmptyManualOverrides();

    const vectors = [...vectorsByKey.values()];
    return {
      status: 'found',
      data: {
        deltas: cleanDeltas,
        overrides,
        chapters: cleanChapters,
        recalls: cleanRecalls,
        vectors,
        stats: {
          deltas: cleanDeltas.length,
          chapters: cleanChapters.length,
          recalls: cleanRecalls.length,
          vectors: vectors.length,
          hasOverrides: Boolean(overridesRow),
        },
      },
    };
  } catch (error) {
    devLogger.log('warn', 'storage', '读取旧 IndexedDB 失败，已跳过本次自动迁移', error);
    return { status: 'error', error };
  } finally {
    db?.close();
  }
}

export async function listLegacyChatIdsFromIndexedDb(
  factory: IDBFactory | null | undefined,
  dbName = LEGACY_IDB_NAME,
): Promise<{ exists: boolean; chatIds: string[] }> {
  if (!factory) return { exists: false, chatIds: [] };
  let db: IDBDatabase | null = null;
  try {
    db = await openExistingIndexedDbReadOnly(dbName, factory);
    if (!db) return { exists: false, chatIds: [] };
    const availableStores = (['deltas', 'overrides', 'recalls', 'chapters'] as const)
      .filter(name => db!.objectStoreNames.contains(name));
    if (!availableStores.length) return { exists: true, chatIds: [] };

    const tx = db.transaction(availableStores, 'readonly');
    const chatIds = new Set<string>();
    const collectIndexKeys = (storeName: 'deltas' | 'recalls' | 'chapters') => new Promise<void>((resolve, reject) => {
      const req = tx.objectStore(storeName).index('chatId').openKeyCursor(null, 'nextunique');
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(); return; }
        if (typeof cursor.key === 'string' && cursor.key) chatIds.add(cursor.key);
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });

    const jobs: Promise<void>[] = [];
    if (availableStores.includes('deltas')) jobs.push(collectIndexKeys('deltas'));
    if (availableStores.includes('recalls')) jobs.push(collectIndexKeys('recalls'));
    if (availableStores.includes('chapters')) jobs.push(collectIndexKeys('chapters'));
    if (availableStores.includes('overrides')) {
      jobs.push(idbRequest<IDBValidKey[]>(tx.objectStore('overrides').getAllKeys()).then(keys => {
        for (const key of keys) if (typeof key === 'string' && key) chatIds.add(key);
      }));
    }
    await Promise.all(jobs);
    return { exists: true, chatIds: [...chatIds].sort() };
  } finally {
    db?.close();
  }
}

export async function deleteLegacyChatsFromIndexedDb(
  chatIds: ReadonlyArray<string>,
  factory: IDBFactory | null | undefined,
  dbName = LEGACY_IDB_NAME,
): Promise<{ removedChats: number; databaseDeleted: boolean }> {
  if (!factory) return { removedChats: 0, databaseDeleted: false };
  let db: IDBDatabase | null = null;
  let remainingTotal = 0;
  let removedChats = 0;
  try {
    db = await openExistingIndexedDbReadOnly(dbName, factory);
    if (!db) return { removedChats: 0, databaseDeleted: false };
    const allStores = (['deltas', 'overrides', 'recalls', 'embeddings', 'chapters'] as const)
      .filter(name => db!.objectStoreNames.contains(name));
    if (allStores.length > 0) {
      const tx = db.transaction(allStores, 'readwrite');
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error(`清理旧数据库 ${dbName} 事务失败`));
      });
      const deleteIndexed = (storeName: 'deltas' | 'recalls' | 'embeddings' | 'chapters', chatId: string) =>
        new Promise<number>((resolve, reject) => {
          let deleted = 0;
          const store = tx.objectStore(storeName);
          const req = store.index('chatId').openKeyCursor(chatId);
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) { resolve(deleted); return; }
            store.delete(cursor.primaryKey);
            deleted++;
            cursor.continue();
          };
          req.onerror = () => reject(req.error);
        });

      for (const chatId of chatIds) {
        let chatHadData = false;
        for (const storeName of ['deltas', 'recalls', 'embeddings', 'chapters'] as const) {
          if (allStores.includes(storeName)) {
            if ((await deleteIndexed(storeName, chatId)) > 0) chatHadData = true;
          }
        }
        if (allStores.includes('overrides')) {
          const store = tx.objectStore('overrides');
          const exists = await idbRequest(store.getKey(chatId));
          if (exists !== undefined) {
            store.delete(chatId);
            chatHadData = true;
          }
        }
        if (chatHadData) removedChats++;
      }

      const counts = await Promise.all(allStores.map(storeName => idbRequest<number>(tx.objectStore(storeName).count())));
      remainingTotal = counts.reduce((sum, n) => sum + n, 0);
      await done;
    }
  } finally {
    db?.close();
  }

  let databaseDeleted = false;
  if (remainingTotal === 0) {
    databaseDeleted = await deleteIndexedDatabase(dbName, factory);
  }
  return { removedChats, databaseDeleted };
}

export async function deleteIndexedDatabase(
  dbName: string,
  factory: IDBFactory | null | undefined = globalThis.indexedDB,
): Promise<boolean> {
  if (!factory) return false;
  if (typeof factory.databases === 'function') {
    try {
      const list = await factory.databases();
      if (!list.some(item => item.name === dbName)) return false;
    } catch {
      // Proceed to deleteDatabase if databases() fails.
    }
  }
  return await new Promise<boolean>((resolve, reject) => {
    const request = factory.deleteDatabase(dbName);
    request.onsuccess = () => resolve(true);
    request.onerror = () => reject(request.error ?? new Error(`删除旧数据库 ${dbName} 失败`));
    request.onblocked = () => reject(new Error(`旧数据库 ${dbName} 被其他窗口占用，请关闭其他标签页后重试`));
  });
}

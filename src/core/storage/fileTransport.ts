export const CHUNK_CACHE_DB_NAME = 'chronoweave-chunk-cache-v1';

const SAFE_FILENAME_RE = /^[a-zA-Z0-9_\-.]+$/;
const MANIFEST_PATH_RE = /_manifest\.json$/i;
const SERVER_PREFIX = 'user/files/';
const BASE64_CHUNK_SIZE = 8192;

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
  delete(path: string, strict?: boolean): Promise<void>;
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
    const json = await response.json() as { path?: unknown };
    if (typeof json?.path !== 'string' || normalizeServerPath(json.path) !== toServerPath(fileName)) {
      throw new Error('本地文件上传返回的路径与预期不符');
    }
    return toServerPath(fileName);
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
          let blocked = false;
          request.onsuccess = () => {
            const db = request.result;
            if (blocked) { db.close(); return; }
            db.onversionchange = () => {
              db.close();
              this.dbPromise = undefined;
            };
            resolve(db);
          };
          request.onerror = () => resolve(null);
          request.onblocked = () => { blocked = true; resolve(null); };
        } catch {
          resolve(null);
        }
      });
    }
    const pending = this.dbPromise;
    return pending.then(db => {
      if (!db && this.dbPromise === pending) this.dbPromise = undefined;
      return db;
    });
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

  async delete(path: string, strict = false): Promise<void> {
    try {
      const db = await this.open();
      if (!db) {
        if (strict && this.factory) throw new Error('本地分片缓存不可用');
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('chunks', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('本地分片缓存删除失败'));
        tx.objectStore('chunks').delete(path);
      });
    } catch (error) {
      if (strict) {
        await this.close();
        throw error;
      }
    }
  }

  async clear(): Promise<void> {
    const db = await this.open();
    if (!db) throw new Error('本地分片缓存不可用');
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('chunks', 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('本地分片缓存清理失败'));
      tx.objectStore('chunks').clear();
    });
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

import { hashChatId } from '../hash';
import { validateFileName, normalizeServerPath, toServerPath } from './fileTransport';

export const DELTA_BUCKET_SIZE = 100;
export const VECTOR_BUCKET_SIZE = 50;
export const CHAPTER_VECTOR_BUCKET = 'ch';
const TEXT_DECODER = new TextDecoder();

export interface ChatStorageManifest {
  version: 3;
  chatId: string;
  revision: number;
  updatedAt: number;
  metaFile: string | null;
  /** 随擦除一起发布。删除幂等，下一次写入重试后移除此清单。 */
  pendingErase?: string[];
  /** 本机缓存独立重试，确认删除后由下一次提交移除。 */
  pendingCacheErase?: string[];
  revisionChunks?: Record<string, string>;
  deltaChunks: Record<string, string>;
  vectorChunks: Record<string, string>;
  simMetaFile?: string | null;
  simChunks?: Record<string, string>;
  covenantMetaFile?: string | null;
}

export function manifestFileName(chatHash: string): string {
  const name = `cw1_${chatHash}_manifest.json`;
  validateFileName(name);
  return name;
}

export function manifestServerPath(chatHash: string): string {
  return toServerPath(manifestFileName(chatHash));
}

export function metaFileName(chatHash: string, revision: number, nonce: string): string {
  const name = `cw1_${chatHash}_meta_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}

export function deltaChunkFileName(chatHash: string, bucket: string, revision: number, nonce: string): string {
  const name = `cw1_${chatHash}_d${bucket}_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}

export function revisionChunkFileName(chatHash: string, bucket: string, revision: number, nonce: string): string {
  const name = `cw1_${chatHash}_rev_${bucket}_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}

export function simMetaFileName(chatHash: string, revision: number, nonce: string): string {
  const name = `cw1_${chatHash}_sim_meta_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}
export function covenantMetaFileName(chatHash: string, revision: number, nonce: string): string {
  const name = `cw1_${chatHash}_cov_meta_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}
export function simChunkFileName(chatHash: string, bucket: string, revision: number, nonce: string): string {
  const name = `cw1_${chatHash}_sim_${bucket}_r${revision}_${nonce}.json`;
  validateFileName(name);
  return name;
}

export function vectorChunkFileName(chatHash: string, bucket: string, revision: number, nonce: string): string {
  const name = `cw1_${chatHash}_v${bucket}_r${revision}_${nonce}.bin`;
  validateFileName(name);
  return name;
}

export function manifestReferences(manifest: ChatStorageManifest | null): Set<string> {
  return new Set(manifest ? [manifest.metaFile, manifest.simMetaFile, manifest.covenantMetaFile, ...Object.values(manifest.deltaChunks),
    ...Object.values(manifest.revisionChunks ?? {}), ...Object.values(manifest.vectorChunks), ...Object.values(manifest.simChunks ?? {})].filter((path): path is string => !!path) : []);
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
  if (obj.version !== 3) {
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
    if (!suffix || path !== toServerPath(name(Number(suffix[1]), suffix[2]))) {
      throw new Error(`本地记忆 Manifest ${label} 归属无效`);
    }
    return path;
  };
  const metaFile = obj.metaFile === null ? null : shardPath(obj.metaFile, 'metaFile', metaFileName.bind(null, hash));
  const simMetaFile = obj.simMetaFile == null ? obj.simMetaFile : shardPath(obj.simMetaFile, 'simMetaFile', simMetaFileName.bind(null, hash));
  const covenantMetaFile = obj.covenantMetaFile == null ? obj.covenantMetaFile
    : shardPath(obj.covenantMetaFile, 'covenantMetaFile', covenantMetaFileName.bind(null, hash));

  const chunkNames = { revisionChunks: revisionChunkFileName, deltaChunks: deltaChunkFileName, vectorChunks: vectorChunkFileName, simChunks: simChunkFileName };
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

  const manifest: ChatStorageManifest = {
    version: 3,
    chatId: obj.chatId,
    revision: obj.revision,
    updatedAt: obj.updatedAt,
    metaFile,
    ...(obj.revisionChunks !== undefined ? { revisionChunks: parseChunkMap(obj.revisionChunks, 'revisionChunks') } : {}),
    deltaChunks: parseChunkMap(obj.deltaChunks, 'deltaChunks'),
    vectorChunks: parseChunkMap(obj.vectorChunks, 'vectorChunks'),
    ...(simMetaFile !== undefined ? { simMetaFile } : {}),
    ...(obj.simChunks !== undefined ? { simChunks: parseChunkMap(obj.simChunks, 'simChunks') } : {}),
    ...(covenantMetaFile !== undefined ? { covenantMetaFile } : {}),
  };
  for (const key of ['pendingErase', 'pendingCacheErase'] as const) {
    if (obj[key] === undefined) continue;
    if (!Array.isArray(obj[key])) throw new Error(`本地记忆 Manifest ${key} 无效`);
    const active = manifestReferences(manifest);
    manifest[key] = obj[key].map(value => {
      const path = normalizeServerPath(value);
      const match = /_(meta|sim_meta|cov_meta|vch|(?:rev_|sim_|d|v)(?:0|[1-9]\d*))_r(\d+)_/.exec(path);
      if (!match || Number(match[2]) >= manifest.revision || active.has(path)) {
        throw new Error(`本地记忆 Manifest ${key} 路径无效`);
      }
      const kind = match[1];
      const name = kind === 'meta' ? metaFileName.bind(null, hash)
        : kind === 'sim_meta' ? simMetaFileName.bind(null, hash)
        : kind === 'cov_meta' ? covenantMetaFileName.bind(null, hash)
        : kind.startsWith('rev_') ? revisionChunkFileName.bind(null, hash, kind.slice(4))
        : kind.startsWith('sim_') ? simChunkFileName.bind(null, hash, kind.slice(4))
        : (kind.startsWith('v') ? vectorChunkFileName : deltaChunkFileName).bind(null, hash, kind.slice(1));
      return shardPath(path, key, name);
    });
  }
  return manifest;
}

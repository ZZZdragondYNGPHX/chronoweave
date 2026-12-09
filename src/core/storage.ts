import type { ChapterSummaryNode, DeletedEventRedaction, FloorDelta, GraphExportBundle, ManualGraphOverrides } from '../types/graph';
import { createEmptyManualOverrides } from '../types/graph';
import type { RecallSnapshot } from '../types/recall';
import { redactText } from './devLogger';
import { buildEventRedaction, normalizeEventAtom, resolveSourceEvent } from './ledger';

const requestResult = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const transactionDone = (transaction: IDBTransaction): Promise<void> => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
});

interface EmbeddingRecord {
  key: string; chatId: string; floorKey: string; floorId: number; swipeId: number;
  kind: 'entity' | 'event' | 'span' | 'chapter'; nodeId: string; extractedAt: number; dim: number; buffer: ArrayBuffer;
}
export interface StoredEmbedding { vector: Float32Array; extractedAt: number }
export interface DeltaStatusUpdate {
  key: string; expectedExtractedAt?: number; status: FloorDelta['status']; invalidateProseHash?: boolean; errorMessage?: string;
  proseHash?: string; pairedUserProseHash?: string; inputHash?: string;
  expectedProseHash?: string; expectedStatus?: FloorDelta['status'];
}
const embeddingGroups = [ ['upsertEntities', 'entity'], ['upsertEvents', 'event'], ['evidenceSpans', 'span'] ] as const;
const vectorKey = (floorId: number, swipeId: number, kind: string, nodeId: string) => `${floorId}::${swipeId}::${kind}::${nodeId}`;
const embeddingFloorKey = (delta: FloorDelta) => JSON.stringify([delta.chatId, delta.floorId, delta.swipeId]);
function splitEmbeddings(delta: FloorDelta): { delta: FloorDelta; embeddings: EmbeddingRecord[] } {
  const light = { ...delta }, embeddings: EmbeddingRecord[] = [];
  for (const [group, kind] of embeddingGroups) {
    const nodes = delta[group].map(node => {
      const { embedding, ...value } = node;
      if (embedding !== undefined) {
        const buffer = new Float32Array(embedding).buffer;
        embeddings.push({ key: JSON.stringify([delta.chatId, delta.floorId, delta.swipeId, kind, node.id]), chatId: delta.chatId, floorKey: embeddingFloorKey(delta), floorId: delta.floorId, swipeId: delta.swipeId, kind, nodeId: node.id, extractedAt: delta.extractedAt, dim: embedding.length, buffer });
      }
      return value;
    });
    Object.assign(light, { [group]: nodes });
  }
  return { delta: light, embeddings };
}
function mergeEmbeddings(deltas: FloorDelta[], vectors: ReadonlyMap<string, StoredEmbedding>): FloorDelta[] {
  for (const delta of deltas) for (const [group, kind] of embeddingGroups) for (const node of delta[group]) {
    const record = vectors.get(vectorKey(delta.floorId, delta.swipeId, kind, node.id));
    if (record?.extractedAt === delta.extractedAt) node.embedding = Array.from(record.vector);
  }
  return deltas;
}
function collectEmbeddings(deltas: FloorDelta[], rows: EmbeddingRecord[]): Map<string, StoredEmbedding> {
  const result = new Map<string, StoredEmbedding>();
  // Legacy inline vectors are a fallback; v2 rows take precedence.
  for (const delta of deltas) for (const [group, kind] of embeddingGroups) for (const node of delta[group]) {
    if (node.embedding) result.set(vectorKey(delta.floorId, delta.swipeId, kind, node.id), { vector: new Float32Array(node.embedding), extractedAt: delta.extractedAt });
  }
  for (const row of rows) result.set(row.kind === 'chapter' ? row.nodeId : vectorKey(row.floorId, row.swipeId, row.kind, row.nodeId), { vector: new Float32Array(row.buffer, 0, row.dim), extractedAt: row.extractedAt });
  return result;
}

// The existing v2 store uses id as its key; namespace physical keys across chats.
interface StoredChapter { id: string; chatId: string; value: Omit<ChapterSummaryNode, 'embedding'> }
const chapterKey = (chatId: string, id: string) => JSON.stringify([chatId, id]);
const chapterFloorKey = (chatId: string, id: string) => JSON.stringify([chatId, 'chapter', id]);
function splitChapter(chapter: ChapterSummaryNode): { row: StoredChapter; vector?: EmbeddingRecord } {
  const { embedding, ...value } = chapter;
  return { row: { id: chapterKey(chapter.chatId, chapter.id), chatId: chapter.chatId, value },
    ...(embedding ? { vector: { key: JSON.stringify([chapter.chatId, chapter.floorStart, chapter.floorEnd, 'chapter', chapter.id]), chatId: chapter.chatId,
      floorKey: chapterFloorKey(chapter.chatId, chapter.id), floorId: chapter.floorStart, swipeId: chapter.floorEnd,
      kind: 'chapter' as const, nodeId: chapter.id, extractedAt: chapter.createdAt, dim: embedding.length, buffer: new Float32Array(embedding).buffer } } : {}),
  };
}

type Validator = (value: unknown) => boolean;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text: Validator = value => typeof value === 'string';
const finite: Validator = value => typeof value === 'number' && Number.isFinite(value);
const floor: Validator = value => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const bool: Validator = value => typeof value === 'boolean';
const strings: Validator = value => Array.isArray(value) && value.every(text);
const deletedEventPaths: Validator = value => Array.isArray(value) && value.every(path => typeof path === 'string' && /^\d+:\d+$/.test(path));
const vector: Validator = value => Array.isArray(value) && value.every(finite);
const oneOf = (...values: string[]): Validator => value => typeof value === 'string' && values.includes(value);
function fields(value: unknown, schema: Record<string, Validator>, required: string[], label: string): void {
  if (!object(value)) throw new Error(`备份 ${label} 必须是对象`);
  for (const key of required) if (!Object.hasOwn(value, key)) throw new Error(`备份 ${label} 缺少 ${key}`);
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(schema, key) || !schema[key](entry)) throw new Error(`备份 ${label}.${key} 格式无效`);
  }
}
const loopSchema = { id: text, description: text, triggerCondition: text, status: oneOf('open', 'resolved', 'broken'), resolvedAtFloor: floor };
const openLoop: Validator = value => { fields(value, loopSchema, ['id', 'description', 'triggerCondition', 'status'], 'openLoop'); return true; };
const retrievalCuesSchema = {
  version: (value: unknown) => value === 1,
  concepts: strings,
  searchAliases: strings,
  implicitCues: strings,
  contextHint: text,
};
const retrievalCues: Validator = value => { fields(value, retrievalCuesSchema, ['version'], 'retrievalCues'); return true; };
const timeMark: Validator = value => {
  fields(value, { days: value => typeof value === 'number' && Number.isInteger(value) && value >= 1, slot: oneOf('晨', '午', '暮', '夜'), jump: text, anchor: text }, [], 'timeMark');
  return true;
};
const floorTimeMarks: Validator = value => {
  if (!object(value)) return false;
  for (const [key, mark] of Object.entries(value)) {
    if (!/^(0|[1-9]\d*):(0|[1-9]\d*)$/.test(key)) throw new Error('备份 floorTimeMarks 楼层/Swipe 键无效');
    if (mark !== null) timeMark(mark);
  }
  return true;
};
const common = { id: text, locked: bool };
const entitySchema = { ...common, name: text, kind: oneOf('character', 'item', 'location', 'faction', 'concept'), aliases: strings, summary: text, firstFloor: floor, lastFloor: floor, embedding: vector };
const eventSchema = { ...common, floorId: floor, swipeId: floor, modality: oneOf('FACT', 'CLAIM', 'BELIEF', 'PLAN'), actorIds: strings, targetIds: strings, atom: text, causalNotes: text, sceneTag: text, verbatimQuotes: strings, openLoop, mvuDiffNotes: strings, mvuDiscrepancy: text, retrievalCues, salience: finite, embedding: vector };
const edgeSchema = { ...common, kind: oneOf('STATE', 'CAUSES', 'ENABLES', 'FULFILLS', 'CONTRADICTS', 'KNOWS', 'UNAWARE_OF', 'MISBELIEVES', 'CONCEALS', 'SYNONYM'), fromId: text, toId: text, label: text, detail: text, validFromFloor: floor, invalidAtFloor: floor, sourceFloor: floor, sourceSwipeId: floor, weight: finite };
const spanSchema = { id: text, floorId: floor, swipeId: floor, role: oneOf('user', 'assistant'), speaker: text, text, entityIds: strings, eventIds: strings, embedding: vector };
const records = (schema: Record<string, Validator>): Validator => value => {
  if (!object(value)) return false;
  for (const [key, patch] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('备份含非法修正 ID');
    fields(patch, schema, [], `人工修正 ${key}`);
  }
  return true;
};
export function parseExportBundle(json: string): GraphExportBundle {
  let bundle: unknown;
  try { bundle = JSON.parse(json); }
  catch { throw new Error('备份 JSON 格式无效'); }
  if (!object(bundle) || bundle.version !== 1 || !text(bundle.chatId) || !finite(bundle.exportedAt) || !Array.isArray(bundle.deltas)) throw new Error('无效的 MemoGraph v1 备份');
  const array: Validator = Array.isArray;
  const nextTurnHooks: Validator = value => { fields(value, { activeEntityIds: strings, cues: strings }, ['activeEntityIds', 'cues'], 'nextTurnHooks'); return true; };
  const deltaSchema = { timeMark, nextTurnHooks, pairedUserProseHash: text, key: text, chatId: text, floorId: floor, swipeId: floor, inputHash: text, proseHash: text, mvuHash: text, extractedAt: finite, status: oneOf('ok', 'pending', 'error', 'stale_mvu', 'stale_edit'), errorMessage: text, upsertEntities: array, upsertEvents: array, upsertEdges: array, evidenceSpans: array, invalidateEdgeIds: array, resolveLoopIds: array };
  const seenKeys = new Set<string>();
  for (const value of bundle.deltas) {
    fields(value, deltaSchema, Object.keys(deltaSchema).filter(key => !['errorMessage', 'nextTurnHooks', 'pairedUserProseHash', 'timeMark'].includes(key)), 'Delta');
    const delta = value as FloorDelta;
    if (delta.chatId !== bundle.chatId || delta.key !== `${bundle.chatId}::${delta.floorId}::${delta.swipeId}`) throw new Error('备份含无效楼层 Delta 标识');
    if (seenKeys.has(delta.key)) throw new Error(`备份含重复楼层 Delta: ${delta.floorId}/${delta.swipeId}`);
    seenKeys.add(delta.key);
    for (const entity of delta.upsertEntities) fields(entity, entitySchema, ['id', 'name', 'kind', 'aliases', 'summary', 'firstFloor', 'lastFloor'], 'EntityNode');
    for (const event of delta.upsertEvents) {
      fields(event, eventSchema, ['id', 'floorId', 'swipeId', 'modality', 'actorIds', 'targetIds', 'atom', 'verbatimQuotes', 'salience'], 'EventNode');
      if (event.floorId !== delta.floorId || event.swipeId !== delta.swipeId) throw new Error('备份 EventNode 楼层不匹配');
    }
    for (const edge of delta.upsertEdges) {
      fields(edge, edgeSchema, ['id', 'kind', 'fromId', 'toId', 'label', 'validFromFloor', 'sourceFloor', 'sourceSwipeId', 'weight'], 'GraphEdge');
      if (edge.sourceFloor !== delta.floorId || edge.sourceSwipeId !== delta.swipeId) throw new Error('备份 GraphEdge 楼层不匹配');
    }
    for (const span of delta.evidenceSpans) {
      fields(span, spanSchema, Object.keys(spanSchema).filter(key => key !== 'embedding'), 'EvidenceSpan');
      if (span.floorId !== delta.floorId || span.swipeId !== delta.swipeId) throw new Error('备份 EvidenceSpan 楼层不匹配');
    }
    for (const patch of delta.invalidateEdgeIds) fields(patch, { edgeId: text, invalidAtFloor: floor }, ['edgeId', 'invalidAtFloor'], '状态失效记录');
    for (const patch of delta.resolveLoopIds) fields(patch, { eventId: text, status: oneOf('resolved', 'broken'), resolvedAtFloor: floor }, ['eventId', 'status', 'resolvedAtFloor'], '伏笔记录');
  }
  if (bundle.chapters !== undefined) {
    if (!Array.isArray(bundle.chapters)) throw new Error('备份 chapters 必须是数组');
    const schema = { id: text, chatId: text, floorStart: floor, floorEnd: floor, swipeSignature: text, sourceDeltaHash: text, title: text, storyTimeSpan: text, summary: text, keyEntityIds: strings, milestoneEventIds: strings, netStateChanges: strings, status: oneOf('ok', 'stale'), createdAt: finite, embedding: vector };
    const ids = new Set<string>();
    for (const raw of bundle.chapters) {
      fields(raw, schema, Object.keys(schema).filter(key => !['embedding', 'storyTimeSpan'].includes(key)), 'ChapterSummaryNode');
      const chapter = raw as ChapterSummaryNode;
      if (chapter.chatId !== bundle.chatId || chapter.floorStart > chapter.floorEnd || chapter.id !== `CH_${chapter.floorStart}_${chapter.floorEnd}` || ids.has(chapter.id)) throw new Error('备份章节标识或楼层范围无效');
      ids.add(chapter.id);
    }
  }
  const merged: Validator = value => object(value) && Object.entries(value).every(([key, target]) => !['__proto__', 'constructor', 'prototype'].includes(key) && text(target));
  const snapshots: Validator = value => {
    const lockPath: Validator = value => Array.isArray(value) && value.every(path => {
      fields(path, { floorId: floor, swipeId: floor }, ['floorId', 'swipeId'], 'lockPath'); return true;
    }) && new Set(value.map(path => path.floorId)).size === value.length;
    const schema = { entities: records({ ...entitySchema, lockPath }), events: records({ ...eventSchema, lockPath }), edges: records({ ...edgeSchema, lockPath }) };
    fields(value, schema, Object.keys(schema), 'lockedSnapshots');
    for (const [group, nodeSchema] of Object.entries({ entities: entitySchema, events: eventSchema, edges: edgeSchema })) {
      for (const [id, node] of Object.entries((value as Record<string, Record<string, unknown>>)[group])) {
        const required = Object.keys(nodeSchema).filter(key => !['locked', 'embedding', 'causalNotes', 'sceneTag', 'openLoop', 'mvuDiffNotes', 'mvuDiscrepancy', 'retrievalCues', 'detail', 'invalidAtFloor'].includes(key));
        fields(node, { ...nodeSchema, lockPath }, required, `锁定快照 ${id}`);
        if ((node as { id: string; locked?: boolean }).id !== id || (node as { locked?: boolean }).locked !== true) throw new Error('备份锁定快照 ID 或锁定标识无效');
      }
    }
    return true;
  };
  const deletedEventRedactions: Validator = value => Array.isArray(value) && value.every(redaction => {
    fields(redaction, { eventId: text, proseHash: text, floorId: floor, swipeId: floor, atom: text,
      actorIds: strings, targetIds: strings, secretTexts: strings, triggerCondition: text }, [], 'deletedEventRedactions');
    return ['proseHash', 'atom', 'eventId', 'secretTexts'].some(key => Object.hasOwn(redaction, key));
  });
  const overridesSchema = { floorTimeMarks, lockedSnapshots: snapshots, entityPatches: records(entitySchema), eventPatches: records(eventSchema), edgePatches: records(edgeSchema), deletedEntityIds: strings, deletedEventIds: strings, deletedEventPaths, deletedEventRedactions, deletedEdgeIds: strings, mergedEntities: merged };
  fields(bundle.manualOverrides, overridesSchema, Object.keys(overridesSchema).filter(key => !['lockedSnapshots', 'floorTimeMarks', 'deletedEventPaths', 'deletedEventRedactions'].includes(key)), 'manualOverrides');
  return bundle as unknown as GraphExportBundle;
}

export class GraphStorage {
  private database?: Promise<IDBDatabase>;
  constructor(private readonly name = 'memograph-v1', private readonly factory: IDBFactory = globalThis.indexedDB) {}
  private open(): Promise<IDBDatabase> {
    if (!this.database) this.database = new Promise((resolve, reject) => {
      if (!this.factory) { reject(new Error('当前环境不支持 IndexedDB')); return; }
      const request = this.factory.open(this.name, 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        const existingDeltas = db.objectStoreNames.contains('deltas');
        if (!existingDeltas) db.createObjectStore('deltas', { keyPath: 'key' }).createIndex('chatId', 'chatId');
        if (!db.objectStoreNames.contains('overrides')) db.createObjectStore('overrides', { keyPath: 'chatId' });
        if (!db.objectStoreNames.contains('recalls')) db.createObjectStore('recalls', { keyPath: 'id' }).createIndex('chatId', 'chatId');
        if (!db.objectStoreNames.contains('embeddings')) {
          const store = db.createObjectStore('embeddings', { keyPath: 'key' });
          store.createIndex('chatId', 'chatId'); store.createIndex('floorKey', 'floorKey');
        }
        if (!db.objectStoreNames.contains('chapters')) db.createObjectStore('chapters', { keyPath: 'id' }).createIndex('chatId', 'chatId');
        if (existingDeltas) {
          const tx = request.transaction!;
          const cursor = tx.objectStore('deltas').openCursor();
          cursor.onsuccess = () => {
            if (!cursor.result) return;
            const split = splitEmbeddings(cursor.result.value as FloorDelta);
            cursor.result.update(split.delta);
            for (const row of split.embeddings) tx.objectStore('embeddings').put(row);
            cursor.result.continue();
          };
        }
      };
      request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('MemoGraph 数据库升级被其他窗口占用'));
    });
    return this.database;
  }
  private async readAll<T>(store: string, chatId: string): Promise<T[]> {
    const tx = (await this.open()).transaction(store, 'readonly');
    return requestResult(tx.objectStore(store).index('chatId').getAll(chatId)) as Promise<T[]>;
  }
  private async put(store: string, value: unknown, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    const tx = db.transaction(store, 'readwrite');
    const done = transactionDone(tx);
    const abort = () => { try { tx.abort(); } catch { /* The transaction may already have committed. */ } };
    signal?.addEventListener('abort', abort);
    try {
      tx.objectStore(store).put(value);
      await done;
    } finally { signal?.removeEventListener('abort', abort); }
  }
  async getDeltas(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<FloorDelta[]> {
    if (options?.includeEmbeddings === false) {
      const deltas = await this.readAll<FloorDelta>('deltas', chatId);
      for (const delta of deltas) for (const [group] of embeddingGroups) for (const node of delta[group]) delete node.embedding;
      return deltas;
    }
    const tx = (await this.open()).transaction(['deltas', 'embeddings'], 'readonly');
    const [deltas, rows] = await Promise.all([
      requestResult<FloorDelta[]>(tx.objectStore('deltas').index('chatId').getAll(chatId)),
      requestResult<EmbeddingRecord[]>(tx.objectStore('embeddings').index('chatId').getAll(chatId)),
    ]);
    return mergeEmbeddings(deltas, collectEmbeddings(deltas, rows));
  }
  async getEmbeddingsForChat(chatId: string): Promise<Map<string, StoredEmbedding>> {
    const tx = (await this.open()).transaction(['deltas', 'embeddings'], 'readonly');
    const [deltas, rows] = await Promise.all([
      requestResult<FloorDelta[]>(tx.objectStore('deltas').index('chatId').getAll(chatId)),
      requestResult<EmbeddingRecord[]>(tx.objectStore('embeddings').index('chatId').getAll(chatId)),
    ]);
    return collectEmbeddings(deltas, rows);
  }
  async getChapters(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<ChapterSummaryNode[]> {
    const withVectors = options?.includeEmbeddings !== false;
    const tx = (await this.open()).transaction(withVectors ? ['chapters', 'embeddings'] : ['chapters'], 'readonly');
    const { chapters, requests } = await new Promise<{ chapters: ChapterSummaryNode[]; requests: Promise<EmbeddingRecord[]>[] }>((resolve, reject) => {
      const request = tx.objectStore('chapters').index('chatId').getAll(chatId);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const rows = request.result as StoredChapter[];
        const chapters = rows.map(row => ({ ...row.value })).sort((a, b) => a.floorStart - b.floorStart || a.floorEnd - b.floorEnd);
        const requests = withVectors && rows.length ? rows.map(row => requestResult<EmbeddingRecord[]>(
          tx.objectStore('embeddings').index('floorKey').getAll(chapterFloorKey(chatId, row.value.id)),
        )) : [];
        resolve({ chapters, requests });
      };
    });
    const vectors = (await Promise.all(requests)).flat();
    const byId = new Map(vectors.filter(row => row.kind === 'chapter').map(row => [row.nodeId, row]));
    for (const chapter of chapters) {
      const vector = byId.get(chapter.id);
      if (vector?.extractedAt === chapter.createdAt) chapter.embedding = Array.from(new Float32Array(vector.buffer, 0, vector.dim));
    }
    return chapters;
  }
  async saveChapter(chapter: ChapterSummaryNode, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    const tx = db.transaction(['chapters', 'embeddings'], 'readwrite'), done = transactionDone(tx);
    const abort = () => { try { tx.abort(); } catch { /* Already committed. */ } };
    signal?.addEventListener('abort', abort);
    try {
      const split = splitChapter(chapter), vectors = tx.objectStore('embeddings');
      tx.objectStore('chapters').put(split.row);
      const keys = vectors.index('floorKey').getAllKeys(chapterFloorKey(chapter.chatId, chapter.id));
      keys.onsuccess = () => { for (const key of keys.result) vectors.delete(key); if (split.vector) vectors.put(split.vector); };
      await done;
    } finally { signal?.removeEventListener('abort', abort); }
  }
  async deleteChapter(chatId: string, chapterId: string): Promise<void> {
    const tx = (await this.open()).transaction(['chapters', 'embeddings'], 'readwrite'), done = transactionDone(tx);
    tx.objectStore('chapters').delete(chapterKey(chatId, chapterId));
    const vectors = tx.objectStore('embeddings'), keys = vectors.index('floorKey').getAllKeys(chapterFloorKey(chatId, chapterId));
    keys.onsuccess = () => { for (const key of keys.result) vectors.delete(key); };
    await done;
  }
  async deleteSpanEmbeddingsBefore(chatId: string, beforeFloorId: number): Promise<number> {
    const tx = (await this.open()).transaction('embeddings', 'readwrite'), done = transactionDone(tx);
    let count = 0;
    const request = tx.objectStore('embeddings').index('chatId').openCursor(chatId);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const row = cursor.value as EmbeddingRecord;
      if (row.kind === 'span' && row.floorId < beforeFloorId) { cursor.delete(); count++; }
      cursor.continue();
    };
    await done;
    return count;
  }
  async updateDeltaStatuses(updates: DeltaStatusUpdate[]): Promise<string[]> {
    if (!updates.length) return [];
    const tx = (await this.open()).transaction('deltas', 'readwrite');
    const done = transactionDone(tx), store = tx.objectStore('deltas'), updated: string[] = [];
    for (const update of updates) {
      const request = store.get(update.key);
      request.onsuccess = () => {
        const existing = request.result as FloorDelta | undefined;
        if (!existing || (update.expectedExtractedAt !== undefined && update.expectedExtractedAt !== existing.extractedAt)) return;
        if (update.expectedProseHash !== undefined && existing.proseHash !== update.expectedProseHash) return;
        if (update.expectedStatus !== undefined && existing.status !== update.expectedStatus) return;
        existing.status = update.status;
        if (update.invalidateProseHash) existing.proseHash = '';
        else if (update.proseHash !== undefined) existing.proseHash = update.proseHash;
        if (update.pairedUserProseHash !== undefined) existing.pairedUserProseHash = update.pairedUserProseHash;
        if (update.inputHash !== undefined) existing.inputHash = update.inputHash;
        if (update.errorMessage !== undefined) existing.errorMessage = update.errorMessage;
        store.put(existing); updated.push(update.key);
      };
    }
    await done;
    return updated;
  }
  async applyKeepAsIsTransaction(chatId: string, updates: DeltaStatusUpdate[], options: {
    allOrNothing: boolean;
    isCurrent: () => boolean;
    validateSnapshot?: (persistedDeltas: FloorDelta[]) => boolean;
    rebaseChapters: (persistedDeltas: FloorDelta[], chapters: ChapterSummaryNode[], accepted: DeltaStatusUpdate[]) => ChapterSummaryNode[];
  }): Promise<string[]> {
    if (!updates.length) return [];
    const tx = (await this.open()).transaction(['deltas', 'chapters'], 'readwrite');
    const done = transactionDone(tx), deltaStore = tx.objectStore('deltas'), chapterStore = tx.objectStore('chapters');
    const deltaRequest = deltaStore.index('chatId').getAll(chatId), chapterRequest = chapterStore.index('chatId').getAll(chatId);
    let persistedDeltas: FloorDelta[] | undefined, chapters: StoredChapter[] | undefined;
    const updated: string[] = [];
    const apply = () => {
      if (!persistedDeltas || !chapters || !options.isCurrent()) return;
      if (options.validateSnapshot && !options.validateSnapshot(persistedDeltas)) return;
      const byKey = new Map(persistedDeltas.map(delta => [delta.key, delta]));
      const accepted = updates.filter(update => {
        const existing = byKey.get(update.key);
        return existing && existing.proseHash !== '' && existing.inputHash !== '' && existing.status !== 'error' && existing.status !== 'pending'
          && (update.expectedExtractedAt === undefined || update.expectedExtractedAt === existing.extractedAt)
          && (update.expectedProseHash === undefined || update.expectedProseHash === existing.proseHash)
          && (update.expectedStatus === undefined || update.expectedStatus === existing.status);
      });
      if (!accepted.length || options.allOrNothing && accepted.length !== updates.length) return;
      const rebased = options.rebaseChapters(persistedDeltas, chapters.map(row => row.value), accepted);
      for (const update of accepted) {
        const existing = byKey.get(update.key)!;
        deltaStore.put({ ...existing, status: update.status,
          ...(update.proseHash !== undefined ? { proseHash: update.proseHash } : {}),
          ...(update.pairedUserProseHash !== undefined ? { pairedUserProseHash: update.pairedUserProseHash } : {}),
          ...(update.inputHash !== undefined ? { inputHash: update.inputHash } : {}),
        });
        updated.push(update.key);
      }
      // Only chapter metadata changes; its separately stored vector remains untouched.
      for (const chapter of rebased) chapterStore.put(splitChapter(chapter).row);
    };
    deltaRequest.onsuccess = () => { persistedDeltas = deltaRequest.result as FloorDelta[]; apply(); };
    chapterRequest.onsuccess = () => { chapters = chapterRequest.result as StoredChapter[]; apply(); };
    await done;
    return updated;
  }
  async saveDeltaIfAbsent(delta: FloorDelta): Promise<boolean> {
    const tx = (await this.open()).transaction('deltas', 'readwrite');
    const done = transactionDone(tx), store = tx.objectStore('deltas');
    let inserted = false;
    const req = store.get(delta.key);
    req.onsuccess = () => { if (!req.result) { store.put(splitEmbeddings(delta).delta); inserted = true; } };
    await done;
    return inserted;
  }
  async invalidateDeltasFromFloor(chatId: string, floorId: number, fallbackProseHashes?: ReadonlyMap<string, string>): Promise<string[]> {
    const tx = (await this.open()).transaction(['deltas', 'overrides'], 'readwrite');
    const done = transactionDone(tx), store = tx.objectStore('deltas'), updated: string[] = [];
    const overridesStore = tx.objectStore('overrides'), overridesRequest = overridesStore.get(chatId);
    overridesRequest.onsuccess = () => {
      const row = overridesRequest.result as { chatId: string; value: ManualGraphOverrides } | undefined;
      const overrides = row?.value;
      const deletedIds = new Set(overrides?.deletedEventIds), shiftedIds = new Set<string>();
      const originalHashes = new Map<string, string>();
      if (fallbackProseHashes) {
        for (const [key, hash] of fallbackProseHashes) {
          if (hash && Number(key.split(':')[0]) >= floorId) originalHashes.set(key, hash);
        }
      }
      const coveredEventIds = new Set<string>();
      for (const redaction of overrides?.deletedEventRedactions ?? []) {
        if (redaction.eventId && redaction.floorId !== undefined && redaction.floorId >= floorId) coveredEventIds.add(redaction.eventId);
      }
      const preInvalidationDeltas: FloorDelta[] = [];
      const req = store.index('chatId').openCursor(chatId);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          if (!overrides || !row) return;
          for (const key of Object.keys(overrides.floorTimeMarks ?? {})) {
            if (Number(key.split(':')[0]) >= floorId) delete overrides.floorTimeMarks![key];
          }
          if (overrides.deletedEventPaths) overrides.deletedEventPaths = overrides.deletedEventPaths.filter(key => Number(key.split(':')[0]) < floorId);
          for (const delta of preInvalidationDeltas) {
            if (delta.floorId < floorId) continue;
            for (const event of delta.upsertEvents) if (deletedIds.has(event.id)) shiftedIds.add(event.id);
          }
          for (const snapshot of Object.values(overrides.lockedSnapshots?.events ?? {})) {
            if (snapshot.floorId >= floorId && deletedIds.has(snapshot.id)) shiftedIds.add(snapshot.id);
          }
          for (const [id, patch] of Object.entries(overrides.eventPatches)) {
            if (patch.floorId !== undefined && patch.floorId >= floorId && deletedIds.has(id)) shiftedIds.add(id);
          }
          for (const id of deletedIds) {
            const resolved = resolveSourceEvent(id, preInvalidationDeltas, overrides);
            if (!resolved || resolved.event.floorId < floorId) continue;
            shiftedIds.add(id);
            if (coveredEventIds.has(id)) continue;
            const proseHash = originalHashes.get(`${resolved.event.floorId}:${resolved.event.swipeId}`) || resolved.proseHash;
            if (proseHash) {
              const { floorId: _floor, swipeId: _swipe, eventId: _eventId, ...unanchored } = buildEventRedaction(resolved.event, proseHash);
              (overrides.deletedEventRedactions ??= []).push(unanchored);
              coveredEventIds.add(id);
            }
          }
          if (overrides.deletedEventRedactions) overrides.deletedEventRedactions = overrides.deletedEventRedactions.flatMap(redaction => {
            if (redaction.floorId === undefined || redaction.floorId < floorId) return [redaction];
            if (redaction.eventId) shiftedIds.add(redaction.eventId);
            const proseHash = originalHashes.get(`${redaction.floorId}:${redaction.swipeId ?? 0}`) || redaction.proseHash;
            if (!proseHash) return [];
            const { floorId: _floor, swipeId: _swipe, eventId: _eventId, ...unanchored } = redaction;
            return [{ ...unanchored, proseHash }];
          });
          const removedDeletedIds = new Set<string>();
          overrides.deletedEventIds = overrides.deletedEventIds.filter(id => {
            const path = id.match(/^EV_(\d+)_(\d+)_/);
            const drop = shiftedIds.has(id) || !!(path && Number(path[1]) >= floorId);
            if (drop) removedDeletedIds.add(id);
            return !drop;
          });
          for (const id of removedDeletedIds) {
            if (overrides.lockedSnapshots?.events) delete overrides.lockedSnapshots.events[id];
            delete overrides.eventPatches[id];
          }
          overridesStore.put(row);
          return;
        }
        const existing = cursor.value as FloorDelta;
        preInvalidationDeltas.push({ ...existing });
        if (existing.floorId >= floorId) {
          const key = `${existing.floorId}:${existing.swipeId}`;
          if (existing.proseHash && !originalHashes.has(key)) originalHashes.set(key, existing.proseHash);
          existing.status = 'stale_edit';
          existing.proseHash = '';
          cursor.update(existing);
          updated.push(existing.key);
        }
        cursor.continue();
      };
    };
    await done;
    return updated;
  }
  saveDelta(delta: FloorDelta): Promise<void> { return this.saveDeltas([delta]); }
  async saveDeltas(deltas: FloorDelta[]): Promise<void> {
    if (!deltas.length) return;
    const tx = (await this.open()).transaction(['deltas', 'embeddings'], 'readwrite');
    const done = transactionDone(tx);
    const vectors = tx.objectStore('embeddings');
    for (const delta of new Map(deltas.map(delta => [delta.key, delta])).values()) {
      const split = splitEmbeddings(delta);
      const write = () => { for (const row of split.embeddings) vectors.put(row); };
      tx.objectStore('deltas').put(split.delta);
      const keys = vectors.index('floorKey').getAllKeys(embeddingFloorKey(delta));
      keys.onsuccess = () => { for (const key of keys.result) vectors.delete(key); write(); };
    }
    await done;
  }
  async getOverrides(chatId: string): Promise<ManualGraphOverrides> {
    const tx = (await this.open()).transaction('overrides', 'readonly');
    const row = await requestResult(tx.objectStore('overrides').get(chatId)) as { value: ManualGraphOverrides } | undefined;
    return row?.value ?? createEmptyManualOverrides();
  }
  saveOverrides(chatId: string, value: ManualGraphOverrides): Promise<void> { return this.put('overrides', { chatId, value }); }
  async updateOverrides(chatId: string, updater: (current: ManualGraphOverrides) => void): Promise<ManualGraphOverrides> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('overrides', 'readwrite'), store = tx.objectStore('overrides');
      let current: ManualGraphOverrides;
      tx.oncomplete = () => resolve(current);
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      const request = store.get(chatId);
      request.onsuccess = () => {
        current = (request.result as { value: ManualGraphOverrides } | undefined)?.value ?? createEmptyManualOverrides();
        try {
          updater(current);
          store.put({ chatId, value: current });
        } catch (error) { tx.abort(); reject(error); }
      };
    });
  }
  async saveRecall(snapshot: RecallSnapshot, signal?: AbortSignal, shouldAbort?: () => boolean): Promise<RecallSnapshot[]> {
    signal?.throwIfAborted();
    if (shouldAbort?.()) throw new DOMException('已取消', 'AbortError');
    const db = await this.open();
    signal?.throwIfAborted();
    if (shouldAbort?.()) throw new DOMException('已取消', 'AbortError');
    const tx = db.transaction('recalls', 'readwrite');
    const done = transactionDone(tx);
    const abort = () => { try { tx.abort(); } catch { /* Already committed. */ } };
    signal?.addEventListener('abort', abort);
    const evictedRows: RecallSnapshot[] = [];
    try {
      const store = tx.objectStore('recalls');
      store.put({ ...snapshot, seedScores: snapshot.seedScores.slice(0, 60) });
      const kept: RecallSnapshot[] = [];
      const cursorRequest = store.index('chatId').openCursor(snapshot.chatId);
      cursorRequest.onsuccess = () => {
        if (shouldAbort?.()) { abort(); return; }
        const cursor = cursorRequest.result;
        if (!cursor) return;
        const row = cursor.value as RecallSnapshot;
        if (kept.length < 3) {
          if (row.seedScores.length > 60) cursor.update({ ...row, seedScores: row.seedScores.slice(0, 60) });
          kept.push(row);
          kept.sort((a, b) => b.timestamp - a.timestamp);
        } else if (row.timestamp > kept[2].timestamp) {
          if (row.seedScores.length > 60) cursor.update({ ...row, seedScores: row.seedScores.slice(0, 60) });
          const evicted = kept.pop()!;
          store.delete(evicted.id);
          if (evicted.id !== snapshot.id) evictedRows.push(evicted);
          kept.push(row);
          kept.sort((a, b) => b.timestamp - a.timestamp);
        } else {
          if (row.id !== snapshot.id) evictedRows.push(row);
          cursor.delete();
        }
        cursor.continue();
      };
      await done;
      return evictedRows;
    } finally { signal?.removeEventListener('abort', abort); }
  }
  async rollbackRecall(id: string, restored: ReadonlyArray<RecallSnapshot> = []): Promise<void> {
    const tx = (await this.open()).transaction('recalls', 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore('recalls');
    store.delete(id);
    for (const row of restored) store.put(row);
    await done;
  }
  async getLatestRecall(chatId: string): Promise<RecallSnapshot | null> {
    return (await this.readAll<RecallSnapshot>('recalls', chatId)).sort((a, b) => b.timestamp - a.timestamp)[0] ?? null;
  }
  async exportJson(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<string> {
    const [deltas, manualOverrides, chapters] = await Promise.all([this.getDeltas(chatId, { includeEmbeddings: options?.includeEmbeddings === true }), this.getOverrides(chatId), this.getChapters(chatId, { includeEmbeddings: options?.includeEmbeddings === true })]);
    const { deletedEventPaths, deletedEventRedactions, ...exportOverrides } = manualOverrides;
    const exportNode = <T extends { embedding?: number[] }>(node: T) => {
      const { storyTime: _storyTime, ...clean } = node as T & { storyTime?: unknown };
      if (options?.includeEmbeddings) return clean;
      const { embedding: _embedding, ...value } = clean;
      return value;
    };
    const exportMap = <T extends { embedding?: number[] }>(nodes: Record<string, T>) => Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, exportNode(node)]));
    const bundle: GraphExportBundle = {
      version: 1, exportedAt: Date.now(), chatId,
      ...(chapters.length ? { chapters } : {}),
      deltas: deltas.map(delta => ({
        ...delta,
        ...(delta.errorMessage !== undefined ? { errorMessage: redactText(delta.errorMessage) } : {}),
        upsertEntities: delta.upsertEntities.map(exportNode),
        upsertEvents: delta.upsertEvents.map(exportNode),
        evidenceSpans: delta.evidenceSpans.map(exportNode),
      })),
      manualOverrides: {
        ...exportOverrides,
        ...(deletedEventPaths?.length ? { deletedEventPaths } : {}),
        ...(deletedEventRedactions?.length ? { deletedEventRedactions } : {}),
        entityPatches: exportMap(manualOverrides.entityPatches),
        eventPatches: exportMap(manualOverrides.eventPatches),
        ...(manualOverrides.lockedSnapshots ? { lockedSnapshots: {
          ...manualOverrides.lockedSnapshots,
          entities: exportMap(manualOverrides.lockedSnapshots.entities),
          events: exportMap(manualOverrides.lockedSnapshots.events),
        } } : {}),
      },
    };
    return JSON.stringify(bundle);
  }
  async importJson(json: string, targetChatId?: string): Promise<void> {
    const bundle = parseExportBundle(json);
    const overrides = bundle.manualOverrides;
    const stalePaths = new Set<string>();
    const staleEventIds = new Set<string>();
    const nonStaleDeltas: FloorDelta[] = [];
    for (const delta of bundle.deltas) {
      if (delta.proseHash === '') {
        stalePaths.add(`${delta.floorId}:${delta.swipeId}`);
        for (const event of delta.upsertEvents) staleEventIds.add(event.id);
      } else {
        nonStaleDeltas.push(delta);
      }
    }
    if (stalePaths.size) {
      const removedIds = new Set<string>();
      overrides.deletedEventIds = overrides.deletedEventIds.filter(id => {
        const match = id.match(/^EV_(\d+)_(\d+)_/);
        const snapshot = overrides.lockedSnapshots?.events?.[id];
        const patch = overrides.eventPatches[id];
        const stale = staleEventIds.has(id)
          || !!(match && stalePaths.has(`${match[1]}:${match[2]}`))
          || !!(snapshot && stalePaths.has(`${snapshot.floorId}:${snapshot.swipeId}`))
          || !!(patch?.floorId !== undefined && patch.swipeId !== undefined && stalePaths.has(`${patch.floorId}:${patch.swipeId}`));
        if (stale) removedIds.add(id);
        return !stale;
      });
      for (const id of removedIds) {
        if (overrides.lockedSnapshots?.events) delete overrides.lockedSnapshots.events[id];
        delete overrides.eventPatches[id];
      }
      if (overrides.deletedEventPaths) {
        overrides.deletedEventPaths = overrides.deletedEventPaths.filter(path => !stalePaths.has(path));
        if (!overrides.deletedEventPaths.length) delete overrides.deletedEventPaths;
      }
    }
    const coveredEventIds = new Set(overrides.deletedEventRedactions?.map(redaction => redaction.eventId).filter((id): id is string => !!id));
    for (const id of overrides.deletedEventIds) {
      if (coveredEventIds.has(id)) continue;
      const resolved = resolveSourceEvent(id, nonStaleDeltas, overrides);
      if (!resolved) continue;
      const rich = buildEventRedaction(resolved.event, resolved.proseHash);
      overrides.deletedEventPaths = [...new Set([...(overrides.deletedEventPaths ?? []), `${resolved.event.floorId}:${resolved.event.swipeId}`])];
      overrides.deletedEventRedactions ??= [];
      const richAtom = normalizeEventAtom(rich.atom ?? '');
      const matchesCoarse = (redaction: DeletedEventRedaction) =>
        !redaction.eventId && redaction.floorId === undefined && !!richAtom
        && normalizeEventAtom(redaction.atom ?? '') === richAtom
        && (!redaction.proseHash || redaction.proseHash === rich.proseHash);
      const existingIndex = overrides.deletedEventRedactions.findIndex(matchesCoarse);
      if (existingIndex >= 0) {
        overrides.deletedEventRedactions[existingIndex] = rich;
        overrides.deletedEventRedactions = overrides.deletedEventRedactions.filter((redaction, index) => index === existingIndex || !matchesCoarse(redaction));
      } else {
        overrides.deletedEventRedactions.push(rich);
      }
      coveredEventIds.add(id);
    }
    if (overrides.deletedEventRedactions) {
      overrides.deletedEventRedactions = overrides.deletedEventRedactions.flatMap(redaction => {
        if (redaction.proseHash !== '') return [redaction];
        if (redaction.floorId !== undefined) {
          const { proseHash: _empty, ...cleaned } = redaction;
          return [cleaned];
        }
        return [];
      });
      if (!overrides.deletedEventRedactions.length) delete overrides.deletedEventRedactions;
    }
    const chatId = targetChatId ?? bundle.chatId;
    const db = await this.open();
    const tx = db.transaction(['deltas', 'embeddings', 'overrides', 'recalls', 'chapters'], 'readwrite');
    const done = transactionDone(tx);
    let cleared = 0;
    for (const storeName of ['deltas', 'embeddings', 'recalls', 'chapters']) {
      const store = tx.objectStore(storeName);
      const cursor = store.index('chatId').openKeyCursor(chatId);
      cursor.onsuccess = () => {
        if (cursor.result) { store.delete(cursor.result.primaryKey); cursor.result.continue(); return; }
        if (++cleared !== 4) return;
        for (const chapter of bundle.chapters ?? []) {
          const split = splitChapter({ ...chapter, chatId });
          tx.objectStore('chapters').put(split.row);
          if (split.vector) tx.objectStore('embeddings').put(split.vector);
        }
        for (const imported of bundle.deltas) {
          const split = splitEmbeddings({ ...imported, chatId, key: `${chatId}::${imported.floorId}::${imported.swipeId}` });
          tx.objectStore('deltas').put(split.delta);
          for (const row of split.embeddings) tx.objectStore('embeddings').put(row);
        }
      };
    }
    tx.objectStore('overrides').put({ chatId, value: bundle.manualOverrides });
    await done;
  }
  async close(): Promise<void> { if (this.database) (await this.database).close(); this.database = undefined; }
}

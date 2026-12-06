import type { FloorDelta, GraphExportBundle, ManualGraphOverrides } from '../types/graph';
import { createEmptyManualOverrides } from '../types/graph';
import type { RecallSnapshot } from '../types/recall';
import { redactText } from './devLogger';

const requestResult = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const transactionDone = (transaction: IDBTransaction): Promise<void> => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
});

type Validator = (value: unknown) => boolean;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text: Validator = value => typeof value === 'string';
const finite: Validator = value => typeof value === 'number' && Number.isFinite(value);
const floor: Validator = value => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const bool: Validator = value => typeof value === 'boolean';
const strings: Validator = value => Array.isArray(value) && value.every(text);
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
const common = { id: text, locked: bool };
const entitySchema = { ...common, name: text, kind: oneOf('character', 'item', 'location', 'faction', 'concept'), aliases: strings, summary: text, firstFloor: floor, lastFloor: floor, embedding: vector };
const eventSchema = { ...common, floorId: floor, swipeId: floor, modality: oneOf('FACT', 'CLAIM', 'BELIEF', 'PLAN'), actorIds: strings, targetIds: strings, atom: text, causalNotes: text, sceneTag: text, storyTime: text, verbatimQuotes: strings, openLoop, mvuDiffNotes: strings, mvuDiscrepancy: text, salience: finite, embedding: vector };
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
  const deltaSchema = { nextTurnHooks, pairedUserProseHash: text, key: text, chatId: text, floorId: floor, swipeId: floor, inputHash: text, proseHash: text, mvuHash: text, extractedAt: finite, status: oneOf('ok', 'pending', 'error', 'stale_mvu', 'stale_edit'), errorMessage: text, upsertEntities: array, upsertEvents: array, upsertEdges: array, evidenceSpans: array, invalidateEdgeIds: array, resolveLoopIds: array };
  const seenKeys = new Set<string>();
  for (const value of bundle.deltas) {
    fields(value, deltaSchema, Object.keys(deltaSchema).filter(key => !['errorMessage', 'nextTurnHooks', 'pairedUserProseHash'].includes(key)), 'Delta');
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
  const merged: Validator = value => object(value) && Object.entries(value).every(([key, target]) => !['__proto__', 'constructor', 'prototype'].includes(key) && text(target));
  const snapshots: Validator = value => {
    const lockPath: Validator = value => Array.isArray(value) && value.every(path => {
      fields(path, { floorId: floor, swipeId: floor }, ['floorId', 'swipeId'], 'lockPath'); return true;
    }) && new Set(value.map(path => path.floorId)).size === value.length;
    const schema = { entities: records({ ...entitySchema, lockPath }), events: records({ ...eventSchema, lockPath }), edges: records({ ...edgeSchema, lockPath }) };
    fields(value, schema, Object.keys(schema), 'lockedSnapshots');
    for (const [group, nodeSchema] of Object.entries({ entities: entitySchema, events: eventSchema, edges: edgeSchema })) {
      for (const [id, node] of Object.entries((value as Record<string, Record<string, unknown>>)[group])) {
        const required = Object.keys(nodeSchema).filter(key => !['locked', 'embedding', 'causalNotes', 'sceneTag', 'storyTime', 'openLoop', 'mvuDiffNotes', 'mvuDiscrepancy', 'detail', 'invalidAtFloor'].includes(key));
        fields(node, { ...nodeSchema, lockPath }, required, `锁定快照 ${id}`);
        if ((node as { id: string; locked?: boolean }).id !== id || (node as { locked?: boolean }).locked !== true) throw new Error('备份锁定快照 ID 或锁定标识无效');
      }
    }
    return true;
  };
  const overridesSchema = { lockedSnapshots: snapshots, entityPatches: records(entitySchema), eventPatches: records(eventSchema), edgePatches: records(edgeSchema), deletedEntityIds: strings, deletedEventIds: strings, deletedEdgeIds: strings, mergedEntities: merged };
  fields(bundle.manualOverrides, overridesSchema, Object.keys(overridesSchema).filter(key => key !== 'lockedSnapshots'), 'manualOverrides');
  return bundle as unknown as GraphExportBundle;
}

export class GraphStorage {
  private database?: Promise<IDBDatabase>;
  constructor(private readonly name = 'memograph-v1', private readonly factory: IDBFactory = globalThis.indexedDB) {}
  private open(): Promise<IDBDatabase> {
    if (!this.database) this.database = new Promise((resolve, reject) => {
      if (!this.factory) { reject(new Error('当前环境不支持 IndexedDB')); return; }
      const request = this.factory.open(this.name, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('deltas', { keyPath: 'key' }).createIndex('chatId', 'chatId');
        db.createObjectStore('overrides', { keyPath: 'chatId' });
        db.createObjectStore('recalls', { keyPath: 'id' }).createIndex('chatId', 'chatId');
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
  getDeltas(chatId: string): Promise<FloorDelta[]> { return this.readAll('deltas', chatId); }
  saveDelta(delta: FloorDelta): Promise<void> { return this.put('deltas', delta); }
  async saveDeltas(deltas: FloorDelta[]): Promise<void> {
    if (!deltas.length) return;
    const tx = (await this.open()).transaction('deltas', 'readwrite');
    const done = transactionDone(tx);
    for (const delta of deltas) tx.objectStore('deltas').put(delta);
    await done;
  }
  async getOverrides(chatId: string): Promise<ManualGraphOverrides> {
    const tx = (await this.open()).transaction('overrides', 'readonly');
    const row = await requestResult(tx.objectStore('overrides').get(chatId)) as { value: ManualGraphOverrides } | undefined;
    return row?.value ?? createEmptyManualOverrides();
  }
  saveOverrides(chatId: string, value: ManualGraphOverrides): Promise<void> { return this.put('overrides', { chatId, value }); }
  async saveRecall(snapshot: RecallSnapshot, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    const tx = db.transaction('recalls', 'readwrite');
    const done = transactionDone(tx);
    const abort = () => { try { tx.abort(); } catch { /* Already committed. */ } };
    signal?.addEventListener('abort', abort);
    try {
      const store = tx.objectStore('recalls');
      store.put({ ...snapshot, seedScores: snapshot.seedScores.slice(0, 60) });
      const kept: Array<{ id: string; timestamp: number }> = [];
      const cursorRequest = store.index('chatId').openCursor(snapshot.chatId);
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        const row = cursor.value as RecallSnapshot;
        if (kept.length < 3) {
          if (row.seedScores.length > 60) cursor.update({ ...row, seedScores: row.seedScores.slice(0, 60) });
          kept.push({ id: row.id, timestamp: row.timestamp });
          kept.sort((a, b) => b.timestamp - a.timestamp);
        } else if (row.timestamp > kept[2].timestamp) {
          if (row.seedScores.length > 60) cursor.update({ ...row, seedScores: row.seedScores.slice(0, 60) });
          const evicted = kept.pop()!;
          store.delete(evicted.id);
          kept.push({ id: row.id, timestamp: row.timestamp });
          kept.sort((a, b) => b.timestamp - a.timestamp);
        } else {
          cursor.delete();
        }
        cursor.continue();
      };
      await done;
    } finally { signal?.removeEventListener('abort', abort); }
  }
  async getLatestRecall(chatId: string): Promise<RecallSnapshot | null> {
    return (await this.readAll<RecallSnapshot>('recalls', chatId)).sort((a, b) => b.timestamp - a.timestamp)[0] ?? null;
  }
  async exportJson(chatId: string, options?: { includeEmbeddings?: boolean }): Promise<string> {
    const [deltas, manualOverrides] = await Promise.all([this.getDeltas(chatId), this.getOverrides(chatId)]);
    const exportNode = <T extends { embedding?: number[] }>(node: T) => {
      if (options?.includeEmbeddings) return node;
      const { embedding: _embedding, ...value } = node;
      return value;
    };
    const exportMap = <T extends { embedding?: number[] }>(nodes: Record<string, T>) => Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, exportNode(node)]));
    const bundle: GraphExportBundle = {
      version: 1, exportedAt: Date.now(), chatId,
      deltas: deltas.map(delta => ({
        ...delta,
        ...(delta.errorMessage !== undefined ? { errorMessage: redactText(delta.errorMessage) } : {}),
        upsertEntities: delta.upsertEntities.map(exportNode),
        upsertEvents: delta.upsertEvents.map(exportNode),
        evidenceSpans: delta.evidenceSpans.map(exportNode),
      })),
      manualOverrides: {
        ...manualOverrides,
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
    const chatId = targetChatId ?? bundle.chatId;
    const db = await this.open();
    const tx = db.transaction(['deltas', 'overrides', 'recalls'], 'readwrite');
    const done = transactionDone(tx);
    for (const storeName of ['recalls']) {
      const store = tx.objectStore(storeName);
      const cursor = store.index('chatId').openKeyCursor(chatId);
      cursor.onsuccess = () => { if (cursor.result) { store.delete(cursor.result.primaryKey); cursor.result.continue(); } };
    }
    const store = tx.objectStore('deltas');
    const replacementCursor = store.index('chatId').openCursor(chatId);
    replacementCursor.onsuccess = () => {
      if (replacementCursor.result) { replacementCursor.result.delete(); replacementCursor.result.continue(); return; }
      for (const delta of bundle.deltas) store.put({ ...delta, chatId, key: `${chatId}::${delta.floorId}::${delta.swipeId}` });
    };
    tx.objectStore('overrides').put({ chatId, value: bundle.manualOverrides });
    await done;
  }
  async close(): Promise<void> { if (this.database) (await this.database).close(); this.database = undefined; }
}

import type { EntityNode, ProjectedGraph } from '../types/graph';
import type { DuplicateEntitySuggestion } from '../types/runtime';

/** Shared importance order for governance suggestions and season handovers. */
export function rankEntitiesByFrequency(graph: ProjectedGraph): EntityNode[] {
  const counts = new Map<string, number>();
  const mention = (ids: string[]) => {
    for (const id of new Set(ids)) counts.set(id, (counts.get(id) ?? 0) + 1);
  };
  for (const event of graph.events.values()) mention([...event.actorIds, ...event.targetIds]);
  for (const edge of graph.edges.values()) mention([edge.fromId, edge.toId]);
  return [...graph.entities.values()].sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0)
    || a.firstFloor - b.firstFloor || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const normalizeName = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');

const locationSubspaceUnit = /^(?:[一二三四五六七八九十百\d]+(?:号房|号楼|号院|楼|层|号|室|班|区|栋|座|单元)|卧室|客厅|走廊|书房|厨房|卫生间|洗手间|浴室|阳台|露台|玄关|餐厅|饭厅|阁楼|地下室|储藏室|杂物间|茶水间|休息室|活动室|会议室|办公室|教室|讲台|操场|礼堂|食堂|宿舍|房间|厢房|偏房|正厅|偏厅|大厅|前厅|后厅|中庭|庭院|后院|前院|院子|花园|天台|楼顶|屋顶|楼梯间?|楼道|过道|门厅|门口|大门|正门|后门|侧门|铁门|窗边|墙角|柜台|吧台|前台|后台|内室|外室|密室|暗室|地牢|牢房|帐篷|营帐|包厢|雅间|隔间|座位|工位|床边|[东西南北中前后左右](?:侧门厅|侧门口|侧门|侧|翼|厢|楼|院|门厅|门口|门|厅|角|区|段|端|头|边)?|上下|上侧|下侧)/;

function isLocationSubspacePair(shortName: string, longName: string): boolean {
  if (shortName.length < 2 || longName.length <= shortName.length || !longName.startsWith(shortName)) return false;
  let rest = longName.slice(shortName.length);
  let consumed = 0;
  while (rest) {
    const trimmed = rest.startsWith('的') ? rest.slice(1) : rest;
    const match = locationSubspaceUnit.exec(trimmed);
    if (!match) return false;
    consumed += 1;
    rest = trimmed.slice(match[0].length);
  }
  return consumed > 0;
}

function nameGrams(name: string) {
  const chars = Array.from(name), grams = new Map<string, number>();
  for (let i = 1; i < chars.length; i++) {
    const gram = chars[i - 1] + chars[i];
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return { grams: [...grams].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0), length: chars.length };
}

function unitVector(vector: ArrayLike<number> | undefined): Float32Array | undefined {
  if (!vector?.length) return;
  const length = vector.length;
  let norm = 0;
  for (let i = 0; i < length; i++) {
    const value = vector[i];
    if (!Number.isFinite(value)) return;
    norm += value * value;
  }
  if (!Number.isFinite(norm) || norm === 0) return;
  const scale = 1 / Math.sqrt(norm), normalized = new Float32Array(length);
  for (let i = 0; i < length; i++) normalized[i] = vector[i] * scale;
  return normalized;
}

function unitDot(left: Float32Array, right: Float32Array): number {
  let a = 0, b = 0, c = 0, d = 0, i = 0;
  const length = left.length;
  for (; i + 3 < length; i += 4) {
    a += left[i] * right[i]; b += left[i + 1] * right[i + 1];
    c += left[i + 2] * right[i + 2]; d += left[i + 3] * right[i + 3];
  }
  for (; i < length; i++) a += left[i] * right[i];
  return a + b + c + d;
}

export function findDuplicateEntitySuggestions(
  graph: ProjectedGraph,
  embeddings?: ReadonlyMap<string, ArrayLike<number>>,
  options?: { threshold?: number; maxSuggestions?: number; embeddingFingerprints?: ReadonlyMap<string, string> },
): DuplicateEntitySuggestion[] {
  const entities = rankEntitiesByFrequency(graph);
  const prepared = entities.map(entity => {
    const name = normalizeName(entity.name);
    return { name, names: new Set([name, ...entity.aliases.map(normalizeName)].filter(Boolean)), ...nameGrams(name),
      fingerprint: options?.embeddingFingerprints?.get(entity.id) ?? entity.embeddingMetadata?.modelFingerprint,
      vector: graph.invalidatedEmbeddingIds?.has(entity.id) ? undefined : unitVector(embeddings?.get(entity.id)) };
  });
  const suggestions: DuplicateEntitySuggestion[] = [];
  for (let i = 0; i < entities.length; i++) for (let j = i + 1; j < entities.length; j++) {
    const target = entities[i], source = entities[j];
    if (target.kind !== source.kind) continue;
    let score = 0, reason = '';
    const a = prepared[i], b = prepared[j];
    for (const name of a.names) if (b.names.has(name)) { score = 0.96; reason = '名称或别名重合'; break; }
    const short = a.length <= b.length ? a : b, long = a.length <= b.length ? b : a;
    if (!score && target.kind === 'location' && isLocationSubspacePair(short.name, long.name)) continue;
    if (short.length >= 2 && long.name.includes(short.name)) {
      const containment = 0.82 + 0.1 * short.length / long.length;
      if (containment > score) { score = containment; reason = '名称包含关系'; }
    }
    let overlap = 0, left = 0, right = 0;
    while (left < a.grams.length && right < b.grams.length) {
      const ag = a.grams[left], bg = b.grams[right];
      if (ag[0] === bg[0]) { overlap += Math.min(ag[1], bg[1]); left++; right++; }
      else if (ag[0] < bg[0]) left++;
      else right++;
    }
    const dice = a.length >= 2 && b.length >= 2 ? 2 * overlap / (a.length + b.length - 2) : 0;
    if (dice >= 0.65 && dice > score) { score = dice; reason = '名称高度相近'; }
    const av = a.vector, bv = b.vector;
    if (av && bv && av.length === bv.length && a.fingerprint === b.fingerprint) {
      const cosine = Math.min(1, unitDot(av, bv));
      if (cosine >= 0.85 && cosine > score) { score = cosine; reason = '向量语义高度相似'; }
    }
    if (reason && score >= (options?.threshold ?? 0.72)) suggestions.push({ sourceId: source.id, targetId: target.id, kind: target.kind, score, reason });
  }
  return suggestions.sort((a, b) => b.score - a.score).slice(0, Math.max(0, options?.maxSuggestions ?? 30));
}

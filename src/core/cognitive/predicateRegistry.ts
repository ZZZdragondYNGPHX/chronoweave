import type { EntityId, PropValue } from '../../types/cognitive';
import { normalizeForIndex } from '../tokenizer';

export interface PredicateSpec {
  readonly predicate: string;
  readonly cardinality: 'single' | 'multi';
  readonly supersedesOnChange: boolean;
  readonly detectSamePositionConflict: boolean;
  readonly defaultExposure: 'public' | 'private';
}

const specs = new Map<string, PredicateSpec>();
const aliases = new Map<string, string>();
function register(predicate: string, single: boolean, labels: string[]) {
  specs.set(predicate, Object.freeze({
    predicate, cardinality: single ? 'single' : 'multi',
    supersedesOnChange: single, detectSamePositionConflict: single,
    defaultExposure: predicate === 'intent_conceal' ? 'private' : 'public',
  }));
  for (const label of [predicate, ...labels]) aliases.set(label, predicate);
}

register('holder', true, ['归属', '持有', '属于', '持有者', '所有者', 'owner', 'belongs_to', '保管', '保管者', '拥有', '拥有者', '持有人', 'holds', 'owned_by']);
register('location', true, ['位于', '当前位置', '所在', '所在地', '位置', 'located_at', '身处', '当前所在']);
register('life', true, ['生死', '存活', '死亡', 'alive', 'dead', '已死', '生命状态', '活着']);
register('faction', true, ['阵营', '立场', '隶属', 'allegiance', '当前阵营']);
register('health', true, ['健康', '伤势', '健康状况', 'injury', '健康状态', '伤病']);
register('same_identity', false, ['同一身份', '真实身份', '马甲', 'identity']);
register('intent_conceal', false, ['隐瞒', 'conceal', 'conceals']);
register('event', false, ['事件']);
register('trait', false, ['特征', '特质']);
register('relation', false, ['关系']);
register('covenant_signal', false, ['默契信号']);
register('covenant_meaning', false, ['默契含义']);
register('covenant_pact', false, ['默契约定']);
register('commitment', false, ['承诺']);

export function normalizePredicateLabel(raw: string): string {
  const label = normalizeForIndex(raw.normalize('NFKC').split(/[:(]/)[0].trim()).replace(/[ -]+/g, '_');
  return aliases.get(label) ?? 'relation';
}

export function predicateScope(raw: string): string {
  return raw.normalize('NFKC').match(/(?:scope|范围)\s*[=:]\s*([^;)]+)/i)?.[1]?.trim() || 'default';
}

export function statePredicate(label: string, fromKind?: string, toKind?: string) {
  const predicate = normalizePredicateLabel(label);
  if (predicate !== 'holder' || fromKind === 'item') return { predicate, reverse: false };
  return toKind === 'item' ? { predicate, reverse: true } : { predicate: 'relation', reverse: false };
}

export function getPredicateSpec(predicate: string): PredicateSpec {
  return specs.get(normalizePredicateLabel(predicate))!;
}

export function propValuesEqual(a: PropValue, b: PropValue, resolveEntity: (id: EntityId) => EntityId = id => id): boolean {
  if (a.kind === 'entity') return b.kind === 'entity' && resolveEntity(a.id) === resolveEntity(b.id);
  return a.kind === b.kind && a.value === b.value;
}

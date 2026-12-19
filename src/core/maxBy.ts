// 大图的节点数可能超过引擎允许的函数参数个数。
export function maxBy<T>(items: Iterable<T>, value: (item: T) => number, initial = -Infinity): number {
  let result = initial;
  for (const item of items) result = Math.max(result, value(item));
  return result;
}

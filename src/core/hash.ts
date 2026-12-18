/** JSON semantics with recursively sorted object keys; array order remains significant. */
export function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.keys(item).sort().filter(key => (item as Record<string, unknown>)[key] !== undefined)
        .map(key => [key, normalize((item as Record<string, unknown>)[key])]));
    }
    return item;
  };
  return JSON.stringify(normalize(value)) ?? 'null';
}

/** FNV-1a over UTF-8, independent of browser crypto availability. Not a security hash. */
export function hashText(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, '0');
}
function mix64(value: bigint): bigint {
  value = BigInt.asUintN(64, (value ^ (value >> 30n)) * 0xbf58476d1ce4e5b9n);
  value = BigInt.asUintN(64, (value ^ (value >> 27n)) * 0x94d049bb133111ebn);
  return BigInt.asUintN(64, value ^ (value >> 31n));
}
/** Deterministic 96-bit (24 lowercase hex) synchronous hash for storage filenames. */
export function hashChatId(chatId: string): string {
  const bytes = new TextEncoder().encode(chatId);
  let h1 = 0xcbf29ce484222325n;
  let h2 = BigInt.asUintN(64, 0x84222325cbf29ce4n ^ BigInt(bytes.length));
  for (const byte of bytes) {
    const b = BigInt(byte);
    h1 = BigInt.asUintN(64, (h1 ^ b) * 0x100000001b3n);
    h2 = BigInt.asUintN(64, (h2 ^ b) * 0x100000001b3n);
  }
  return mix64(h1).toString(16).padStart(16, '0') + mix64(h2).toString(16).padStart(16, '0').slice(0, 8);
}
export const hashJson = (value: unknown): string => hashText(canonicalJson(value));
// 保持默认分支的既有指纹。同文 Swipe 也有独立的配对证据，不能复用另一分支的抽取。
export const hashPairedUser = (speaker: string, prose: string, swipeId = 0): string =>
  hashJson(swipeId === 0 ? [speaker, prose] : [speaker, prose, swipeId]);
export const hashInput = (prose: string, mvu: unknown, pairedUserHash?: string): string => hashJson(pairedUserHash === undefined ? [prose, mvu ?? null] : [prose, mvu ?? null, pairedUserHash]);

// 按 Unicode 字符计算带状编辑距离，最多检查主对角线两侧各 15 格。
export function isMinorProseEdit(original: string, current: string): boolean {
  const normalize = (text: string) => Array.from(text.replace(/[\s\p{P}]/gu, ''));
  const a = normalize(original), b = normalize(current);
  const limit = Math.min(15, Math.floor(a.length / 10));
  if (Math.abs(a.length - b.length) > limit) return false;
  let start = 0, n = a.length, m = b.length;
  while (start < Math.min(n, m) && a[start] === b[start]) start++;
  while (n > start && m > start && a[n - 1] === b[m - 1]) { n--; m--; }
  if (start === n || start === m) return Math.max(n, m) - start <= limit;
  if (!limit) return false;
  let prev = new Int32Array(m + 1), next = new Int32Array(m + 1);
  for (let j = start; j <= m; j++) prev[j] = j - start;
  for (let i = start + 1; i <= n; i++) {
    const left = Math.max(start + 1, i - limit), right = Math.min(m, i + limit);
    next[left - 1] = i - start;
    let best = limit + 1;
    for (let j = left; j <= right; j++) {
      next[j] = Math.min(prev[j] + 1, next[j - 1] + 1, prev[j - 1] + Number(a[i - 1] !== b[j - 1]));
      best = Math.min(best, next[j]);
    }
    if (best > limit) return false;
    if (right < m) next[right + 1] = limit + 1;
    [prev, next] = [next, prev];
  }
  return prev[m] <= limit;
}

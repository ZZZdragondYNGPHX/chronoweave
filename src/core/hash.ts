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
export const hashJson = (value: unknown): string => hashText(canonicalJson(value));
export const hashPairedUser = (speaker: string, prose: string): string => hashJson([speaker, prose]);
export const hashInput = (prose: string, mvu: unknown, pairedUserHash?: string): string => hashJson(pairedUserHash === undefined ? [prose, mvu ?? null] : [prose, mvu ?? null, pairedUserHash]);

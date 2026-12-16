const HAN_STOP_WORDS = new Set(Array.from('的了是在我你他她它们这那有和与也就都而及着把被让给从向到一不个之其只很更最又再还要会能可没无吗呢吧啊呀哦'));
export function tokenize(text: string): string[] {
  const result: string[] = [];
  for (const match of text.toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z0-9_]+/gu)) {
    const word = match[0];
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      result.push(...chars.filter(char => !HAN_STOP_WORDS.has(char)));
      for (let i = 0; i < chars.length - 1; i++) result.push(chars[i] + chars[i + 1]);
    } else result.push(word);
  }
  return result;
}
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, aa = 0, bb = 0;
  for (let index = 0; index < a.length; index++) { dot += a[index] * b[index]; aa += a[index] ** 2; bb += b[index] ** 2; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

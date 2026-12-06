export interface SearchDocument { id: string; text: string; names?: string[] }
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
export class BM25Index {
  private readonly rows: Array<{ document: SearchDocument; frequencies: Map<string, number>; length: number }>;
  private readonly documentFrequency = new Map<string, number>();
  private readonly averageLength: number;
  constructor(documents: SearchDocument[]) {
    this.rows = documents.map(document => {
      const tokens = tokenize(document.text);
      const frequencies = new Map<string, number>();
      for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
      for (const token of frequencies.keys()) this.documentFrequency.set(token, (this.documentFrequency.get(token) ?? 0) + 1);
      return { document, frequencies, length: tokens.length };
    });
    this.averageLength = this.rows.reduce((sum, row) => sum + row.length, 0) / (this.rows.length || 1) || 1;
  }
  search(query: string): Map<string, number> {
    const tokens = [...new Set(tokenize(query))];
    const scores = new Map<string, number>();
    for (const row of this.rows) {
      let score = 0;
      for (const token of tokens) {
        const frequency = row.frequencies.get(token) ?? 0;
        const df = this.documentFrequency.get(token) ?? 0;
        const idf = Math.log(1 + (this.rows.length - df + 0.5) / (df + 0.5));
        score += idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * row.length / this.averageLength));
      }
      for (const name of new Set(row.document.names ?? [])) if (name && query.toLowerCase().includes(name.toLowerCase())) score += 5 + Math.min(5, Array.from(name).length);
      scores.set(row.document.id, score);
    }
    return scores;
  }
}
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, aa = 0, bb = 0;
  for (let index = 0; index < a.length; index++) { dot += a[index] * b[index]; aa += a[index] ** 2; bb += b[index] ** 2; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

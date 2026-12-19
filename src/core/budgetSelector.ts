import type { WireBudgetDiagnostics } from '../types/recall';

export type WireChannel = 'bridge' | 'graph' | 'quote';
export const WIRE_SECTIONS = ['@ENT', '@ARCS', '@BRIDGE', '@STATE_EVO', '@RECALLED_CHAIN', '@EPISTEMIC', '@OPEN_LOOPS', '@VERBATIM'] as const;
export type WireSection = typeof WIRE_SECTIONS[number];
export interface WireRecord {
  key: string;
  section: WireSection;
  text: string;
  channel: WireChannel;
  id?: string;
  type?: 'entity' | 'event' | 'edge' | 'chapter';
  sortFloor?: number;
  sortSequence?: number;
}
export const wireChannelOf = (section: WireSection): WireChannel =>
  section === '@BRIDGE' ? 'bridge' : section === '@VERBATIM' ? 'quote' : 'graph';

/** Integer form of estimateTokens: preserves section-level ceil, including odd Han counts. */
export function tokenHalfUnits(text: string): number {
  let units = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    units += code <= 0x7f ? 2 : /\p{Script=Han}/u.test(char) ? 3 : 4;
  }
  return units;
}

interface SectionDelta { count: number; halfUnits: number }
export interface WireBudgetTrial {
  additions: WireRecord[];
  removals: WireRecord[];
  sections: Map<WireSection, SectionDelta>;
  channelDelta: Record<WireChannel, number>;
  deltaTokens: number;
  total: number;
  headerUsed: number;
}

/** O(group) trial/commit; never copies selected records or serializes their text. */
export class IncrementalWireBudget {
  readonly records = new Map<string, WireRecord>();
  readonly usage = { bridge: 0, graph: 0, quote: 0 };
  private readonly sections = new Map<WireSection, SectionDelta>();
  private readonly rowUnits = new WeakMap<WireRecord, number>();
  private readonly headingUnits = new Map(WIRE_SECTIONS.map(section => [section, tokenHalfUnits(`${section}\n`)]));
  readonly headerTokens: number;
  total = 0;

  constructor(header: string) {
    this.headerTokens = Math.ceil(tokenHalfUnits(header) / 2);
  }

  prepare(lines: readonly WireRecord[]): void {
    for (const line of lines) if (!this.rowUnits.has(line)) this.rowUnits.set(line, tokenHalfUnits(line.text) + 2);
  }

  preview(lines: readonly WireRecord[], removeKeys: readonly string[] = []): WireBudgetTrial {
    this.prepare(lines);
    const sections = new Map<WireSection, SectionDelta>();
    const additions: WireRecord[] = [];
    const removals: WireRecord[] = [];
    const removed = new Set(removeKeys);
    const added = new Set<string>();
    const adjust = (line: WireRecord, sign: number) => {
      let delta = sections.get(line.section);
      if (!delta) { delta = { count: 0, halfUnits: 0 }; sections.set(line.section, delta); }
      delta.count += sign;
      delta.halfUnits += sign * this.rowUnits.get(line)!;
    };
    for (const key of removed) {
      const line = this.records.get(key);
      if (line) { removals.push(line); adjust(line, -1); }
    }
    for (const line of lines) {
      if (added.has(line.key) || (this.records.has(line.key) && !removed.has(line.key))) continue;
      added.add(line.key); additions.push(line); adjust(line, 1);
    }
    const channelDelta = { bridge: 0, graph: 0, quote: 0 };
    for (const [section, delta] of sections) {
      const before = this.sections.get(section) ?? { count: 0, halfUnits: 0 };
      const heading = this.headingUnits.get(section)!;
      const oldTokens = before.count ? Math.ceil((heading + before.halfUnits) / 2) : 0;
      const newTokens = before.count + delta.count ? Math.ceil((heading + before.halfUnits + delta.halfUnits) / 2) : 0;
      channelDelta[wireChannelOf(section)] += newTokens - oldTokens;
    }
    const headerUsed = this.records.size + additions.length - removals.length ? this.headerTokens : 0;
    const deltaTokens = channelDelta.bridge + channelDelta.graph + channelDelta.quote
      + headerUsed - (this.records.size ? this.headerTokens : 0);
    return { additions, removals, sections, channelDelta, deltaTokens, total: this.total + deltaTokens, headerUsed };
  }

  commit(trial: WireBudgetTrial): void {
    for (const line of trial.removals) this.records.delete(line.key);
    for (const line of trial.additions) this.records.set(line.key, line);
    for (const [section, delta] of trial.sections) {
      const before = this.sections.get(section) ?? { count: 0, halfUnits: 0 };
      this.sections.set(section, { count: before.count + delta.count, halfUnits: before.halfUnits + delta.halfUnits });
    }
    for (const channel of ['bridge', 'graph', 'quote'] as const) this.usage[channel] += trial.channelDelta[channel];
    this.total = trial.total;
  }
}

export interface BudgetClosureCandidate {
  id: string;
  channel: WireChannel;
  /** Complete transitive dependency closure, deduplicated by line key by the meter. */
  lines: readonly WireRecord[];
  relevance: number;
  coverage?: readonly string[];
  dependencySupport?: readonly string[];
  redundancy?: readonly string[];
  /** Larger values win before utility: current state/knowledge=3, core=2, bridge=1. */
  protectedPriority?: number;
  protectedIds?: readonly string[];
  /** Actual protected rows, rather than merely a dependency contained in the group. */
  requiredKeys?: readonly string[];
  replaces?: readonly string[];
  supersededBy?: readonly string[];
  /** Dynamic chapter/atom overlap penalty; measured on actual selected rows. */
  hierarchyPenalty?: (records: ReadonlyMap<string, WireRecord>) => number;
}

export interface BudgetObjectiveWeights { coverage: number; dependencySupport: number; redundancy: number }
export const DEFAULT_BUDGET_OBJECTIVE: BudgetObjectiveWeights = { coverage: 0.12, dependencySupport: 0.04, redundancy: 0.18 };

/** The same set objective used in the small-graph exhaustive reference tests. */
export function budgetObjective(candidates: readonly BudgetClosureCandidate[], weights = DEFAULT_BUDGET_OBJECTIVE): number {
  const coverage = new Set<string>(), support = new Set<string>(), redundancy = new Set<string>();
  let value = 0;
  for (const candidate of candidates) {
    value += candidate.relevance;
    for (const key of candidate.coverage ?? []) coverage.add(key);
    for (const key of candidate.dependencySupport ?? []) support.add(key);
    for (const key of candidate.redundancy ?? []) {
      if (redundancy.has(key)) value -= weights.redundancy;
      redundancy.add(key);
    }
  }
  return value + weights.coverage * coverage.size + weights.dependencySupport * support.size;
}

export function selectBudgetedClosure(input: {
  meter: IncrementalWireBudget;
  candidates: readonly BudgetClosureCandidate[];
  totalBudget: number;
  limits: Readonly<Record<WireChannel, number>>;
  weights?: BudgetObjectiveWeights;
}): { selectedCandidateIds: string[]; diagnostics: WireBudgetDiagnostics } {
  const { meter, candidates, totalBudget, limits } = input;
  const weights = input.weights ?? DEFAULT_BUDGET_OBJECTIVE;
  const coverage = new Set<string>(), support = new Set<string>(), redundancy = new Set<string>();
  const chosen = new Set<BudgetClosureCandidate>();
  const selectedCandidateIds: string[] = [];
  const consumed = { bridge: 0, graph: 0, quote: 0 };
  for (const candidate of candidates) meter.prepare(candidate.lines);
  const gain = (candidate: BudgetClosureCandidate) => {
    if (candidate.supersededBy?.some(key => meter.records.has(key))) return 0;
    // A noise candidate cannot manufacture relevance through coverage alone.
    if (!(candidate.relevance > 0)) return candidate.relevance;
    let value = candidate.relevance - (candidate.hierarchyPenalty?.(meter.records) ?? 0);
    for (const key of candidate.coverage ?? []) if (!coverage.has(key)) value += weights.coverage;
    for (const key of candidate.dependencySupport ?? []) if (!support.has(key)) value += weights.dependencySupport;
    for (const key of candidate.redundancy ?? []) if (redundancy.has(key)) value -= weights.redundancy;
    return value;
  };
  const accept = (candidate: BudgetClosureCandidate, trial: WireBudgetTrial) => {
    const headerDelta = trial.headerUsed - (meter.records.size ? meter.headerTokens : 0);
    consumed[candidate.channel] += trial.deltaTokens - headerDelta;
    meter.commit(trial);
    chosen.add(candidate); selectedCandidateIds.push(candidate.id);
    for (const key of candidate.coverage ?? []) coverage.add(key);
    for (const key of candidate.dependencySupport ?? []) support.add(key);
    for (const key of candidate.redundancy ?? []) redundancy.add(key);
  };
  // Protected closure admission is atomic and deterministic, independent of channel quotas.
  const protectedCandidates = candidates.filter(candidate => (candidate.protectedPriority ?? 0) > 0)
    .sort((a, b) => b.protectedPriority! - a.protectedPriority!
      || b.relevance - a.relevance || a.id.localeCompare(b.id));
  const hierarchySkipped = new Set<BudgetClosureCandidate>();
  for (const candidate of protectedCandidates) {
    // Allow overview-preferred chapters to yield when their covered events are already admitted
    // (preserving hard protection on priority-3 state/epistemic edges and protected events).
    if (candidate.protectedPriority! < 3 && candidate.hierarchyPenalty && candidate.hierarchyPenalty(meter.records) > candidate.relevance) {
      hierarchySkipped.add(candidate);
      continue;
    }
    const trial = meter.preview(candidate.lines, candidate.replaces);
    if (trial.total <= totalBudget) accept(candidate, trial);
  }
  const QUOTE_REFERENCE_TOKENS = 48;
  const select = (pooled: boolean) => {
    for (;;) {
      let maxDeferredQuoteGain = 0;
      if (!pooled) {
        for (const candidate of candidates) {
          if (candidate.channel !== 'quote' || chosen.has(candidate) || (candidate.protectedPriority ?? 0) > 0) continue;
          const marginalGain = gain(candidate);
          if (!(marginalGain > 0)) continue;
          const trial = meter.preview(candidate.lines, candidate.replaces);
          if (trial.total > totalBudget) continue;
          const headerDelta = trial.headerUsed - (meter.records.size ? meter.headerTokens : 0);
          if (consumed.quote + trial.deltaTokens - headerDelta > limits.quote && marginalGain > maxDeferredQuoteGain) {
            maxDeferredQuoteGain = marginalGain;
          }
        }
      }
      let best: { candidate: BudgetClosureCandidate; trial: WireBudgetTrial; ratio: number; gain: number } | undefined;
      for (const candidate of candidates) {
        if (chosen.has(candidate) || (candidate.protectedPriority ?? 0) > 0) continue;
        const marginalGain = gain(candidate);
        if (!(marginalGain > 0)) continue;
        if (!pooled && candidate.channel === 'quote' && marginalGain < maxDeferredQuoteGain) continue;
        const trial = meter.preview(candidate.lines, candidate.replaces);
        if (trial.total > totalBudget) continue;
        const headerDelta = trial.headerUsed - (meter.records.size ? meter.headerTokens : 0);
        if (!pooled && consumed[candidate.channel] + trial.deltaTokens - headerDelta > limits[candidate.channel]) continue;
        const effectiveCost = candidate.channel === 'quote' ? QUOTE_REFERENCE_TOKENS : trial.deltaTokens;
        const ratio = trial.deltaTokens <= 0 ? Infinity : marginalGain / effectiveCost;
        if (!best || ratio > best.ratio
          || (ratio === best.ratio && (marginalGain > best.gain
            || (marginalGain === best.gain && trial.deltaTokens < best.trial.deltaTokens)))) {
          best = { candidate, trial, ratio, gain: marginalGain };
        }
      }
      if (!best) break;
      accept(best.candidate, best.trial);
    }
  };
  select(false);
  select(true);
  const trimmed = candidates.filter(candidate => !chosen.has(candidate)
    && !(candidate.requiredKeys ?? candidate.lines.map(line => line.key)).every(key => meter.records.has(key)));
  const protectedTrimmedIds = [...new Set(protectedCandidates.flatMap(candidate =>
    hierarchySkipped.has(candidate)
      || (candidate.requiredKeys ?? candidate.lines.map(line => line.key)).every(key => meter.records.has(key))
      ? [] : candidate.protectedIds ?? [candidate.id]))];
  const budgetLimited = trimmed.some(candidate => gain(candidate) > 0 && meter.preview(candidate.lines, candidate.replaces).total > totalBudget);
  return { selectedCandidateIds, diagnostics: {
    trimmedCount: trimmed.length, protectedTrimmedIds,
    reason: protectedTrimmedIds.length ? 'protected_over_budget' : budgetLimited ? 'budget_limit'
      : trimmed.length ? 'non_positive_gain' : 'within_budget',
  } };
}

import { describe, expect, it } from 'vitest';
import { createEmptyManualOverrides, type EntityNode, type EventNode, type GraphEdge, type ProjectedGraph } from '../src/types/graph';
import { createDefaultSettings } from '../src/types/settings';
import { computeTruncationPlan } from '../src/st/truncator';
import { prepareRecallCandidates, recall, selectRerankCandidates } from '../src/core/recall';
import { encodeWire, estimateTokens } from '../src/core/wireEncoder';
import { BM25Index, tokenize } from '../src/core/bm25';
import { buildAdjacency, personalizedPageRank } from '../src/core/ppr';
const entity = (id: string, name: string): EntityNode => ({ id, name, kind: 'character', aliases: id === 'drawer' ? ['斗柜'] : [], summary: name, firstFloor: 0, lastFloor: 1 });
const event = (id: string, floorId: number, atom: string, actorIds: string[], targetIds: string[], embedding = [0, 1]): EventNode => ({ id, floorId, swipeId: 0, modality: 'FACT', atom, actorIds, targetIds, salience: 0.8, verbatimQuotes: [], embedding });
function scenario(): ProjectedGraph {
  const entities = [entity('lin', '林'), entity('chen', '陈'), entity('key', '钥匙'), entity('drawer', '书房抽屉')];
  const events = [event('handoff', 0, '林将铜钥匙交给顾。', ['lin'], ['key']), event('hide', 1, '顾把它藏入书房抽屉。', ['lin'], ['key', 'drawer'], [1, 0]), event('bridge', 5, '陈刚从门外回来。', ['chen'], []), event('active', 7, '当前窗口秘密不应重复', ['chen'], ['drawer'], [1, 0])];
  events[1].verbatimQuotes = ['“别告诉陈，钥匙在第二格。”'];
  const edge = (id: string, kind: GraphEdge['kind'], fromId: string, toId: string, sourceFloor = 1): GraphEdge => ({ id, kind, fromId, toId, sourceFloor, sourceSwipeId: 0, validFromFloor: sourceFloor, weight: 1, label: id });
  const edges = [edge('causal', 'ENABLES', 'handoff', 'hide'), edge('unknown', 'UNAWARE_OF', 'chen', 'hide'), { ...edge('old-state', 'STATE', 'key', 'lin', 0), invalidAtFloor: 1 }, edge('new-state', 'STATE', 'key', 'drawer'), edge('active-edge', 'CONCEALS', 'chen', 'active', 7)];
  return { chatId: 'chat', activeFloorSwipes: events.map(e => ({ floorId: e.floorId, swipeId: 0 })), entities: new Map(entities.map(e => [e.id, e])), events: new Map(events.map(e => [e.id, e])), edges: new Map(edges.map(e => [e.id, e])), spans: new Map([['span-hide', { id: 'span-hide', floorId: 1, swipeId: 0, role: 'assistant', speaker: '顾', text: '原文锚点：顾悄悄把钥匙放进第二格。', entityIds: ['key', 'drawer'], eventIds: ['hide'], embedding: [1, 0] }]]), floorDeltaStatus: new Map(), manualOverrides: createEmptyManualOverrides() };
}
const settings = createDefaultSettings(); settings.truncation.keepRecentFloors = 2; settings.truncation.alwaysKeepFloor0 = false; settings.budget.bridgeMaxFloors = 1;
const plan = computeTruncationPlan(Array.from({ length: 8 }, () => ({})), settings);
describe('hybrid recall and wire', () => {
  it('recalls two-hop causes, epistemic gaps, state evolution, quotes and continuous bridge', () => {
    const snapshot = recall(scenario(), { queryText: '询问书房抽屉', recentTexts: [], queryEmbedding: [1, 0], truncationPlan: plan, budget: settings.budget });
    expect(snapshot.usedEmbedding).toBe(true);
    expect(snapshot.activatedEventIds).toEqual(expect.arrayContaining(['handoff', 'hide', 'bridge']));
    expect(snapshot.activatedEdgeIds).toEqual(expect.arrayContaining(['causal', 'unknown', 'old-state', 'new-state']));
    expect(snapshot.bridgeEventIds).toEqual(['bridge']);
    expect(snapshot.wireText).toContain('别告诉陈');
    expect(snapshot.wireText).toContain('@EPISTEMIC');
    expect(snapshot.wireText).toContain('@STATE_EVO');
    expect(snapshot.wireText).toContain('[f0,f1)');
    expect(snapshot.wireText).not.toContain('当前窗口秘密');
    expect(snapshot.activatedEventIds).not.toContain('active');
    expect(snapshot.activatedEdgeIds).not.toContain('active-edge');
    expect(snapshot.seedScores.find(score => score.nodeId === 'hide')!.vectorScore).toBe(1);
    expect(snapshot.highlightedPaths.find(path => path.edgeId === 'causal')).toBeTruthy();
  });
  it('never exceeds budgets including tiny limits, and reclaims unused channel capacity', () => {
    for (const budget of [0, 1, 20, 80, 120, 200, 400, 800, 3200]) {
      const snapshot = recall(scenario(), { queryText: '书房抽屉', recentTexts: [], truncationPlan: plan, budget: { ...settings.budget, totalTokens: budget } });
      expect(snapshot.tokenUsage.totalUsed).toBeLessThanOrEqual(budget);
      expect(estimateTokens(snapshot.wireText)).toBeLessThanOrEqual(snapshot.tokenUsage.totalUsed);
      const { bridgeUsed, graphUsed, quoteUsed, headerUsed } = snapshot.tokenUsage;
      expect(snapshot.tokenUsage.totalUsed).toBe(bridgeUsed + graphUsed + quoteUsed + headerUsed);
    }
    const graph = scenario();
    const output = encodeWire({ sentFloorIds: [], truncatedFloorIds: [0], entities: [...graph.entities.values()], bridgeEvents: [], recalledEvents: [graph.events.get('handoff')!], edges: [], verbatimQuotes: [], budget: { totalTokens: 500, bridgeRatio: 1, graphRatio: 0, quoteRatio: 0 } });
    expect(output.includedRecalledEventIds).toContain('handoff');
    expect(output.tokenUsage.graphUsed).toBeGreaterThan(0);
  });
  it.each(['UNAWARE_OF', 'MISBELIEVES', 'CONCEALS'] as const)('serializes historical %s gaps without forcing their protection', kind => {
    const graph = scenario();
    graph.edges = new Map([['unknown', { ...graph.edges.get('unknown')!, kind, invalidAtFloor: 3 }]]);
    const request = { queryText: '书房抽屉', recentTexts: [], truncationPlan: plan, budget: { ...settings.budget, totalTokens: 8000 }, activeEntityAnchors: [{ entityId: 'chen', weight: 1 }] };
    const prepared = prepareRecallCandidates(graph, request);
    expect(prepared.activeEntities.has('chen')).toBe(true);
    expect(prepared.protectedEdges).toEqual([]);
    expect(prepared.protectedEvents.has('hide')).toBe(false);
    const snapshot = recall(graph, request);
    expect(snapshot.activatedEdgeIds).toContain('unknown');
    expect(snapshot.wireText.split('@EPISTEMIC\n')[1]).toContain(`unknown chen-${kind}->hide "unknown" [f1,f3)`);
  });
  it('handles lexical-only operation, aliases and mixed-language tokenization', () => {
    expect(tokenize('铜钥匙 HELLO World')).toEqual(expect.arrayContaining(['铜', '钥匙', 'hello', 'world']));
    const scores = new BM25Index([{ id: 'a', text: '书房抽屉', names: ['斗柜'] }, { id: 'b', text: '其他' }]).search('斗柜');
    expect(scores.get('a')).toBeGreaterThan(scores.get('b')!);
    const snapshot = recall(scenario(), { queryText: '斗柜', recentTexts: [], truncationPlan: plan, budget: settings.budget });
    expect(snapshot.usedEmbedding).toBe(false);
    expect(snapshot.seedScores.find(s => s.nodeId === 'drawer')!.lexicalScore).toBeGreaterThan(0);
  });
  it('keeps PageRank mass with dangling nodes and includes invalid state links', () => {
    const adjacency = buildAdjacency(scenario());
    expect(adjacency.get('key')!.get('lin')).toBeGreaterThan(0);
    adjacency.set('isolated', new Map());
    const scores = personalizedPageRank(adjacency, new Map([['isolated', 1], ['drawer', 1]]));
    expect([...scores.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(scores.get('handoff')).toBeGreaterThan(0);
  });
});

it('uses the exact bridge plan and strips state changes made in sent floors', () => {
  const graph = scenario(), customPlan = { ...plan, bridgeFloorIds: [], farTruncatedFloorIds: [...plan.truncatedFloorIds] };
  graph.edges.get('new-state')!.invalidAtFloor = 7;
  graph.events.get('hide')!.openLoop = { id: 'loop', description: '交还钥匙', triggerCondition: '见面', status: 'resolved', resolvedAtFloor: 7 };
  const snapshot = recall(graph, { queryText: '书房抽屉钥匙', recentTexts: [], truncationPlan: customPlan, budget: { ...settings.budget, bridgeMaxFloors: 0, totalTokens: 8000 } });
  expect(snapshot.truncationPlan.bridgeFloorIds).toEqual([]); expect(snapshot.bridgeEventIds).toEqual([]);
  expect(snapshot.wireText).toContain('new-state'); expect(snapshot.wireText).not.toContain('resolved@f7'); expect(snapshot.wireText).not.toMatch(/\[f\d+,f7\)/); expect(snapshot.wireText).toContain(' open ');
});

it('accepts every causal endpoint together with its epistemic and direct state dependencies, even under tight budgets', () => {
  const a = event('a', 0, '原因', [], []), b = event('b', 1, '秘密事件', [], []);
  const edges: GraphEdge[] = [
    { id: 'cause', kind: 'CAUSES', fromId: 'a', toId: 'b', label: '导致', sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 },
    { id: 'gap', kind: 'UNAWARE_OF', fromId: 'chen', toId: 'b', label: '不知道'.repeat(150), sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 },
    { id: 'state', kind: 'STATE', fromId: 'b', toId: 'chen', label: '保密状态', sourceFloor: 1, sourceSwipeId: 0, validFromFloor: 1, weight: 1 },
  ];
  let included = false;
  for (const totalTokens of [100, 300, 500, 800, 1200, 1600, 2400]) {
    const wire = encodeWire({ sentFloorIds: [], truncatedFloorIds: [0, 1], entities: [entity('chen', '陈')], bridgeEvents: [], recalledEvents: [a, b], edges, verbatimQuotes: [], budget: { totalTokens, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } });
    if (wire.includedEdgeIds.includes('cause') || wire.includedRecalledEventIds.includes('b')) { included = true; expect(wire.includedEdgeIds).toEqual(expect.arrayContaining(['gap', 'state'])); }
    expect(estimateTokens(wire.wireText)).toBeLessThanOrEqual(totalTokens);
  }
  expect(included).toBe(true);
});

it('conservatively counts dense digits, ASCII punctuation, whitespace and non-ASCII fallback bytes', () => {
  expect(estimateTokens('123'.repeat(350))).toBeGreaterThanOrEqual(1050);
  expect(estimateTokens('1234')).toBe(4); expect(estimateTokens('!@#$%^&*() \n')).toBeGreaterThanOrEqual(12);
  const dense = event('digits', 0, '123'.repeat(350), [], []);
  for (const totalTokens of [50, 350, 500, 800]) {
    const output = encodeWire({ sentFloorIds: [], truncatedFloorIds: [0], entities: [], bridgeEvents: [], recalledEvents: [dense], edges: [], verbatimQuotes: [], budget: { totalTokens, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } });
    expect(estimateTokens(output.wireText)).toBeLessThanOrEqual(totalTokens);
    if (totalTokens === 350) expect(output.wireText).toBe('');
  }
});

it('keeps the longest same-floor verbatim quotes and removes contained fragments and duplicates', () => {
  const full = '别告诉陈，钥匙在书房抽屉第二格。';
  const verbatimQuotes = [{ floorId: 0, speaker: '林', text: '钥匙在书房' }, { floorId: 0, speaker: '林', text: full },
    { floorId: 0, speaker: '顾', text: '第二格' }, { floorId: 0, speaker: '林', text: full },
    { floorId: 1, speaker: '林', text: '第二格' }, { floorId: 0, speaker: '林', text: '明天见。' },
    { floorId: 0, text: '   ' }, { floorId: 2, text: full }];
  const original = structuredClone(verbatimQuotes);
  const output = encodeWire({ sentFloorIds: [2], truncatedFloorIds: [0, 1, 2], entities: [], bridgeEvents: [], recalledEvents: [], edges: [], verbatimQuotes,
    budget: { totalTokens: 2000, bridgeRatio: 0, graphRatio: 0, quoteRatio: 1 } });
  const rows = output.wireText.split('@VERBATIM\n')[1].trim().split('\n');
  expect(rows).toHaveLength(3);
  expect(rows).toEqual(expect.arrayContaining([`f0 "林": ${JSON.stringify(full)}`, 'f1 "林": "第二格"', 'f0 "林": "明天见。"']));
  expect(output.wireText).not.toContain('f0 "顾"');
  expect(verbatimQuotes).toEqual(original);
});

it('keeps a fragment when its longer quote cannot fit and replaces it when pooled capacity permits', () => {
  const full = 'x'.repeat(60), fragment = 'x'.repeat(5);
  const encode = (totalTokens: number) => encodeWire({ sentFloorIds: [], truncatedFloorIds: [0], entities: [], bridgeEvents: [], recalledEvents: [], edges: [],
    verbatimQuotes: [{ floorId: 0, text: fragment }, { floorId: 0, text: full }],
    budget: { totalTokens, bridgeRatio: 0, graphRatio: 0.7, quoteRatio: 0.3 } });
  const tight = encode(150);
  expect(tight.wireText).toContain(`f0: "${fragment}"`); expect(tight.wireText).not.toContain(full);
  const pooled = encode(200);
  expect(pooled.wireText).toContain(full);
  expect(pooled.wireText.split('@VERBATIM\n')[1].trim().split('\n')).toHaveLength(1);
  expect(pooled.tokenUsage.totalUsed).toBe(estimateTokens(pooled.wireText));
});

it('prevents small low-ranked distractors from starving a top-ranked core event and preserves quote relevance order across floors', () => {
  const core = event('core', 2, '林将黄铜钥匙交给周并叮嘱对陈谎称掉进南码头江底，绝不让陈接近地下室铁门。', ['lin', 'key'], ['drawer']);
  const distractor = event('chatter', 5, '喝茶聊戏。', [], []);
  const gap: GraphEdge = { id: 'g1', kind: 'UNAWARE_OF', fromId: 'chen', toId: 'core', label: '陈在一楼煮茶完全不知交接', sourceFloor: 2, sourceSwipeId: 0, validFromFloor: 2, weight: 1 };
  const output = encodeWire({
    sentFloorIds: [],
    truncatedFloorIds: [2, 5],
    entities: [entity('lin', '林'), entity('chen', '陈'), entity('key', '钥匙'), entity('drawer', '抽屉')],
    bridgeEvents: [],
    recalledEvents: [core, distractor],
    edges: [gap],
    verbatimQuotes: [
      { floorId: 2, text: '对陈就说掉在南码头江底。' },
      { floorId: 5, text: '这是一段很长但完全不相关的闲聊阳春面和城西戏院的晚饭对话内容，字数比核心原句多得多。' },
    ],
    budget: { totalTokens: 620, bridgeRatio: 0.25, graphRatio: 0.45, quoteRatio: 0.3 },
  });
  expect(output.includedRecalledEventIds).toContain('core');
  expect(output.includedEdgeIds).toContain('g1');
  expect(output.wireText).toContain('对陈就说掉在南码头江底。');
  expect(estimateTokens(output.wireText)).toBeLessThanOrEqual(620);
});


it('uses projected floor time for summaries and Wire without adding it to retrieval text', () => {
  const graph = scenario();
  graph.timeline = { active: true, floorClocks: new Map([[1, { floorId: 1, phase: 1, day: 2, label: 'D2·晨' }]]), milestones: [], currentClock: 'D2·晨', currentAnchor: 'D2=1926年秋' };
  const request = { queryText: '钥匙', recentTexts: [], truncationPlan: plan, budget: { ...settings.budget, totalTokens: 8000 } };
  const snapshot = recall(graph, request);
  expect(snapshot.activatedEventIds).toContain('hide');
  expect(snapshot.humanReadableSummary).toContain('第 1 楼（D2·晨） · FACT：');
  expect(snapshot.wireText).toContain('hide f1/s0 t="D2·晨" FACT');
  expect(snapshot.wireText).toContain('D2·晨 (D2=1926年秋) (sent');
  expect(selectRerankCandidates(graph, request).find(candidate => candidate.id === 'hide')!.text).not.toContain('D2·晨');
});

it.each([
  [[12, 0, 10, 11, 12], ' Now: f12 (sent f0,f10-f12).'],
  [[10, 11, 12], ' Now: f12 (sent f10-f12).'],
  [[12], ' Now: f12 (sent f12).'],
  [[], ''],
] as const)('uses sent floors %j as the current Wire time baseline', (sentFloorIds, suffix) => {
  const sent = [...sentFloorIds];
  const output = encodeWire({ sentFloorIds: sent, truncatedFloorIds: [1], entities: [], bridgeEvents: [], recalledEvents: [event('past', 1, '过去的事件', [], [])], edges: [], verbatimQuotes: [], budget: { totalTokens: 1000, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } });
  expect(output.wireText.split('\n')[0]).toBe(`MemoGraph Wire v1 | Historical memory; FACT/CLAIM/BELIEF/PLAN differ. STATE/EPISTEMIC [from,until) is historical.${suffix}`);
  expect(output.tokenUsage.totalUsed).toBe(estimateTokens(output.wireText));
  expect(sent).toEqual(sentFloorIds);
});

it('serializes recalled events and edges by floor with events first, keeping relevance order in selected IDs', () => {
  const late = { ...event('late', 5, '高相关事件', [], []) };
  const early = { ...event('early', 1, '早期事件', [], []) };
  const middle = event('middle', 3, '中间事件', [], []);
  const edge = (id: string, sourceFloor: number): GraphEdge => ({ id, kind: 'CAUSES', fromId: 'late', toId: 'early', label: id, sourceFloor, sourceSwipeId: 0, validFromFloor: sourceFloor, weight: 1 });
  const output = encodeWire({ sentFloorIds: [10], truncatedFloorIds: [1, 3, 5], entities: [], bridgeEvents: [], recalledEvents: [late, early, middle], edges: [edge('edge5', 5), edge('edge3', 3)], verbatimQuotes: [], budget: { totalTokens: 3000, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } });
  const rows = output.wireText.split('@RECALLED_CHAIN\n')[1].trim().split('\n');
  expect(rows.map(row => row.split(' ')[0])).toEqual(['early', 'middle', 'edge3', 'late', 'edge5']);
  expect(output.includedRecalledEventIds).toEqual(['late', 'early', 'middle']);
});

it('keeps the more relevant later event when only one recalled event fits the budget', () => {
  const late = event('late', 5, 'core memory', [], []);
  const early = event('early', 1, 'noise memory', [], []);
  const input = { sentFloorIds: [10, 11, 12], truncatedFloorIds: [1, 5], entities: [], bridgeEvents: [], recalledEvents: [late], edges: [], verbatimQuotes: [], budget: { totalTokens: 2000, bridgeRatio: 0, graphRatio: 1, quoteRatio: 0 } };
  const single = encodeWire(input);
  const output = encodeWire({ ...input, recalledEvents: [late, early], budget: { ...input.budget, totalTokens: single.tokenUsage.totalUsed } });
  expect(output.includedRecalledEventIds).toEqual(['late']);
  expect(output.wireText).toContain('Now: f12 (sent f10-f12).');
  expect(output.wireText).not.toContain('noise memory');
  expect(output.tokenUsage.totalUsed).toBeLessThanOrEqual(single.tokenUsage.totalUsed);
});

import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileCode2,
  GitBranch,
  Loader2,
  Radar,
  Sparkles,
  Zap,
} from 'lucide-preact';
import { useEffect, useState } from 'preact/hooks';
import type {
  MemoGraphController,
  ProjectedGraph,
  RecallSnapshot,
} from '../../types';
import { EDGE_KIND_LABELS, TOM_GAP_EDGE_KINDS } from './labels';

interface RecallXRayViewProps {
  lastRecall: RecallSnapshot | null;
  graph: ProjectedGraph | null;
  controller: MemoGraphController;
  onInspectInAtlas: () => void;
}

export function RecallXRayView({
  lastRecall,
  graph,
  controller,
  onInspectInAtlas,
}: RecallXRayViewProps) {
  const [queryInput, setQueryInput] = useState('');
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState(false);
  const [mobileTab, setMobileTab] = useState<'paths' | 'wire'>('paths');
  const [queryExpanded, setQueryExpanded] = useState(false);

  useEffect(() => {
    setQueryExpanded(false);
  }, [lastRecall?.id]);

  const handleRunPreview = async () => {
    setRunning(true);
    try {
      const trimmed = queryInput.trim();
      await controller.runRecallPreview(trimmed || undefined);
    } finally {
      setRunning(false);
    }
  };

  const handleCopyWire = async () => {
    if (!lastRecall?.wireText) return;
    try {
      await navigator.clipboard.writeText(lastRecall.wireText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback copy via textarea
      const ta = document.createElement('textarea');
      ta.value = lastRecall.wireText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const resolveName = (id: string): string => {
    if (!graph) return id;
    const ent = graph.entities.get(id);
    if (ent) return ent.name;
    const ev = graph.events.get(id);
    if (ev) return `#${ev.floorId} ${ev.atom.slice(0, 22)}${ev.atom.length > 22 ? '…' : ''}`;
    const sp = graph.spans.get(id);
    if (sp) return `#${sp.floorId} 原文段 (${sp.speaker})`;
    return id;
  };

  const usage = lastRecall?.tokenUsage;
  const totalBudget = Math.max(1, usage?.totalBudget ?? 1);
  const headerPct = usage ? (usage.headerUsed / totalBudget) * 100 : 0;
  const bridgePct = usage ? (usage.bridgeUsed / totalBudget) * 100 : 0;
  const graphPct = usage ? (usage.graphUsed / totalBudget) * 100 : 0;
  const quotePct = usage ? (usage.quoteUsed / totalBudget) * 100 : 0;
  const remainingTokens = usage ? Math.max(0, usage.totalBudget - usage.totalUsed) : 0;

  const queryText = lastRecall?.queryText ?? '';
  const isLongQuery =
    queryText.length > 140 || queryText.split('\n').length > 3;

  const renderWireLines = (wireText: string) => {
    return wireText.split('\n').map((line, i) => {
      if (/^@[A-Z0-9_]+/.test(line.trim())) {
        return (
          <div key={i} class="mg-wire-section-head">
            {line}
          </div>
        );
      }
      if (line.trim().startsWith('#') || line.trim().startsWith('//')) {
        return (
          <div key={i} class="mg-wire-comment">
            {line}
          </div>
        );
      }
      return <div key={i}>{line || '\u00A0'}</div>;
    });
  };

  return (
    <div class="mg-page">
      {/* Query Test Bar */}
      <div class="mg-toolbar mg-xray-toolbar">
        <div class="mg-row mg-xray-query-row" style={{ flex: 1, minWidth: '280px' }}>
          <input
            type="text"
            class="mg-input"
            placeholder="输入自定义测试查询（留空则自动使用当前对话最新语境）…"
            value={queryInput}
            onInput={(e) => setQueryInput((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleRunPreview();
              }
            }}
          />
          <button
            type="button"
            class="mg-btn mg-btn--accent mg-xray-run-btn"
            disabled={running}
            onClick={handleRunPreview}
          >
            {running ? <Loader2 size={14} class="mg-spin" /> : <Radar size={14} />}
            {running ? '检索推演中…' : '执行召回透视'}
          </button>
        </div>

        <div class="mg-toolbar-group mg-xray-actions">
          <button
            type="button"
            class="mg-btn mg-btn--xray mg-xray-atlas-btn"
            disabled={!lastRecall}
            onClick={onInspectInAtlas}
          >
            <Zap size={14} />
            去星图 X 光高亮
          </button>
        </div>
      </div>

      {!lastRecall ? (
        <div class="mg-card" style={{ padding: '48px 28px', textAlign: 'center' }}>
          <div class="mg-empty-emblem" style={{ marginBottom: '12px' }}>
            <Sparkles size={24} />
          </div>
          <h3 class="mg-empty-title" style={{ fontSize: '17px' }}>
            尚无召回透视快照
          </h3>
          <p class="mg-empty-desc" style={{ maxWidth: '440px', margin: '0 auto 18px' }}>
            点击上方「执行召回透视」即可在不发送正文请求的前提下，实时演练截断连续桥、BM25 /
            向量混合检索与异构图 PPR 多跳扩散结果，并预览实际送给正文 AI 的 Wire Format 编码。
          </p>
          <button
            type="button"
            class="mg-btn mg-btn--accent"
            disabled={running}
            onClick={handleRunPreview}
          >
            <Radar size={14} />
            立即预览一次召回
          </button>
        </div>
      ) : (
        <>
          {/* Token Budget Breakdown Stacked Bar */}
          {usage && (
            <div class="mg-budget-bar-wrap">
              <div class="mg-row-between" style={{ flexWrap: 'wrap' }}>
                <div class="mg-row" style={{ gap: '8px' }}>
                  <span class="mg-serif" style={{ fontWeight: 700, fontSize: '14px' }}>
                    Token 预算分桶分布
                  </span>
                  <span class="mg-badge mg-mono">
                    {usage.totalUsed} / {usage.totalBudget} tokens (
                    {Math.round((usage.totalUsed / totalBudget) * 100)}%)
                  </span>
                  <span class={`mg-badge ${lastRecall.usedEmbedding ? 'mg-badge--entity' : ''}`}>
                    {lastRecall.usedEmbedding
                      ? 'BM25 + Embedding + PPR 混合'
                      : 'BM25 + PPR 词法图谱（未启用向量）'}
                  </span>
                </div>
                <span class="mg-hint mg-mono">
                  剩余预算：{remainingTokens} tokens · 已截断楼层{' '}
                  {lastRecall.truncationPlan.truncatedFloorIds.length} 层
                </span>
              </div>

              <div class="mg-stacked-bar">
                <div
                  class="mg-seg--header"
                  style={{ width: `${Math.min(100, headerPct)}%` }}
                  title={`协议头 Header: ${usage.headerUsed} tokens`}
                />
                <div
                  class="mg-seg--bridge"
                  style={{ width: `${Math.min(100, bridgePct)}%` }}
                  title={`截断连续桥 Bridge: ${usage.bridgeUsed} tokens`}
                />
                <div
                  class="mg-seg--graph"
                  style={{ width: `${Math.min(100, graphPct)}%` }}
                  title={`多跳图谱 Graph: ${usage.graphUsed} tokens`}
                />
                <div
                  class="mg-seg--quote"
                  style={{ width: `${Math.min(100, quotePct)}%` }}
                  title={`原句锚点 Quotes: ${usage.quoteUsed} tokens`}
                />
              </div>

              <div class="mg-row" style={{ gap: '16px', flexWrap: 'wrap', fontSize: '12px' }}>
                <span class="mg-legend-item">
                  <span class="mg-legend-dot" style={{ background: 'var(--mg-ink-muted)' }} />
                  Header <strong class="mg-mono">{usage.headerUsed}</strong>
                </span>
                <span class="mg-legend-item">
                  <span class="mg-legend-dot" style={{ background: 'var(--mg-loop)' }} />
                  截断桥 <strong class="mg-mono">{usage.bridgeUsed}</strong>
                </span>
                <span class="mg-legend-item">
                  <span class="mg-legend-dot" style={{ background: 'var(--mg-entity)' }} />
                  多跳图谱 <strong class="mg-mono">{usage.graphUsed}</strong>
                </span>
                <span class="mg-legend-item">
                  <span class="mg-legend-dot" style={{ background: 'var(--mg-event)' }} />
                  原句锚点 <strong class="mg-mono">{usage.quoteUsed}</strong>
                </span>
                <span class="mg-legend-item" style={{ color: 'var(--mg-ink-muted)' }}>
                  剩余可用 <strong class="mg-mono">{remainingTokens}</strong>
                </span>
              </div>
            </div>
          )}

          {/* Mobile Segmented Switcher (<= 768px) */}
          <div class="mg-mobile-segmented" role="tablist" aria-label="召回结果视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={mobileTab === 'paths'}
              class={`mg-mobile-seg-btn ${mobileTab === 'paths' ? 'mg-mobile-seg-btn--active' : ''}`}
              onClick={() => setMobileTab('paths')}
            >
              <GitBranch size={13} />
              激活路径与解读
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mobileTab === 'wire'}
              class={`mg-mobile-seg-btn ${mobileTab === 'wire' ? 'mg-mobile-seg-btn--active' : ''}`}
              onClick={() => setMobileTab('wire')}
            >
              <FileCode2 size={13} />
              Wire 原文
            </button>
          </div>

          {/* Dual-Column X-Ray Comparison */}
          <div class={`mg-xray-grid mg-xray-grid--mobile-${mobileTab}`}>
            {/* Left Column: Seed Scores + Diffusion Paths + Human Readable Interpretation */}
            <div class="mg-panel mg-xray-panel--paths">
              <div class="mg-panel-header">
                <h3 class="mg-panel-title">
                  <GitBranch size={15} />
                  种子激活分、多跳扩散路径与人话解读
                </h3>
                <span class="mg-hint mg-mono">
                  {new Date(lastRecall.timestamp).toLocaleTimeString()}
                </span>
              </div>

              <div class="mg-panel-body">
                {queryText && (
                  <div class="mg-alert mg-alert--info mg-xray-query-context">
                    <div class="mg-xray-query-context-head">
                      <span class="mg-hint">查询语境</span>
                      {isLongQuery && (
                        <div class="mg-xray-query-context-actions">
                          <span class="mg-hint mg-mono">{queryText.length} 字</span>
                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--ghost mg-xray-query-toggle"
                            aria-expanded={queryExpanded}
                            onClick={() => setQueryExpanded((prev) => !prev)}
                          >
                            {queryExpanded ? (
                              <>
                                <ChevronUp size={12} />
                                收起
                              </>
                            ) : (
                              <>
                                <ChevronDown size={12} />
                                展开全文
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </div>
                    <div
                      class={`mg-serif mg-xray-query-text ${
                        isLongQuery && !queryExpanded ? 'mg-xray-query-text--clamped' : ''
                      }`}
                    >
                      {queryText}
                    </div>
                  </div>
                )}

                {/* Seed Scores Table */}
                <div>
                  <div class="mg-label" style={{ marginBottom: '6px' }}>
                    <span>激活种子节点评分（Top {Math.min(14, lastRecall.seedScores.length)}）</span>
                    <span class="mg-hint mg-mono">BM25 / 向量 / 融合 / PPR</span>
                  </div>
                  {lastRecall.seedScores.length === 0 ? (
                    <div class="mg-hint">暂无高于阈值的激活种子节点</div>
                  ) : (
                    <div class="mg-xray-table-wrap">
                      <table class="mg-table">
                        <thead>
                          <tr>
                            <th>节点</th>
                            <th>类型</th>
                            <th>BM25</th>
                            <th>向量</th>
                            <th>融合</th>
                            <th>PPR</th>
                          </tr>
                        </thead>
                        <tbody>
                          {lastRecall.seedScores.slice(0, 14).map((row) => (
                            <tr key={row.nodeId}>
                              <td style={{ maxWidth: '170px' }}>
                                <div style={{ fontWeight: 500 }}>{resolveName(row.nodeId)}</div>
                                <div class="mg-mono mg-hint" style={{ fontSize: '10.5px' }}>
                                  {row.nodeId}
                                </div>
                              </td>
                              <td>
                                <span
                                  class={`mg-badge ${
                                    row.nodeType === 'entity'
                                      ? 'mg-badge--entity'
                                      : row.nodeType === 'event'
                                        ? 'mg-badge--event'
                                        : ''
                                  }`}
                                >
                                  {row.nodeType}
                                </span>
                              </td>
                              <td class="mg-mono">{row.lexicalScore.toFixed(2)}</td>
                              <td class="mg-mono">
                                {lastRecall.usedEmbedding ? row.vectorScore.toFixed(2) : '—'}
                              </td>
                              <td class="mg-mono" style={{ fontWeight: 600 }}>
                                {row.fusedSeedScore.toFixed(2)}
                              </td>
                              <td class="mg-mono" style={{ color: 'var(--mg-event)', fontWeight: 600 }}>
                                {row.pprScore.toFixed(3)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Highlighted Diffusion Paths */}
                <div>
                  <div class="mg-label" style={{ marginBottom: '6px' }}>
                    <span>多跳扩散与认识论补齐路径 ({lastRecall.highlightedPaths.length})</span>
                  </div>
                  {lastRecall.highlightedPaths.length === 0 ? (
                    <div class="mg-hint">本次召回未展开多跳扩散边</div>
                  ) : (
                    <div class="mg-col" style={{ gap: '6px' }}>
                      {lastRecall.highlightedPaths.slice(0, 16).map((p) => (
                        <div
                          key={p.edgeId}
                          class="mg-card"
                          style={{
                            padding: '7px 10px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            flexWrap: 'wrap',
                            fontSize: '12px',
                          }}
                        >
                          <strong>{resolveName(p.fromId)}</strong>
                          <ArrowRight size={12} style={{ color: 'var(--mg-ink-muted)' }} />
                          <span
                            class={`mg-badge ${
                              TOM_GAP_EDGE_KINDS.has(p.kind) ? 'mg-badge--tom' : ''
                            }`}
                          >
                            {EDGE_KIND_LABELS[p.kind]}: {p.label}
                          </span>
                          <ArrowRight size={12} style={{ color: 'var(--mg-ink-muted)' }} />
                          <strong>{resolveName(p.toId)}</strong>
                          <span class="mg-mono mg-hint" style={{ marginLeft: 'auto' }}>
                            {p.score.toFixed(3)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Human Readable Interpretation */}
                <div>
                  <div class="mg-label" style={{ marginBottom: '6px' }}>
                    <span>人类可读手稿解读</span>
                  </div>
                  <div
                    class="mg-quote-block"
                    style={{
                      borderLeftColor: 'var(--mg-entity)',
                      whiteSpace: 'pre-wrap',
                      fontSize: '12.5px',
                    }}
                  >
                    {lastRecall.humanReadableSummary || '（暂无可读摘要）'}
                  </div>
                </div>
              </div>
            </div>

            {/* Right Column: AI-Native Wire Format v1 Raw Output */}
            <div class="mg-panel mg-xray-panel--wire">
              <div class="mg-panel-header">
                <h3 class="mg-panel-title">
                  <FileCode2 size={15} />
                  MemoGraph Wire Format v1（送入正文 AI 原文）
                </h3>
                <button
                  type="button"
                  class="mg-btn mg-btn--xs"
                  onClick={handleCopyWire}
                >
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                  {copied ? '已复制' : '一键复制'}
                </button>
              </div>
              <div class="mg-panel-body" style={{ padding: '12px' }}>
                <pre class="mg-wire-pre">
                  {lastRecall.wireText
                    ? renderWireLines(lastRecall.wireText)
                    : '（当前截断区间内无可注入的记忆编码）'}
                </pre>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

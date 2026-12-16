import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  RotateCcw,
  Search,
  Terminal,
  Trash2,
} from 'lucide-preact';
import { useMemo, useState } from 'preact/hooks';
import type {
  DevLogEntry,
  DevLogLevel,
  DevLogScope,
  MemoGraphController,
  MemoGraphSettings,
} from '../../types';

interface DevLogsPanelProps {
  logs: DevLogEntry[];
  developer: MemoGraphSettings['developer'];
  controller: MemoGraphController;
}

const LOG_LEVELS: readonly DevLogLevel[] = ['debug', 'info', 'warn', 'error'] as const;

const LOG_SCOPES: readonly DevLogScope[] = [
  'llm',
  'embed',
  'extract',
  'recall',
  'simulation',
  'covenant',
  'sentinel',
  'stage',
  'mvu',
  'truncator',
  'storage',
  'host',
  'runtime',
  'ui',
] as const;

const LEVEL_LABELS: Record<DevLogLevel, string> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
};

const SCOPE_LABELS: Record<DevLogScope, string> = {
  llm: 'llm · 副模型',
  embed: 'embed · 向量',
  extract: 'extract · 抽取',
  recall: 'recall · 召回',
  simulation: 'simulation · 推演',
  covenant: 'covenant · 默契',
  sentinel: 'sentinel · 哨兵',
  stage: 'stage · 舞台',
  mvu: 'mvu · 变量',
  truncator: 'truncator · 截断',
  storage: 'storage · 存储',
  host: 'host · 宿主',
  runtime: 'runtime · 运行时',
  ui: 'ui · 界面',
};

function formatTimestamp(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatDetail(detail: unknown): string {
  if (typeof detail === 'string') return detail;
  try {
    return JSON.stringify(detail, null, 2);
  } catch {
    return String(detail);
  }
}

function extractThoughtDetail(detail: unknown): { thought: string | null; rest: unknown } {
  if (detail !== null && typeof detail === 'object' && !Array.isArray(detail)) {
    const record = detail as Record<string, unknown>;
    if (typeof record.thought === 'string') {
      const trimmed = record.thought.trim();
      if (trimmed) {
        const rest: Record<string, unknown> = { ...record };
        delete rest.thought;
        return { thought: trimmed, rest };
      }
    }
  }
  return { thought: null, rest: detail };
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback for non-HTTPS LAN hosts
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } finally {
    document.body.removeChild(textarea);
  }
}

export function DevLogsPanel({ logs, developer, controller }: DevLogsPanelProps) {
  const [levelFilter, setLevelFilter] = useState<'all' | DevLogLevel>('all');
  const [scopeFilter, setScopeFilter] = useState<'all' | DevLogScope>('all');
  const [keyword, setKeyword] = useState('');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedDetailId, setCopiedDetailId] = useState<string | null>(null);

  const levelCounts = useMemo(() => {
    const counts: Record<DevLogLevel, number> = { debug: 0, info: 0, warn: 0, error: 0 };
    for (const entry of logs) {
      counts[entry.level] += 1;
    }
    return counts;
  }, [logs]);

  const filteredLogs = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    const matched: DevLogEntry[] = [];
    for (let i = logs.length - 1; i >= 0; i -= 1) {
      const entry = logs[i];
      if (levelFilter !== 'all' && entry.level !== levelFilter) continue;
      if (scopeFilter !== 'all' && entry.scope !== scopeFilter) continue;
      if (q) {
        const hay = `${entry.scope} ${entry.level} ${entry.message}`.toLowerCase();
        const detailHit =
          entry.detail !== undefined && formatDetail(entry.detail).toLowerCase().includes(q);
        if (!hay.includes(q) && !detailHit) continue;
      }
      matched.push(entry);
    }
    return matched;
  }, [logs, levelFilter, scopeFilter, keyword]);

  const hasActiveFilter =
    levelFilter !== 'all' || scopeFilter !== 'all' || keyword.trim().length > 0;

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleCopyText = async () => {
    const text = controller.exportDevLogsText();
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedAll(true);
      window.setTimeout(() => setCopiedAll(false), 1800);
    }
  };

  const handleExportJson = () => {
    const json = controller.exportDevLogsJson();
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `chronoweave-devlogs-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyDetail = async (entry: DevLogEntry) => {
    const { thought, rest } = extractThoughtDetail(entry.detail);
    const text = thought
      ? `【思考过程】\n${thought}\n\n【执行输出】\n${formatDetail(rest)}`
      : formatDetail(entry.detail);
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedDetailId(entry.id);
      window.setTimeout(() => {
        setCopiedDetailId((cur) => (cur === entry.id ? null : cur));
      }, 1500);
    }
  };

  const handleResetFilters = () => {
    setLevelFilter('all');
    setScopeFilter('all');
    setKeyword('');
  };

  return (
    <div class="mg-devlogs">
      {/* Header */}
      <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <h2 class="mg-section-heading">开发者日志</h2>
          <p class="mg-hint" style={{ margin: 0 }}>
            记录副模型调用、世界推演、检索、MVU 监听与截断日志，便于排查问题。
          </p>
        </div>

        <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
          <button
            type="button"
            class="mg-btn mg-btn--sm"
            disabled={logs.length === 0}
            onClick={handleCopyText}
          >
            {copiedAll ? <Check size={13} /> : <Copy size={13} />}
            {copiedAll ? '已复制文本' : '一键复制文本'}
          </button>

          <button
            type="button"
            class="mg-btn mg-btn--sm"
            disabled={logs.length === 0}
            onClick={handleExportJson}
          >
            <Download size={13} />
            导出 JSON
          </button>

          <button
            type="button"
            class="mg-btn mg-btn--sm mg-btn--danger"
            disabled={logs.length === 0}
            onClick={() => {
              setExpandedIds({});
              controller.clearDevLogs();
            }}
          >
            <Trash2 size={13} />
            清空日志
          </button>
        </div>
      </div>

      {/* Compact Control Bar: Switches + Retention + Filters */}
      <div class="mg-card mg-devlogs-controls">
        <div class="mg-devlogs-settings-row">
          <div class="mg-devlogs-toggle">
            <span class="mg-devlogs-toggle-label">详细 Debug 日志</span>
            <button
              type="button"
              role="switch"
              aria-checked={developer.debugLogging}
              class={`mg-switch ${developer.debugLogging ? 'mg-switch--on' : ''}`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  developer: {
                    ...prev.developer,
                    debugLogging: !prev.developer.debugLogging,
                  },
                }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>

          <div class="mg-devlogs-toggle">
            <span class="mg-devlogs-toggle-label">镜像到浏览器 Console</span>
            <button
              type="button"
              role="switch"
              aria-checked={developer.mirrorToConsole}
              class={`mg-switch ${developer.mirrorToConsole ? 'mg-switch--on' : ''}`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  developer: {
                    ...prev.developer,
                    mirrorToConsole: !prev.developer.mirrorToConsole,
                  },
                }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>

          <label class="mg-devlogs-retention">
            <span class="mg-devlogs-toggle-label">最大保留条数</span>
            <input
              type="number"
              min="50"
              max="5000"
              step="50"
              class="mg-input mg-mono mg-devlogs-limit-input"
              value={developer.maxLogEntries}
              onInput={(e) => {
                const raw = Number((e.target as HTMLInputElement).value);
                const clamped = Number.isFinite(raw) ? Math.min(5000, Math.max(50, Math.round(raw))) : 500;
                void controller.updateSettings((prev) => ({
                  ...prev,
                  developer: {
                    ...prev.developer,
                    maxLogEntries: clamped,
                  },
                }));
              }}
            />
          </label>
        </div>

        <hr class="mg-divider" />

        <div class="mg-devlogs-filter-row">
          {/* Level Segmented Pills */}
          <div class="mg-devlogs-level-pills" role="group" aria-label="按级别筛选日志">
            <button
              type="button"
              class={`mg-devlogs-pill ${levelFilter === 'all' ? 'mg-devlogs-pill--active' : ''}`}
              onClick={() => setLevelFilter('all')}
            >
              <span>全部</span>
              <span class="mg-mono mg-devlogs-pill-count">{logs.length}</span>
            </button>

            {LOG_LEVELS.map((lvl) => (
              <button
                key={lvl}
                type="button"
                class={`mg-devlogs-pill mg-devlogs-pill--${lvl} ${
                  levelFilter === lvl ? 'mg-devlogs-pill--active' : ''
                }`}
                onClick={() => setLevelFilter(lvl)}
              >
                <span class="mg-mono">{LEVEL_LABELS[lvl]}</span>
                <span class="mg-mono mg-devlogs-pill-count">{levelCounts[lvl]}</span>
              </button>
            ))}
          </div>

          {/* Scope Select */}
          <select
            class="mg-select mg-devlogs-scope-select"
            aria-label="按模块筛选日志"
            value={scopeFilter}
            onChange={(e) =>
              setScopeFilter((e.target as HTMLSelectElement).value as 'all' | DevLogScope)
            }
          >
            <option value="all">全部模块</option>
            {LOG_SCOPES.map((sc) => (
              <option key={sc} value={sc}>
                {SCOPE_LABELS[sc]}
              </option>
            ))}
          </select>

          {/* Keyword Search */}
          <div class="mg-devlogs-search-wrap">
            <Search size={13} class="mg-devlogs-search-icon" />
            <input
              type="text"
              class="mg-input mg-devlogs-search-input"
              placeholder="搜索摘要、模块或 JSON 详情…"
              value={keyword}
              onInput={(e) => setKeyword((e.target as HTMLInputElement).value)}
            />
          </div>
        </div>
      </div>

      {/* Archival Monospace Log List */}
      <div class="mg-devlogs-stream">
        <div class="mg-devlogs-stream-bar">
          <span class="mg-mono mg-hint">
            显示 {filteredLogs.length} / {logs.length} 条记录（倒序 · 最新在前）
          </span>
          {hasActiveFilter && (
            <button
              type="button"
              class="mg-btn mg-btn--xs mg-btn--ghost"
              onClick={handleResetFilters}
            >
              <RotateCcw size={11} />
              重置筛选
            </button>
          )}
        </div>

        {filteredLogs.length === 0 ? (
          <div class="mg-devlogs-empty">
            <div class="mg-devlogs-empty-icon">
              <Terminal size={20} />
            </div>
            <div class="mg-serif" style={{ fontWeight: 700, fontSize: '14.5px' }}>
              {logs.length === 0 ? '暂无开发者日志记录' : '没有符合当前筛选条件的日志'}
            </div>
            <p class="mg-hint" style={{ margin: 0, maxWidth: '380px' }}>
              {logs.length === 0
                ? '触发抽取、世界推演、连接测试或召回预览后，运行日志会显示在这里。'
                : '可放宽级别、模块或关键词条件查看完整记录。'}
            </p>
            {hasActiveFilter && (
              <button
                type="button"
                class="mg-btn mg-btn--sm"
                style={{ marginTop: '6px' }}
                onClick={handleResetFilters}
              >
                <RotateCcw size={12} />
                清除筛选条件
              </button>
            )}
          </div>
        ) : (
          <div class="mg-devlogs-list" role="log" aria-live="off">
            {filteredLogs.map((entry) => {
              const hasDetail = entry.detail !== undefined;
              const isExpanded = Boolean(expandedIds[entry.id]);
              const { thought, rest } = hasDetail
                ? extractThoughtDetail(entry.detail)
                : { thought: null, rest: entry.detail };
              const detailHint = thought ? '思考/JSON' : 'JSON';

              return (
                <div
                  key={entry.id}
                  class={`mg-log-row mg-log-row--${entry.level} ${
                    hasDetail ? 'mg-log-row--expandable' : ''
                  }`}
                >
                  <div
                    class="mg-log-summary"
                    role={hasDetail ? 'button' : undefined}
                    tabIndex={hasDetail ? 0 : undefined}
                    aria-expanded={hasDetail ? isExpanded : undefined}
                    onClick={hasDetail ? () => toggleExpand(entry.id) : undefined}
                    onKeyDown={
                      hasDetail
                        ? (e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              toggleExpand(entry.id);
                            }
                          }
                        : undefined
                    }
                  >
                    <div class="mg-log-meta">
                      <span class="mg-log-chevron" aria-hidden="true">
                        {hasDetail ? (
                          isExpanded ? (
                            <ChevronDown size={13} />
                          ) : (
                            <ChevronRight size={13} />
                          )
                        ) : (
                          <span class="mg-log-dot" />
                        )}
                      </span>

                      <span class="mg-log-time mg-mono">{formatTimestamp(entry.timestamp)}</span>

                      <span class={`mg-log-level mg-log-level--${entry.level} mg-mono`}>
                        {LEVEL_LABELS[entry.level]}
                      </span>

                      <span class="mg-log-scope mg-mono">{entry.scope}</span>

                      {hasDetail && !isExpanded && (
                        <span class="mg-log-detail-hint mg-mono mg-log-detail-hint--mobile">
                          {detailHint}
                        </span>
                      )}
                    </div>

                    <span class="mg-log-message">{entry.message}</span>

                    {hasDetail && !isExpanded && (
                      <span class="mg-log-detail-hint mg-mono mg-log-detail-hint--desktop">
                        {detailHint}
                      </span>
                    )}
                  </div>

                  {hasDetail && isExpanded && (
                    <div class="mg-log-detail-wrap">
                      <div class="mg-log-detail-toolbar">
                        <span class="mg-mono mg-hint" style={{ fontSize: '11px' }}>
                          DETAIL · {entry.scope}
                        </span>
                        <button
                          type="button"
                          class="mg-btn mg-btn--xs"
                          onClick={() => handleCopyDetail(entry)}
                        >
                          {copiedDetailId === entry.id ? <Check size={11} /> : <Copy size={11} />}
                          {copiedDetailId === entry.id ? '已复制' : '复制详情'}
                        </button>
                      </div>
                      {thought && (
                        <div class="mg-log-thought-block">
                          <div class="mg-log-thought-title">思考过程</div>
                          <div class="mg-log-thought-body">{thought}</div>
                        </div>
                      )}
                      <pre class="mg-log-detail-pre">{formatDetail(rest)}</pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

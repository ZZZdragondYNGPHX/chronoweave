import {
  AlertTriangle,
  BookOpen,
  Download,
  FileCode2,
  HardDrive,
  Loader2,
  Trash2,
  Upload,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { MemoGraphController, ProjectedGraph, SeasonExportScope } from '../../../types';

interface StorageBackupViewProps {
  chatId: string | null;
  projectedGraph: ProjectedGraph | null;
  controller: MemoGraphController;
}

export function StorageBackupView({
  chatId,
  projectedGraph,
  controller,
}: StorageBackupViewProps) {
  const [exportIncludeEmbeddings, setExportIncludeEmbeddings] = useState(false);
  const [importingJson, setImportingJson] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<{
    level: 'success' | 'error';
    text: string;
  } | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const prevNonNullChatIdRef = useRef<string | null>(chatId);

  const [exportScope, setExportScope] = useState<SeasonExportScope>('public');
  const [selectedActorId, setSelectedActorId] = useState('');
  const [exportingHandover, setExportingHandover] = useState<'markdown' | 'world_info' | null>(
    null,
  );
  const [handoverFeedback, setHandoverFeedback] = useState<{
    level: 'success' | 'error';
    text: string;
  } | null>(null);

  const [clearingChunkCache, setClearingChunkCache] = useState(false);
  const [cacheFeedback, setCacheFeedback] = useState<{
    level: 'success' | 'error';
    text: string;
  } | null>(null);

  const characterEntities = useMemo(() => {
    if (!projectedGraph) return [];
    return [...projectedGraph.entities.values()]
      .filter((e) => e.kind === 'character')
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN') || a.id.localeCompare(b.id));
  }, [projectedGraph]);

  const effectiveActorId = useMemo(() => {
    if (characterEntities.length === 0) return '';
    return characterEntities.some((c) => c.id === selectedActorId)
      ? selectedActorId
      : characterEntities[0].id;
  }, [characterEntities, selectedActorId]);

  const mountedRef = useRef(true);
  const handoverOpSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    handoverOpSeqRef.current += 1;
    setExportingHandover(null);
    setHandoverFeedback(null);
    setExportScope('public');
    setSelectedActorId('');
  }, [projectedGraph?.chatId, chatId]);

  useEffect(() => {
    if (chatId !== null) {
      if (prevNonNullChatIdRef.current !== null && prevNonNullChatIdRef.current !== chatId) {
        setBackupFeedback((prev) => (prev?.level === 'success' ? null : prev));
      }
      prevNonNullChatIdRef.current = chatId;
    }
  }, [chatId]);

  const handleExportJson = async () => {
    setBackupFeedback(null);
    try {
      const json = await controller.exportChatMemoryJson({
        includeEmbeddings: exportIncludeEmbeddings,
      });
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chronoweave-backup-${exportIncludeEmbeddings ? 'full' : 'lite'}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setBackupFeedback({
        level: 'error',
        text: `导出失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  const handleImportFile = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    const expectedChatId = controller.getState().chatId;
    if (!expectedChatId) {
      input.value = '';
      setBackupFeedback({ level: 'error', text: '当前未打开对话，已取消导入。' });
      return;
    }

    setImportingJson(true);
    setBackupFeedback(null);
    try {
      const text = await file.text();
      if (controller.getState().chatId !== expectedChatId) {
        setBackupFeedback({ level: 'error', text: '对话已切换，已取消导入。' });
        return;
      }
      await controller.importChatMemoryJson(text, { expectedChatId });
      if (controller.getState().chatId === expectedChatId) {
        setBackupFeedback({ level: 'success', text: `已导入备份 ${file.name}` });
      }
    } catch (err) {
      setBackupFeedback({
        level: 'error',
        text: `导入失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      input.value = '';
      setImportingJson(false);
    }
  };

  const handleExportSeasonHandover = async (format: 'markdown' | 'world_info') => {
    const scope = exportScope;
    const actorId = effectiveActorId;
    if (scope === 'actor' && !actorId) return;
    const opSeq = ++handoverOpSeqRef.current;
    setExportingHandover(format);
    setHandoverFeedback(null);
    try {
      const content = await controller.exportSeasonHandover(
        format,
        scope === 'actor' ? { scope: 'actor', actorId } : { scope },
      );
      if (!mountedRef.current || handoverOpSeqRef.current !== opSeq) return;
      const dateStr = new Date().toISOString().slice(0, 10);
      const isMd = format === 'markdown';
      const filename = isMd
        ? `chronoweave-season-${scope}-${dateStr}.md`
        : `chronoweave-world-info-${scope}-${dateStr}.json`;
      const mimeType = isMd
        ? 'text/markdown;charset=utf-8'
        : 'application/json;charset=utf-8';
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      setHandoverFeedback({ level: 'success', text: `已导出 ${filename}` });
    } catch (err) {
      if (!mountedRef.current || handoverOpSeqRef.current !== opSeq) return;
      setHandoverFeedback({
        level: 'error',
        text: `导出失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      if (mountedRef.current && handoverOpSeqRef.current === opSeq) {
        setExportingHandover(null);
      }
    }
  };

  const handleClearLocalChunkCache = async () => {
    setClearingChunkCache(true);
    setCacheFeedback(null);
    try {
      await controller.clearLocalChunkCache();
      setCacheFeedback({
        level: 'success',
        text: '已清理当前浏览器的本地分片缓存（不影响服务器文件存档）。',
      });
    } catch (err) {
      setCacheFeedback({
        level: 'error',
        text: `清理失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setClearingChunkCache(false);
    }
  };

  return (
    <div class="mg-page mg-page--narrow">
      {/* Card 1: Local File Storage & Chunk Cache Cleanup */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <div class="mg-row-between" style={{ marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
          <h2 class="mg-section-heading mg-row" style={{ gap: '7px', margin: 0 }}>
            <HardDrive size={16} />
            <span>本地文件存储</span>
          </h2>
          <span class="mg-badge mg-badge--success">跨浏览器同步已就绪</span>
        </div>
        <p class="mg-hint" style={{ margin: '0 0 14px' }}>
          记忆图谱与世界推演账本以独立命名空间保存在 SillyTavern 本地目录{' '}
          <code class="mg-mono">data/&lt;账号&gt;/user/files/</code>
          ，切换设备或浏览器不会丢失；浏览器本地仅保留可随时重建的只读分片缓存。
        </p>

        <div class="mg-row" style={{ gap: '10px', flexWrap: 'wrap' }}>
          <button
            type="button"
            class="mg-btn"
            disabled={clearingChunkCache}
            onClick={handleClearLocalChunkCache}
          >
            {clearingChunkCache ? <Loader2 size={14} class="mg-spin" /> : <Trash2 size={14} />}
            {clearingChunkCache ? '清理缓存中…' : '清理本地分片缓存'}
          </button>
          {cacheFeedback && (
            <span
              class="mg-hint"
              style={{
                color:
                  cacheFeedback.level === 'error' ? 'var(--mg-danger)' : 'var(--mg-success)',
              }}
            >
              {cacheFeedback.text}
            </span>
          )}
        </div>
      </div>

      {/* Card 2: Current Chat JSON Export / Import */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
          当前对话完整备份（JSON）
        </h2>
        <p class="mg-hint" style={{ margin: '0 0 14px' }}>
          导出与导入均同时包含当前对话的记忆图谱、章节弧、人工修订以及世界推演状态（仅支持 ChronoWeave Next v2 备份格式）。
        </p>

        <div class="mg-col" style={{ gap: '12px' }}>
          <div class="mg-row-between">
            <div>
              <div class="mg-label">导出时包含向量数据</div>
              <div class="mg-hint">默认导出轻量备份（体积小）；开启后连同向量一并打包。</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={exportIncludeEmbeddings}
              class={`mg-switch ${exportIncludeEmbeddings ? 'mg-switch--on' : ''}`}
              onClick={() => setExportIncludeEmbeddings((prev) => !prev)}
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>

          <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class="mg-btn mg-btn--primary"
              disabled={!chatId}
              onClick={handleExportJson}
            >
              <Download size={14} />
              {exportIncludeEmbeddings ? '导出完整备份 JSON（含向量）' : '导出轻量备份 JSON'}
            </button>
            <button
              type="button"
              class="mg-btn"
              disabled={!chatId || importingJson}
              onClick={() => importInputRef.current?.click()}
            >
              {importingJson ? <Loader2 size={14} class="mg-spin" /> : <Upload size={14} />}
              {importingJson ? '导入中…' : '导入备份 JSON'}
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={handleImportFile}
            />
          </div>

          {backupFeedback && (
            <div
              class="mg-hint"
              role={backupFeedback.level === 'error' ? 'alert' : undefined}
              style={{
                color:
                  backupFeedback.level === 'error'
                    ? 'var(--mg-danger)'
                    : 'var(--mg-success)',
              }}
            >
              {backupFeedback.text}
            </div>
          )}
        </div>
      </div>

      {/* Card 3: Season Handover Package */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
          新季继承包
        </h2>
        <p class="mg-hint" style={{ margin: '0 0 14px' }}>
          准备开新聊天续写下一季时使用：按所选认知范围导出章节弧、角色现状与伏笔，防止未授权秘密借世界书侧门回灌主模型。
        </p>

        <div class="mg-col" style={{ gap: '12px' }}>
          <div class="mg-field">
            <div class="mg-label">导出认知范围</div>
            <div class="mg-mode-cards mg-mode-cards--3col" role="radiogroup" aria-label="新季导出认知范围">
              {(
                [
                  {
                    scope: 'public',
                    title: '公开世界资料（默认 · 安全）',
                    tag: '推荐',
                    desc: '仅导出公共世界事实与共享章节，自动剥离秘密、认知差与私人默契，可直接作为公共世界书使用。',
                  },
                  {
                    scope: 'actor',
                    title: '指定角色视角资料',
                    tag: '单角色',
                    desc: '仅导出所选角色自身获知的内容，不含其他角色的场外秘密与全知章节。',
                  },
                  {
                    scope: 'director',
                    title: '作者全知归档（默认停用）',
                    tag: '全知',
                    desc: '完整保留全知视角下的角色秘密与认知差，仅供作者留档参考。',
                  },
                ] as const
              ).map((item) => {
                const isSelected = exportScope === item.scope;
                return (
                  <button
                    key={item.scope}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    disabled={exportingHandover !== null}
                    class={`mg-mode-card ${isSelected ? 'mg-mode-card--active' : ''}`}
                    onClick={() => {
                      handoverOpSeqRef.current += 1;
                      setExportingHandover(null);
                      setExportScope(item.scope);
                      setHandoverFeedback(null);
                    }}
                  >
                    <div class="mg-mode-card-head">
                      <span class="mg-mode-card-title">{item.title}</span>
                      <span
                        class={`mg-badge ${
                          isSelected
                            ? item.scope === 'director'
                              ? 'mg-badge--warning'
                              : 'mg-badge--success'
                            : 'mg-mode-card-tag'
                        }`}
                      >
                        {item.tag}
                      </span>
                    </div>
                    <div class="mg-mode-card-desc">{item.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {exportScope === 'actor' && (
            <div class="mg-field">
              <label class="mg-label" for="mg-season-export-actor-select">
                <span>选择目标角色</span>
              </label>
              {characterEntities.length === 0 ? (
                <div class="mg-alert mg-alert--info">
                  <span>当前图谱暂无角色实体可供选择</span>
                </div>
              ) : (
                <select
                  id="mg-season-export-actor-select"
                  class="mg-select"
                  disabled={exportingHandover !== null}
                  value={effectiveActorId}
                  onChange={(e) => {
                    handoverOpSeqRef.current += 1;
                    setExportingHandover(null);
                    setSelectedActorId((e.target as HTMLSelectElement).value);
                    setHandoverFeedback(null);
                  }}
                >
                  {characterEntities.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {exportScope === 'director' && (
            <div class="mg-alert mg-alert--warning" role="alert">
              <AlertTriangle
                size={15}
                style={{ flexShrink: 0, marginTop: '2px', color: 'var(--mg-warning)' }}
              />
              <div>
                包含全知视角下的角色秘密与认知差，仅供作者留档参考。导出为 World Info JSON
                时所有条目均会默认停用（disable: true），切勿在防全知对话中直接批量启用。
              </div>
            </div>
          )}

          <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class="mg-btn"
              disabled={
                !chatId ||
                exportingHandover !== null ||
                (exportScope === 'actor' && !effectiveActorId)
              }
              onClick={() => handleExportSeasonHandover('markdown')}
            >
              {exportingHandover === 'markdown' ? (
                <Loader2 size={14} class="mg-spin" />
              ) : (
                <BookOpen size={14} />
              )}
              导出新季总览 (Markdown)
            </button>
            <button
              type="button"
              class="mg-btn"
              disabled={
                !chatId ||
                exportingHandover !== null ||
                (exportScope === 'actor' && !effectiveActorId)
              }
              onClick={() => handleExportSeasonHandover('world_info')}
            >
              {exportingHandover === 'world_info' ? (
                <Loader2 size={14} class="mg-spin" />
              ) : (
                <FileCode2 size={14} />
              )}
              导出世界书 (World Info JSON)
            </button>
          </div>

          {handoverFeedback && (
            <div
              class="mg-hint"
              style={{
                color:
                  handoverFeedback.level === 'error'
                    ? 'var(--mg-danger)'
                    : 'var(--mg-success)',
              }}
            >
              {handoverFeedback.text}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

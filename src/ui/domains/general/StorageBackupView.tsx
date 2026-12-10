import {
  BookOpen,
  Download,
  FileCode2,
  HardDrive,
  Loader2,
  Trash2,
  Upload,
} from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { MemoGraphController, ProjectedGraph } from '../../../types';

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

  const [exportingHandover, setExportingHandover] = useState<'markdown' | 'world_info' | null>(
    null,
  );
  const [handoverFeedback, setHandoverFeedback] = useState<{
    level: 'success' | 'error';
    text: string;
  } | null>(null);

  const [clearingLegacyStorage, setClearingLegacyStorage] = useState(false);
  const [legacyCleanupFeedback, setLegacyCleanupFeedback] = useState<{
    level: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    setHandoverFeedback(null);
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
    setExportingHandover(format);
    setHandoverFeedback(null);
    try {
      const content = await controller.exportSeasonHandover(format);
      const dateStr = new Date().toISOString().slice(0, 10);
      const isMd = format === 'markdown';
      const filename = isMd
        ? `chronoweave-season-handover-${dateStr}.md`
        : `chronoweave-world-info-${dateStr}.json`;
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
      setHandoverFeedback({
        level: 'error',
        text: `导出失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setExportingHandover(null);
    }
  };

  const handleClearLegacyBrowserStorage = async () => {
    setClearingLegacyStorage(true);
    setLegacyCleanupFeedback(null);
    try {
      const res = await controller.clearLegacyBrowserStorage();
      if (res.cleared) {
        const migratedPart =
          res.migratedChats > 0 ? `，已先迁移 ${res.migratedChats} 个未打开聊天` : '';
        setLegacyCleanupFeedback({
          level: 'success',
          text: `已清理当前账号的旧浏览器缓存${migratedPart}。`,
        });
      } else {
        setLegacyCleanupFeedback({
          level: 'info',
          text: '未检测到需要清理的旧浏览器缓存。',
        });
      }
    } catch (err) {
      setLegacyCleanupFeedback({
        level: 'error',
        text: `清理失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setClearingLegacyStorage(false);
    }
  };

  return (
    <div class="mg-page mg-page--narrow">
      {/* Card 1: Local File Storage & Legacy Cache Cleanup */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <div class="mg-row-between" style={{ marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
          <h2 class="mg-section-heading mg-row" style={{ gap: '7px', margin: 0 }}>
            <HardDrive size={16} />
            <span>本地文件存储</span>
          </h2>
          <span class="mg-badge mg-badge--success">跨浏览器同步已就绪</span>
        </div>
        <p class="mg-hint" style={{ margin: '0 0 14px' }}>
          记忆图谱与世界推演账本保存在 SillyTavern 本地目录{' '}
          <code class="mg-mono">data/&lt;账号&gt;/user/files/</code>
          ，切换设备或浏览器不会丢失；旧版浏览器缓存会自动迁移。
        </p>

        <div class="mg-row" style={{ gap: '10px', flexWrap: 'wrap' }}>
          <button
            type="button"
            class="mg-btn"
            disabled={clearingLegacyStorage}
            onClick={handleClearLegacyBrowserStorage}
          >
            {clearingLegacyStorage ? <Loader2 size={14} class="mg-spin" /> : <Trash2 size={14} />}
            {clearingLegacyStorage ? '迁移并清理中…' : '迁移并清理旧浏览器缓存'}
          </button>
          {legacyCleanupFeedback && (
            <span
              class="mg-hint"
              style={{
                color:
                  legacyCleanupFeedback.level === 'error'
                    ? 'var(--mg-danger)'
                    : legacyCleanupFeedback.level === 'success'
                      ? 'var(--mg-success)'
                      : 'var(--mg-ink-muted)',
              }}
            >
              {legacyCleanupFeedback.text}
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
          导出与导入均同时包含当前对话的记忆图谱、章节弧、人工修订以及世界推演状态。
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
          准备开新聊天续写下一季时使用：自动汇总章节弧、角色现状、认知关系与未决伏笔。
        </p>

        <div class="mg-col" style={{ gap: '10px' }}>
          <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class="mg-btn"
              disabled={!chatId || exportingHandover !== null}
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
              disabled={!chatId || exportingHandover !== null}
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

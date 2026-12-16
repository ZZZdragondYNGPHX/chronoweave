import { ArrowRight, GitMerge, Loader2, Search, Trash2, Unlock } from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  DuplicateEntitySuggestion,
  MemoGraphController,
  MemoGraphSettings,
  ProjectedGraph,
} from '../../../types';
import { ENTITY_KIND_LABELS } from '../../components/labels';

interface GovernanceSectionProps {
  settings: MemoGraphSettings;
  projectedGraph: ProjectedGraph | null;
  controller: MemoGraphController;
}

function computeProjectedSwipeKey(graph: ProjectedGraph | null): string {
  if (!graph) return '';
  const swipes = graph.activeFloorSwipes
    .map((item) => `${item.floorId}:${item.swipeId}`)
    .join(',');
  return `${graph.chatId}|${swipes}`;
}

function computeProjectedGraphSignature(graph: ProjectedGraph | null): string {
  if (!graph) return '';
  const mergedKeys = [...(graph.world?.mergedEntities.entries() ?? [])]
    .map(([from, into]) => `${from}->${into}`)
    .sort()
    .join(',');
  const entitiesSig = [...graph.entities.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((e) => `${e.id}:${e.kind}:${e.name}:${e.aliases.join('\u001f')}:${e.summary}`)
    .join('\u001e');
  return `${computeProjectedSwipeKey(graph)}|${graph.entities.size}|${entitiesSig}|${mergedKeys}`;
}

export function GovernanceSection({
  settings,
  projectedGraph,
  controller,
}: GovernanceSectionProps) {
  const [autoChapterIntervalInput, setAutoChapterIntervalInput] = useState(() =>
    String(settings.compaction.autoChapterInterval),
  );
  const [spanVectorKeepInput, setSpanVectorKeepInput] = useState(() =>
    String(settings.compaction.spanVectorKeepRecentFloors),
  );
  const [pruningSpanVectors, setPruningSpanVectors] = useState(false);
  const [pruneFeedback, setPruneFeedback] = useState<{
    level: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  const [dedupeSuggestions, setDedupeSuggestions] = useState<DuplicateEntitySuggestion[]>([]);
  const [dedupeScanned, setDedupeScanned] = useState(false);
  const [scanningDedupe, setScanningDedupe] = useState(false);
  const [mergingPairKey, setMergingPairKey] = useState<string | null>(null);
  const [dedupeFeedback, setDedupeFeedback] = useState<{
    level: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  const [unpinningTargetId, setUnpinningTargetId] = useState<string | null>(null);
  const [danglingFeedback, setDanglingFeedback] = useState<{
    level: 'success' | 'error';
    text: string;
  } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const danglingOpSeqRef = useRef(0);
  const currentSwipeKey = computeProjectedSwipeKey(projectedGraph);

  useEffect(() => {
    danglingOpSeqRef.current += 1;
    setDanglingFeedback(null);
    setUnpinningTargetId(null);
  }, [projectedGraph?.chatId, currentSwipeKey]);

  const danglingPins = useMemo(() => {
    const map = projectedGraph?.world?.danglingPins;
    if (!map || map.size === 0) return [];
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [projectedGraph]);

  const handleUnpinDangling = async (
    targetId: string,
    pin: { sourceId?: string; spanId?: string },
  ) => {
    const snapshotGraph = latestProjectedGraphRef.current;
    if (!snapshotGraph) return;
    const expectedBranch = snapshotGraph.activeFloorSwipes.map(({ floorId, swipeId }) => {
      const proseHash = snapshotGraph.floorProseHashes?.get(floorId);
      return proseHash !== undefined ? { floorId, swipeId, proseHash } : { floorId, swipeId };
    });
    const opSeq = ++danglingOpSeqRef.current;
    setUnpinningTargetId(targetId);
    setDanglingFeedback(null);
    try {
      await controller.applyManualOverride(
        {
          type: 'unpin_dangling',
          targetId,
          ...(pin.sourceId !== undefined ? { expectedSourceId: pin.sourceId } : {}),
          ...(pin.spanId !== undefined ? { expectedSpanId: pin.spanId } : {}),
        },
        { expectedBranch },
      );
      if (!mountedRef.current || danglingOpSeqRef.current !== opSeq) return;
      setDanglingFeedback({ level: 'success', text: `已解除悬空锁定 ${targetId}` });
    } catch (err) {
      if (!mountedRef.current || danglingOpSeqRef.current !== opSeq) return;
      setDanglingFeedback({
        level: 'error',
        text: `解除失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      if (mountedRef.current && danglingOpSeqRef.current === opSeq) {
        setUnpinningTargetId(null);
      }
    }
  };

  const projectedGraphSignature = useMemo(
    () => computeProjectedGraphSignature(projectedGraph),
    [projectedGraph],
  );
  const latestProjectedGraphRef = useRef<ProjectedGraph | null>(projectedGraph);
  const latestProjectedGraphSignatureRef = useRef<string>(projectedGraphSignature);
  latestProjectedGraphRef.current = projectedGraph;
  latestProjectedGraphSignatureRef.current = projectedGraphSignature;
  const dedupeScannedSignatureRef = useRef<string | null>(null);
  const mergingDedupeInFlightRef = useRef(false);
  const pendingMergeTransitionRef = useRef<{
    preMergeSignature: string;
    expectedSwipeKey: string;
    mergedSourceId: string;
  } | null>(null);

  useEffect(() => {
    setAutoChapterIntervalInput(String(settings.compaction.autoChapterInterval));
  }, [settings.compaction.autoChapterInterval]);

  useEffect(() => {
    setSpanVectorKeepInput(String(settings.compaction.spanVectorKeepRecentFloors));
  }, [settings.compaction.spanVectorKeepRecentFloors]);

  useEffect(() => {
    if (mergingDedupeInFlightRef.current) return;
    if (pendingMergeTransitionRef.current) {
      const pending = pendingMergeTransitionRef.current;
      pendingMergeTransitionRef.current = null;
      if (
        projectedGraph &&
        projectedGraphSignature !== pending.preMergeSignature &&
        computeProjectedSwipeKey(projectedGraph) === pending.expectedSwipeKey &&
        !projectedGraph.entities.has(pending.mergedSourceId)
      ) {
        dedupeScannedSignatureRef.current = projectedGraphSignature;
        return;
      }
    }
    if (dedupeScannedSignatureRef.current === projectedGraphSignature) return;
    dedupeScannedSignatureRef.current = null;
    setDedupeSuggestions([]);
    setDedupeScanned(false);
    setDedupeFeedback(null);
    setMergingPairKey(null);
  }, [projectedGraphSignature]);

  const handlePruneSpanVectors = async () => {
    setPruningSpanVectors(true);
    setPruneFeedback(null);
    try {
      const { deletedCount } = await controller.pruneOldSpanVectors();
      if (deletedCount > 0) {
        setPruneFeedback({ level: 'success', text: `已释放 ${deletedCount} 条旧切片向量` });
      } else {
        setPruneFeedback({ level: 'info', text: '当前没有需要释放的旧向量' });
      }
    } catch (err) {
      setPruneFeedback({
        level: 'error',
        text: `释放失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setPruningSpanVectors(false);
    }
  };

  const handleScanDuplicates = async () => {
    const scanGraph = latestProjectedGraphRef.current;
    const scanSignature = latestProjectedGraphSignatureRef.current;
    if (!scanGraph || !scanSignature) return;
    pendingMergeTransitionRef.current = null;
    setScanningDedupe(true);
    setDedupeFeedback(null);
    try {
      const list = await controller.getDuplicateEntitySuggestions();
      if (latestProjectedGraphSignatureRef.current !== scanSignature) {
        dedupeScannedSignatureRef.current = null;
        setDedupeSuggestions([]);
        setDedupeScanned(false);
        setDedupeFeedback({
          level: 'info',
          text: '图谱在扫描期间有变动，请重新扫描',
        });
        return;
      }
      dedupeScannedSignatureRef.current = scanSignature;
      setDedupeSuggestions(list);
      setDedupeScanned(true);
    } catch (err) {
      setDedupeFeedback({
        level: 'error',
        text: `扫描失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setScanningDedupe(false);
    }
  };

  const handleMergeSuggestion = async (suggestion: DuplicateEntitySuggestion) => {
    const currentGraph = latestProjectedGraphRef.current;
    const preMergeSignature = latestProjectedGraphSignatureRef.current;
    const sourceEntity = currentGraph?.entities.get(suggestion.sourceId);
    const targetEntity = currentGraph?.entities.get(suggestion.targetId);
    if (
      !currentGraph ||
      !dedupeScannedSignatureRef.current ||
      dedupeScannedSignatureRef.current !== preMergeSignature ||
      !sourceEntity ||
      !targetEntity ||
      sourceEntity.kind !== suggestion.kind ||
      targetEntity.kind !== suggestion.kind
    ) {
      pendingMergeTransitionRef.current = null;
      dedupeScannedSignatureRef.current = null;
      setDedupeSuggestions([]);
      setDedupeScanned(false);
      setDedupeFeedback({
        level: 'info',
        text: '图谱已变化，旧去重建议已失效，请重新扫描后再合并',
      });
      return;
    }

    const preMergeSwipeKey = computeProjectedSwipeKey(currentGraph);
    const pairKey = `${suggestion.sourceId}::${suggestion.targetId}`;
    pendingMergeTransitionRef.current = null;
    mergingDedupeInFlightRef.current = true;
    setMergingPairKey(pairKey);
    setDedupeFeedback(null);
    const sourceName =
      currentGraph.entities.get(suggestion.sourceId)?.name ?? suggestion.sourceId;
    const targetName =
      currentGraph.entities.get(suggestion.targetId)?.name ?? suggestion.targetId;
    try {
      await controller.applyManualOverride({
        type: 'merge_entities',
        sourceEntityId: suggestion.sourceId,
        targetEntityId: suggestion.targetId,
      });
      const rescanStartSignature = latestProjectedGraphSignatureRef.current;
      try {
        const refreshed = await controller.getDuplicateEntitySuggestions();
        const postRescanGraph = latestProjectedGraphRef.current;
        const postRescanSignature = latestProjectedGraphSignatureRef.current;
        const swipeChanged = computeProjectedSwipeKey(postRescanGraph) !== preMergeSwipeKey;
        const changedDuringRescan =
          rescanStartSignature !== preMergeSignature &&
          postRescanSignature !== rescanStartSignature;
        if (!postRescanGraph || swipeChanged || changedDuringRescan) {
          dedupeScannedSignatureRef.current = null;
          setDedupeSuggestions([]);
          setDedupeScanned(false);
          setDedupeFeedback({
            level: 'info',
            text: `已将「${sourceName}」并入「${targetName}」，图谱已更新，请重新扫描`,
          });
          return;
        }
        if (postRescanSignature !== preMergeSignature) {
          dedupeScannedSignatureRef.current = postRescanSignature;
        } else {
          pendingMergeTransitionRef.current = {
            preMergeSignature,
            expectedSwipeKey: preMergeSwipeKey,
            mergedSourceId: suggestion.sourceId,
          };
          dedupeScannedSignatureRef.current = preMergeSignature;
        }
        setDedupeSuggestions(refreshed);
        setDedupeScanned(true);
        setDedupeFeedback({
          level: 'success',
          text:
            refreshed.length === 0
              ? `已将「${sourceName}」并入「${targetName}」，未发现其余疑似重复`
              : `已将「${sourceName}」并入「${targetName}」，剩余 ${refreshed.length} 组`,
        });
      } catch (rescanErr) {
        dedupeScannedSignatureRef.current = null;
        setDedupeSuggestions([]);
        setDedupeScanned(false);
        setDedupeFeedback({
          level: 'error',
          text: `已合并，但自动重扫失败：${rescanErr instanceof Error ? rescanErr.message : String(rescanErr)}`,
        });
      }
    } catch (err) {
      if (latestProjectedGraphSignatureRef.current !== preMergeSignature) {
        dedupeScannedSignatureRef.current = null;
        setDedupeSuggestions([]);
        setDedupeScanned(false);
      }
      setDedupeFeedback({
        level: 'error',
        text: `合并失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      mergingDedupeInFlightRef.current = false;
      setMergingPairKey(null);
    }
  };

  return (
    <div class="mg-col" style={{ gap: '16px' }}>
      {/* Compaction & Vector Pruning */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
          章节压缩与旧向量清理
        </h2>
        <p class="mg-hint" style={{ margin: '0 0 14px' }}>
          定期生成章节弧汇总并清理远期原文切片向量，让超长对话兼顾速度与体积。
        </p>

        <div class="mg-form-grid">
          <div class="mg-row-between mg-form-span-2">
            <div>
              <div class="mg-label">自动生成章节弧汇总</div>
              <div class="mg-hint">每满设定楼层数自动在后台生成章节弧，不删除原始事件。</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.compaction.autoChapterEnabled}
              class={`mg-switch ${
                settings.compaction.autoChapterEnabled ? 'mg-switch--on' : ''
              }`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  compaction: {
                    ...prev.compaction,
                    autoChapterEnabled: !prev.compaction.autoChapterEnabled,
                  },
                }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>

          <div class="mg-field">
            <label class="mg-label" for="mg-auto-chapter-interval">
              <span>每满多少楼自动生成</span>
              <span class="mg-hint mg-mono">5..500</span>
            </label>
            <input
              id="mg-auto-chapter-interval"
              type="number"
              min={5}
              max={500}
              step={1}
              class="mg-input mg-mono"
              value={autoChapterIntervalInput}
              onInput={(e) => {
                const raw = (e.target as HTMLInputElement).value;
                setAutoChapterIntervalInput(raw);
                const trimmed = raw.trim();
                if (trimmed === '') return;
                const parsed = Number(trimmed);
                if (Number.isInteger(parsed) && parsed >= 5 && parsed <= 500) {
                  void controller.updateSettings((prev) => ({
                    ...prev,
                    compaction: { ...prev.compaction, autoChapterInterval: parsed },
                  }));
                }
              }}
              onBlur={() => {
                const parsed = Number(autoChapterIntervalInput.trim());
                const clamped = Number.isFinite(parsed)
                  ? Math.min(500, Math.max(5, Math.round(parsed)))
                  : 40;
                setAutoChapterIntervalInput(String(clamped));
                if (clamped !== settings.compaction.autoChapterInterval) {
                  void controller.updateSettings((prev) => ({
                    ...prev,
                    compaction: { ...prev.compaction, autoChapterInterval: clamped },
                  }));
                }
              }}
            />
          </div>

          <div class="mg-field">
            <label class="mg-label" for="mg-span-vector-keep">
              <span>原文切片向量保留窗口（楼）</span>
              <span class="mg-hint mg-mono">0..5000</span>
            </label>
            <input
              id="mg-span-vector-keep"
              type="number"
              min={0}
              max={5000}
              step={1}
              class="mg-input mg-mono"
              value={spanVectorKeepInput}
              onInput={(e) => {
                const raw = (e.target as HTMLInputElement).value;
                setSpanVectorKeepInput(raw);
                const trimmed = raw.trim();
                if (trimmed === '') return;
                const parsed = Number(trimmed);
                if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5000) {
                  void controller.updateSettings((prev) => ({
                    ...prev,
                    compaction: { ...prev.compaction, spanVectorKeepRecentFloors: parsed },
                  }));
                }
              }}
              onBlur={() => {
                const parsed = Number(spanVectorKeepInput.trim());
                const clamped = Number.isFinite(parsed)
                  ? Math.min(5000, Math.max(0, Math.round(parsed)))
                  : 100;
                setSpanVectorKeepInput(String(clamped));
                if (clamped !== settings.compaction.spanVectorKeepRecentFloors) {
                  void controller.updateSettings((prev) => ({
                    ...prev,
                    compaction: { ...prev.compaction, spanVectorKeepRecentFloors: clamped },
                  }));
                }
              }}
            />
            <div class="mg-hint">
              更早楼层仍保留实体/事件向量与完整原文；填 0 表示全部保留。
            </div>
          </div>
        </div>

        <hr class="mg-divider" style={{ margin: '14px 0' }} />

        <div class="mg-row" style={{ gap: '10px', flexWrap: 'wrap' }}>
          <button
            type="button"
            class="mg-btn"
            disabled={pruningSpanVectors}
            onClick={handlePruneSpanVectors}
          >
            {pruningSpanVectors ? <Loader2 size={14} class="mg-spin" /> : <Trash2 size={14} />}
            {pruningSpanVectors ? '释放中…' : '释放旧切片向量'}
          </button>
          {pruneFeedback && (
            <span
              class="mg-hint"
              style={{
                color:
                  pruneFeedback.level === 'error'
                    ? 'var(--mg-danger)'
                    : pruneFeedback.level === 'success'
                      ? 'var(--mg-success)'
                      : 'var(--mg-ink-muted)',
              }}
            >
              {pruneFeedback.text}
            </span>
          )}
        </div>
      </div>

      {/* Entity Deduplication */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '10px', marginBottom: '6px' }}>
          <div>
            <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
              <h2 class="mg-section-heading" style={{ margin: 0 }}>
                实体去重
              </h2>
              {dedupeScanned && (
                <span
                  class={`mg-badge mg-mono ${
                    dedupeSuggestions.length > 0 ? 'mg-badge--warning' : 'mg-badge--success'
                  }`}
                >
                  {dedupeSuggestions.length > 0
                    ? `发现 ${dedupeSuggestions.length} 组`
                    : '0 组重复'}
                </span>
              )}
            </div>
            <p class="mg-hint" style={{ margin: '4px 0 0' }}>
              比对名称、别名与向量找出疑似重复的人物、地点或物品，确认后一键合并。
            </p>
          </div>

          <button
            type="button"
            class="mg-btn mg-btn--primary"
            disabled={scanningDedupe || mergingPairKey !== null || !projectedGraph}
            onClick={handleScanDuplicates}
          >
            {scanningDedupe ? <Loader2 size={14} class="mg-spin" /> : <Search size={14} />}
            {scanningDedupe ? '扫描中…' : '扫描疑似重复'}
          </button>
        </div>

        {dedupeFeedback && (
          <div
            class={`mg-alert ${
              dedupeFeedback.level === 'error'
                ? 'mg-alert--danger'
                : dedupeFeedback.level === 'success'
                  ? 'mg-alert--success'
                  : 'mg-alert--info'
            }`}
            style={{ padding: '8px 11px', fontSize: '12px', marginTop: '10px' }}
          >
            <span>{dedupeFeedback.text}</span>
          </div>
        )}

        {!projectedGraph ? (
          <div class="mg-hint" style={{ marginTop: '10px' }}>
            当前对话图谱尚未加载，打开对话并抽取楼层后即可扫描。
          </div>
        ) : dedupeScanned && dedupeSuggestions.length === 0 && !dedupeFeedback ? (
          <div
            class="mg-alert mg-alert--info"
            style={{ padding: '8px 11px', fontSize: '12px', marginTop: '10px' }}
          >
            <span>未发现疑似重复实体</span>
          </div>
        ) : dedupeSuggestions.length > 0 ? (
          <div class="mg-dedupe-list" style={{ marginTop: '12px' }}>
            {dedupeSuggestions.map((s) => {
              const pairKey = `${s.sourceId}::${s.targetId}`;
              const source = projectedGraph.entities.get(s.sourceId);
              const target = projectedGraph.entities.get(s.targetId);
              const isMerging = mergingPairKey === pairKey;
              const formatFloorSpan = (first?: number, last?: number) => {
                if (first === undefined || last === undefined) return '楼层未知';
                return first === last ? `f${first}` : `f${first}~f${last}`;
              };

              return (
                <div key={pairKey} class="mg-dedupe-item">
                  <div class="mg-dedupe-meta">
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      <span class="mg-badge mg-badge--loop mg-mono">
                        相似度 {Math.round(s.score * 100)}%
                      </span>
                      <span class="mg-badge mg-badge--entity">{s.reason}</span>
                    </div>

                    <button
                      type="button"
                      class="mg-btn mg-btn--xs mg-btn--accent"
                      disabled={scanningDedupe || mergingPairKey !== null}
                      onClick={() => handleMergeSuggestion(s)}
                    >
                      {isMerging ? <Loader2 size={12} class="mg-spin" /> : <GitMerge size={12} />}
                      {isMerging ? '合并中…' : '一键合并'}
                    </button>
                  </div>

                  <div class="mg-dedupe-pair">
                    <div class="mg-dedupe-entity">
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                        <strong class="mg-serif" style={{ fontSize: '13.5px' }}>
                          {source?.name ?? s.sourceId}
                        </strong>
                        <span class="mg-badge">
                          {ENTITY_KIND_LABELS[source?.kind ?? s.kind]}
                        </span>
                        <span class="mg-badge mg-mono">
                          {formatFloorSpan(source?.firstFloor, source?.lastFloor)}
                        </span>
                      </div>
                      {source?.aliases && source.aliases.length > 0 && (
                        <div class="mg-dedupe-aliases" title={source.aliases.join('、')}>
                          别名：{source.aliases.join('、')}
                        </div>
                      )}
                      <p class="mg-dedupe-summary">{source?.summary?.trim() || '暂无实体摘要'}</p>
                    </div>

                    <div class="mg-dedupe-arrow" aria-hidden="true">
                      <ArrowRight size={15} />
                      <span>并入</span>
                    </div>

                    <div class="mg-dedupe-entity mg-dedupe-entity--target">
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                        <strong class="mg-serif" style={{ fontSize: '13.5px' }}>
                          {target?.name ?? s.targetId}
                        </strong>
                        <span class="mg-badge mg-badge--entity">
                          {ENTITY_KIND_LABELS[target?.kind ?? s.kind]}
                        </span>
                        <span class="mg-badge mg-mono">
                          {formatFloorSpan(target?.firstFloor, target?.lastFloor)}
                        </span>
                      </div>
                      {target?.aliases && target.aliases.length > 0 && (
                        <div class="mg-dedupe-aliases" title={target.aliases.join('、')}>
                          别名：{target.aliases.join('、')}
                        </div>
                      )}
                      <p class="mg-dedupe-summary">{target?.summary?.trim() || '暂无实体摘要'}</p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Dangling Pins Cleanup */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
          <h2 class="mg-section-heading" style={{ margin: 0 }}>
            悬空锁定清理
          </h2>
          <span
            class={`mg-badge mg-mono ${
              danglingPins.length > 0 ? 'mg-badge--warning' : 'mg-badge--success'
            }`}
          >
            {danglingPins.length > 0 ? `${danglingPins.length} 条待处理` : '0 条'}
          </span>
        </div>
        <p class="mg-hint" style={{ margin: '0 0 12px' }}>
          当原楼层被编辑、删除或切换分支导致已锁定的实体、事件或关系失去来源依据时，旧锁定会转入悬空列表，可在此核查并安全解除。
        </p>

        {danglingFeedback && (
          <div
            class={`mg-alert ${
              danglingFeedback.level === 'error' ? 'mg-alert--danger' : 'mg-alert--success'
            }`}
            style={{ padding: '8px 11px', fontSize: '12px', marginBottom: '12px' }}
          >
            <span>{danglingFeedback.text}</span>
          </div>
        )}

        {danglingPins.length === 0 ? (
          <div class="mg-hint">当前图谱没有悬空锁定。</div>
        ) : (
          <div class="mg-col" style={{ gap: '8px' }}>
            {danglingPins.map(([targetId, pin]) => {
              const kindLabel =
                pin.targetKind === 'entity'
                  ? '实体'
                  : pin.targetKind === 'claim'
                    ? '事件/命题'
                    : pin.targetKind === 'assertion'
                      ? '关系/断言'
                      : '锁定项';
              const kindTone =
                pin.targetKind === 'entity'
                  ? 'mg-badge--entity'
                  : pin.targetKind === 'claim'
                    ? 'mg-badge--event'
                    : pin.targetKind === 'assertion'
                      ? 'mg-badge--tom'
                      : '';
              const isUnpinning = unpinningTargetId === targetId;

              return (
                <div key={targetId} class="mg-dangling-pin-item">
                  <div class="mg-col" style={{ gap: '4px', minWidth: 0, flex: 1 }}>
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      <span class={`mg-badge ${kindTone}`}>{kindLabel}</span>
                      <code class="mg-mono mg-dangling-pin-id">{targetId}</code>
                    </div>
                    {(pin.sourceId || pin.spanId) && (
                      <div class="mg-row" style={{ gap: '10px', flexWrap: 'wrap' }}>
                        {pin.sourceId && (
                          <span class="mg-hint mg-mono">来源：{pin.sourceId}</span>
                        )}
                        {pin.spanId && (
                          <span class="mg-hint mg-mono">片段：{pin.spanId}</span>
                        )}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    class="mg-btn mg-btn--xs"
                    disabled={unpinningTargetId !== null}
                    onClick={() => void handleUnpinDangling(targetId, pin)}
                  >
                    {isUnpinning ? <Loader2 size={12} class="mg-spin" /> : <Unlock size={12} />}
                    {isUnpinning ? '解除中…' : '解除锁定'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

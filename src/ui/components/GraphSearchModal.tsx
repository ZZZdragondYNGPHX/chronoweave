import { Bookmark, CheckCircle2, Search, X } from 'lucide-preact';
import { createPortal } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { EntityNode, EventNode, MemoGraphController, ProjectedGraph } from '../../types';
import type { GraphSelection } from './GraphCanvas';
import {
  ENTITY_KIND_LABELS,
  EVENT_MODALITY_LABELS,
  buildManualLoopPatch,
} from './labels';

type SearchScope = 'all' | 'entities' | 'events' | 'open_loops';

const MAX_RENDERED_RESULTS = 80;

interface GraphSearchModalProps {
  open: boolean;
  chatId: string | null;
  graph: ProjectedGraph | null;
  controller: MemoGraphController;
  onSelect: (sel: GraphSelection) => void;
  onClose: () => void;
}

type SearchResultItem =
  | {
      kind: 'entity';
      entity: EntityNode;
      sortFloor: number;
      rank: number;
    }
  | {
      kind: 'event';
      event: EventNode;
      floorClockLabel?: string;
      sortFloor: number;
      rank: number;
    };

function getEntityMatchRank(entity: EntityNode, rawQuery: string, tokens: string[]): number {
  if (!rawQuery) return 2;
  const nameLower = entity.name.toLowerCase();
  const aliasesLower = entity.aliases.map((a) => a.toLowerCase());
  if (nameLower === rawQuery || aliasesLower.some((a) => a === rawQuery)) {
    return 0;
  }
  if (nameLower.startsWith(rawQuery) || aliasesLower.some((a) => a.startsWith(rawQuery))) {
    return 1;
  }
  if (
    tokens.length > 1 &&
    tokens.some(
      (token) =>
        nameLower === token ||
        nameLower.startsWith(token) ||
        aliasesLower.some((a) => a === token || a.startsWith(token)),
    )
  ) {
    return 1;
  }
  return 2;
}

export function GraphSearchModal({
  open,
  chatId,
  graph,
  controller,
  onSelect,
  onClose,
}: GraphSearchModalProps) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<SearchScope>('all');
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pointerDownInsideDialogRef = useRef(false);

  useEffect(() => {
    setQuery('');
    setScope('all');
    setResolvingId(null);
    setResolveError(null);
  }, [chatId]);

  useEffect(() => {
    pointerDownInsideDialogRef.current = false;
    if (open) {
      inputRef.current?.focus();
    } else {
      setResolveError(null);
    }
  }, [open]);

  const { entityMatches, eventMatches, openLoopMatches, totalGraphNodes } = useMemo(() => {
    if (!open || !graph) {
      return {
        entityMatches: [] as SearchResultItem[],
        eventMatches: [] as SearchResultItem[],
        openLoopMatches: [] as SearchResultItem[],
        totalGraphNodes: 0,
      };
    }

    const rawQuery = query.trim().toLowerCase();
    const tokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
    const matchedEntities: SearchResultItem[] = [];
    const matchedEvents: SearchResultItem[] = [];
    const matchedOpenLoops: SearchResultItem[] = [];

    for (const entity of graph.entities.values()) {
      if (tokens.length > 0) {
        const haystack = [
          entity.name,
          ...entity.aliases,
          entity.summary,
          entity.id,
          ENTITY_KIND_LABELS[entity.kind],
        ]
          .join('\n')
          .toLowerCase();
        if (!tokens.every((token) => haystack.includes(token))) {
          continue;
        }
      }
      matchedEntities.push({
        kind: 'entity',
        entity,
        sortFloor: entity.lastFloor,
        rank: getEntityMatchRank(entity, rawQuery, tokens),
      });
    }

    for (const event of graph.events.values()) {
      const floorClock = graph.timeline?.active
        ? graph.timeline.floorClocks.get(event.floorId)
        : undefined;
      const floorClockLabel = floorClock ? (floorClock.spanLabel ?? floorClock.label) : undefined;

      if (tokens.length > 0) {
        const participantNames: string[] = [];
        for (const actorId of event.actorIds) {
          const ent = graph.entities.get(actorId);
          if (ent) participantNames.push(ent.name);
        }
        for (const targetId of event.targetIds) {
          const ent = graph.entities.get(targetId);
          if (ent) participantNames.push(ent.name);
        }

        const haystack = [
          event.atom,
          event.causalNotes ?? '',
          event.sceneTag ?? '',
          ...event.verbatimQuotes,
          event.openLoop?.description ?? '',
          event.openLoop?.triggerCondition ?? '',
          `#${event.floorId}`,
          floorClockLabel ?? '',
          ...participantNames,
        ]
          .join('\n')
          .toLowerCase();

        if (!tokens.every((token) => haystack.includes(token))) {
          continue;
        }
      }

      const item: SearchResultItem = {
        kind: 'event',
        event,
        floorClockLabel,
        sortFloor: event.floorId,
        rank: 2,
      };
      matchedEvents.push(item);
      if (event.openLoop?.status === 'open') {
        matchedOpenLoops.push(item);
      }
    }

    return {
      entityMatches: matchedEntities,
      eventMatches: matchedEvents,
      openLoopMatches: matchedOpenLoops,
      totalGraphNodes: graph.entities.size + graph.events.size,
    };
  }, [open, graph, query]);

  const sortedResults = useMemo(() => {
    if (!open) return [];
    let list: SearchResultItem[];
    if (scope === 'entities') {
      list = [...entityMatches];
    } else if (scope === 'events') {
      list = [...eventMatches];
    } else if (scope === 'open_loops') {
      list = [...openLoopMatches];
    } else {
      list = [...entityMatches, ...eventMatches];
    }

    const hasQuery = query.trim().length > 0;
    list.sort((a, b) => {
      if (hasQuery && a.rank !== b.rank) {
        return a.rank - b.rank;
      }
      if (b.sortFloor !== a.sortFloor) {
        return b.sortFloor - a.sortFloor;
      }
      if (a.kind !== b.kind) {
        return a.kind === 'entity' ? -1 : 1;
      }
      const aId = a.kind === 'entity' ? a.entity.id : a.event.id;
      const bId = b.kind === 'entity' ? b.entity.id : b.event.id;
      return aId.localeCompare(bId);
    });

    return list;
  }, [open, entityMatches, eventMatches, openLoopMatches, scope, query]);

  if (!open) {
    return null;
  }

  const allCount = entityMatches.length + eventMatches.length;
  const openLoopsCount = openLoopMatches.length;
  const visibleResults = sortedResults.slice(0, MAX_RENDERED_RESULTS);
  const isTruncated = sortedResults.length > MAX_RENDERED_RESULTS;

  const handleSelectItem = (sel: GraphSelection) => {
    onSelect(sel);
    onClose();
  };

  const handleQuickResolveLoop = async (event: EventNode) => {
    if (!graph || !event.openLoop || event.locked || resolvingId !== null) return;
    setResolveError(null);
    setResolvingId(event.id);
    try {
      await controller.applyManualOverride({
        type: 'patch_event',
        eventId: event.id,
        patch: buildManualLoopPatch(graph, event, 'resolved'),
      });
    } catch (err) {
      setResolveError(err instanceof Error ? err.message : '回收伏笔失败');
    } finally {
      setResolvingId(null);
    }
  };

  const portalTarget =
    typeof document !== 'undefined'
      ? document.querySelector('#memograph-root .mg-workbench')
      : null;

  const modal = (
    <div
      class="mg-search-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="检索记忆图谱"
      onPointerDown={(e) => {
        pointerDownInsideDialogRef.current = e.target !== e.currentTarget;
      }}
      onClick={(e) => {
        const startedInsideDialog = pointerDownInsideDialogRef.current;
        pointerDownInsideDialogRef.current = false;
        if (!startedInsideDialog && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div class="mg-search-modal-dialog">
        {/* Search Input Bar */}
        <div class="mg-search-modal-header">
          <div class="mg-search-modal-input-wrap">
            <Search size={15} class="mg-search-modal-input-icon" />
            <input
              ref={inputRef}
              type="text"
              class="mg-search-modal-input"
              placeholder="搜索实体名、别名、摘要、事件、场景、伏笔、#楼层…"
              value={query}
              onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            />
            {query.length > 0 && (
              <button
                type="button"
                class="mg-search-modal-clear-btn"
                title="清空检索词"
                aria-label="清空检索词"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <button
            type="button"
            class="mg-icon-btn"
            title="关闭检索浮层 (ESC)"
            aria-label="关闭检索浮层"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        {/* Scope Filter Chips */}
        <div class="mg-search-modal-chips" role="tablist" aria-label="检索分类筛选">
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'all'}
            class={`mg-search-modal-chip ${scope === 'all' ? 'mg-search-modal-chip--active' : ''}`}
            onClick={() => setScope('all')}
          >
            <span>全部</span>
            <span class="mg-search-modal-chip-count mg-mono">{allCount}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={scope === 'entities'}
            class={`mg-search-modal-chip ${
              scope === 'entities' ? 'mg-search-modal-chip--entity-active' : ''
            }`}
            onClick={() => setScope('entities')}
          >
            <span>实体</span>
            <span class="mg-search-modal-chip-count mg-mono">{entityMatches.length}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={scope === 'events'}
            class={`mg-search-modal-chip ${
              scope === 'events' ? 'mg-search-modal-chip--event-active' : ''
            }`}
            onClick={() => setScope('events')}
          >
            <span>事件</span>
            <span class="mg-search-modal-chip-count mg-mono">{eventMatches.length}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={scope === 'open_loops'}
            class={`mg-search-modal-chip ${
              openLoopsCount > 0 ? 'mg-search-modal-chip--loop-accent' : ''
            } ${scope === 'open_loops' ? 'mg-search-modal-chip--loop-active' : ''}`}
            onClick={() => setScope('open_loops')}
          >
            <Bookmark size={12} />
            <span>未决伏笔</span>
            <span class="mg-search-modal-chip-count mg-mono">{openLoopsCount}</span>
          </button>
        </div>

        {resolveError && (
          <div
            class="mg-hint"
            style={{ color: 'var(--mg-danger)', padding: '6px 14px 0' }}
            role="alert"
          >
            {resolveError}
          </div>
        )}

        {/* Scrollable Result List */}
        <div class="mg-search-modal-list">
          {visibleResults.length === 0 ? (
            <div class="mg-search-modal-empty">
              {totalGraphNodes === 0
                ? '当前对话尚无已入图的实体或事件'
                : scope === 'open_loops' && !query.trim()
                  ? '当前没有未决伏笔'
                  : '未找到匹配的实体或事件，请尝试其他关键词'}
            </div>
          ) : (
            visibleResults.map((item) => {
              if (item.kind === 'entity') {
                const { entity } = item;
                const aliasPreview =
                  entity.aliases.length > 0
                    ? `${entity.aliases.slice(0, 3).join(' / ')}${
                        entity.aliases.length > 3 ? ` +${entity.aliases.length - 3}` : ''
                      }`
                    : '';

                return (
                  <div
                    key={`entity:${entity.id}`}
                    role="button"
                    tabIndex={0}
                    class="mg-search-modal-item"
                    onClick={() => handleSelectItem({ kind: 'entity', id: entity.id })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectItem({ kind: 'entity', id: entity.id });
                      }
                    }}
                  >
                    <div class="mg-search-modal-item-main">
                      <div class="mg-search-modal-item-head">
                        <span class="mg-badge mg-badge--entity">
                          {ENTITY_KIND_LABELS[entity.kind]}
                        </span>
                        <span class="mg-search-modal-item-title">{entity.name}</span>
                        {aliasPreview && (
                          <span class="mg-search-modal-item-aliases" title={entity.aliases.join(' / ')}>
                            别名：{aliasPreview}
                          </span>
                        )}
                        <span class="mg-search-modal-item-floor mg-mono">
                          #{entity.firstFloor}–#{entity.lastFloor}
                        </span>
                      </div>
                      {entity.summary && (
                        <div class="mg-search-modal-item-summary">{entity.summary}</div>
                      )}
                    </div>
                  </div>
                );
              }

              const { event, floorClockLabel } = item;
              const loop = event.openLoop;
              const isOpenLoop = loop?.status === 'open';
              const isSavingThis = resolvingId === event.id;
              const resolveDisabled = Boolean(event.locked) || resolvingId !== null;
              const resolveTooltip = event.locked
                ? '已锁定防覆写，请先解锁再回收伏笔'
                : isSavingThis
                  ? '正在保存回收状态…'
                  : resolvingId !== null
                    ? '正在保存另一条伏笔状态…'
                    : '手动标记该伏笔为已回收';

              return (
                <div
                  key={`event:${event.id}`}
                  role="button"
                  tabIndex={0}
                  class={`mg-search-modal-item ${
                    isOpenLoop ? 'mg-search-modal-item--open-loop' : ''
                  }`}
                  onClick={() => handleSelectItem({ kind: 'event', id: event.id })}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleSelectItem({ kind: 'event', id: event.id });
                    }
                  }}
                >
                  <div class="mg-search-modal-item-main">
                    <div class="mg-search-modal-item-head">
                      <span class="mg-badge mg-badge--event mg-mono">#{event.floorId}</span>
                      {floorClockLabel && (
                        <span class="mg-badge mg-mono">{floorClockLabel}</span>
                      )}
                      <span class="mg-badge">{EVENT_MODALITY_LABELS[event.modality]}</span>
                      {loop && (
                        <span
                          class={`mg-badge ${
                            loop.status === 'open'
                              ? 'mg-badge--loop'
                              : loop.status === 'resolved'
                                ? 'mg-badge--success'
                                : 'mg-badge--muted'
                          }`}
                        >
                          {loop.status === 'open'
                            ? '未决伏笔'
                            : loop.status === 'resolved'
                              ? `已回收 #${loop.resolvedAtFloor ?? '?'}`
                              : loop.resolvedAtFloor !== undefined
                                ? `已打破 #${loop.resolvedAtFloor}`
                                : '已打破'}
                        </span>
                      )}
                      {event.sceneTag && (
                        <span class="mg-search-modal-item-scene">{event.sceneTag}</span>
                      )}
                    </div>

                    <div class="mg-search-modal-item-atom">{event.atom}</div>

                    {loop && (
                      <div class="mg-search-modal-item-loop">
                        <Bookmark size={11} style={{ flexShrink: 0, marginTop: '2px' }} />
                        <span>{loop.description}</span>
                      </div>
                    )}
                  </div>

                  {isOpenLoop && (
                    <div class="mg-search-modal-item-action">
                      <button
                        type="button"
                        class="mg-btn mg-btn--xs mg-btn--primary mg-search-modal-resolve-btn"
                        disabled={resolveDisabled}
                        title={resolveTooltip}
                        onKeyDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleQuickResolveLoop(event);
                        }}
                      >
                        <CheckCircle2 size={12} />
                        {isSavingThis ? '回收中…' : '回收'}
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer Truncation Notice */}
        {isTruncated && (
          <div class="mg-search-modal-footer">
            仅显示前 {MAX_RENDERED_RESULTS} 条，请输入关键词缩小范围
          </div>
        )}
      </div>
    </div>
  );

  return portalTarget ? createPortal(modal, portalTarget) : modal;
}

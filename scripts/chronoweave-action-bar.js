/**
 * ChronoWeave 玩家行动草稿条（独立酒馆助手 / JS-Slash-Runner 脚本）
 *
 * 用途：
 *   - 仅消费 ChronoWeave Open API v2 的受限玩家门面 `api.forPlayer()` 与
 *     `player.cognition.getActionHints()`，默认折叠为极简药丸按钮，展开后展示
 *     最多 3 条当前玩家视角可见的行动草稿建议。
 *   - 绝不调用全知导演门面，绝不自动发送消息，绝不静默覆盖玩家手写草稿。
 *   - 仅在检测到酒馆助手 `generateRaw` 且用户主动点击「润色草稿」时，才发送一次
 *     严格基于玩家已知线索的轻量润色请求。
 *
 * 安装方式：
 *   1. 确认已安装并启用 ChronoWeave 扩展（支持 Open API v2 `forPlayer()`）与酒馆助手（JS-Slash-Runner）。
 *   2. 推荐直接导入同目录下的 `scripts/chronoweave-action-bar.json`：
 *      在酒馆助手的「脚本」面板点击「导入」→ 选择全局脚本 → 选中 `chronoweave-action-bar.json` → 勾选启用。
 *   3. 如需手动新建：在酒馆助手点击「+ 脚本」→ 选择全局脚本 → 将本 `.js` 源码完整粘贴到代码框中保存并启用。
 *
 * 热重载与清理：
 *   - 重复执行本脚本时，会先调用 `hostWin.__CW_ACTION_BAR_CLEANUP__()` 彻底卸载旧实例、
 *     事件订阅与 DOM，再重新挂载，不会产生重复容器或泄漏监听。
 *   - 如需手动卸载，可在控制台执行 `window.__CW_ACTION_BAR_CLEANUP__?.()`。
 */
(() => {
  'use strict';

  const hostWin = (() => {
    try {
      return window.parent && window.parent !== window ? window.parent : window;
    } catch {
      return window;
    }
  })();

  const hostDoc = hostWin.document;
  if (!hostDoc) return;

  const ROOT_ID = 'cw-action-bar-root';
  const STYLE_ID = 'cw-action-bar-style';
  const PANEL_ID = 'cw-action-bar-panel';
  const CLEANUP_KEY = '__CW_ACTION_BAR_CLEANUP__';
  const MAX_HINTS = 3;
  const REFRESH_DEBOUNCE_MS = 140;

  const TEXT = Object.freeze({
    toggleLabel: '接下来可以……',
    polishButton: '润色草稿',
    polishingButton: '润色中…',
    refreshButton: '刷新',
    apiMissing: '未检测到 ChronoWeave Open API v2，请确认 ChronoWeave 扩展已启用。',
    noForPlayer: '当前 ChronoWeave 版本不支持 forPlayer()，请升级至最新 dev/正式版本。',
    noPlayerOrMemory: '当前聊天尚未识别到玩家视角或暂无可用记忆。',
    ambiguousPerspective: '当前视角尚未唯一确定，已按安全策略暂停建议。',
    emptyHints: '当前暂无明确的新动作线索，可直接自由输入。',
    overwriteGuard: '输入框已有你的手写草稿，已保留原内容；清空后或再次点击同一建议即可替换。',
    polishParseError: '润色结果格式异常，已保留本地草稿。',
    polishRequestError: '润色请求失败，已保留本地草稿。',
    textareaMissing: '未找到聊天输入框，暂无法填入草稿。',
    refreshingPerspective: '正在同步当前聊天视角…',
    noExtractedMemoryLag: '当前聊天尚未完成记忆抽取，暂基于现有记录提供提示',
    polishedTag: '已润色',
    confirmAgainTag: '再次点击替换',
  });

  const POLISH_SYSTEM_PROMPT =
    '你是第一人称互动小说行动草稿润色助手。严格只依据输入中玩家当前已知的线索，将给定的行动思路改写为更自然、口语化、25～60 字的第一人称玩家输入草稿。严禁编造输入中未出现的新秘密、未登场人物或替 NPC 决定结果；直接输出合法 JSON：{"drafts":["草稿1","草稿2"]}';

  const KIND_LABELS = Object.freeze({
    covenant: '约定',
    commitment: '承诺',
    verify: '核实',
    follow_through: '跟进',
  });

  const CSS_TEXT = `
#${ROOT_ID} {
  --cw-ab-fg: var(--SmartThemeBodyColor, #e8e3da);
  --cw-ab-muted: var(--SmartThemeEmColor, rgba(210, 206, 198, 0.78));
  --cw-ab-accent: var(--SmartThemeQuoteColor, #c89b54);
  --cw-ab-border: var(--SmartThemeBorderColor, rgba(160, 160, 170, 0.28));
  --cw-ab-surface: var(--SmartThemeBlurTintColor, rgba(24, 25, 30, 0.72));
  --cw-ab-card-bg: var(--SmartThemeChatTintColor, rgba(255, 255, 255, 0.04));
  box-sizing: border-box;
  width: 100%;
  margin: 4px 0 3px;
  padding: 0 2px;
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--cw-ab-fg);
}
#${ROOT_ID} *, #${ROOT_ID} *::before, #${ROOT_ID} *::after {
  box-sizing: border-box;
}
#${ROOT_ID}.cw-ab--floating {
  position: fixed;
  right: 16px;
  bottom: 16px;
  width: auto;
  max-width: min(680px, calc(100vw - 32px));
  margin: 0;
  padding: 0;
  z-index: 9990;
}
#${ROOT_ID} .cw-ab-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
#${ROOT_ID} .cw-ab-pill,
#${ROOT_ID} .cw-ab-tool-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 4px 11px;
  border-radius: 999px;
  border: 1px solid var(--cw-ab-border);
  background: var(--cw-ab-surface);
  color: var(--cw-ab-fg);
  font: inherit;
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  backdrop-filter: blur(8px);
  transition: border-color 0.15s ease, background-color 0.15s ease, opacity 0.15s ease;
}
#${ROOT_ID} .cw-ab-pill:hover,
#${ROOT_ID} .cw-ab-tool-btn:hover:not(:disabled) {
  border-color: var(--cw-ab-accent);
}
#${ROOT_ID} .cw-ab-pill:focus-visible,
#${ROOT_ID} .cw-ab-tool-btn:focus-visible,
#${ROOT_ID} .cw-ab-card:focus-visible {
  outline: 2px solid var(--cw-ab-accent);
  outline-offset: 1px;
}
#${ROOT_ID} .cw-ab-pill-caret {
  display: inline-block;
  font-size: 10px;
  opacity: 0.72;
  transition: transform 0.16s ease;
}
#${ROOT_ID} .cw-ab-pill[aria-expanded="true"] .cw-ab-pill-caret {
  transform: rotate(90deg);
}
#${ROOT_ID} .cw-ab-tools {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
#${ROOT_ID} .cw-ab-tool-btn {
  padding: 3px 9px;
  font-size: 11.5px;
  opacity: 0.9;
}
#${ROOT_ID} .cw-ab-tool-btn:disabled {
  opacity: 0.55;
  cursor: wait;
}
#${ROOT_ID} .cw-ab-tool-btn--polish {
  border-color: color-mix(in srgb, var(--cw-ab-accent) 45%, var(--cw-ab-border));
}
#${ROOT_ID} .cw-ab-panel {
  margin-top: 6px;
  padding: 8px;
  border-radius: 10px;
  border: 1px solid var(--cw-ab-border);
  background: var(--cw-ab-surface);
  backdrop-filter: blur(10px);
}
#${ROOT_ID} .cw-ab-panel[hidden] {
  display: none;
}
#${ROOT_ID} .cw-ab-panel-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 7px;
}
#${ROOT_ID} .cw-ab-lag-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--cw-ab-accent) 42%, var(--cw-ab-border));
  background: color-mix(in srgb, var(--cw-ab-accent) 12%, transparent);
  color: var(--cw-ab-fg);
  font-size: 11px;
  opacity: 0.92;
}
#${ROOT_ID} .cw-ab-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
  gap: 7px;
}
#${ROOT_ID} .cw-ab-card {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  width: 100%;
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--cw-ab-border);
  background: var(--cw-ab-card-bg);
  color: var(--cw-ab-fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, transform 0.12s ease, background-color 0.15s ease;
}
#${ROOT_ID} .cw-ab-card:hover {
  border-color: var(--cw-ab-accent);
  transform: translateY(-1px);
}
#${ROOT_ID} .cw-ab-card--confirm {
  border-color: var(--cw-ab-accent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cw-ab-accent) 45%, transparent);
}
#${ROOT_ID} .cw-ab-card-head {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  min-width: 0;
}
#${ROOT_ID} .cw-ab-kind {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--cw-ab-border);
  font-size: 10.5px;
  line-height: 1.35;
  opacity: 0.88;
}
#${ROOT_ID} .cw-ab-kind--covenant {
  border-color: rgba(196, 138, 60, 0.52);
  background: rgba(196, 138, 60, 0.14);
}
#${ROOT_ID} .cw-ab-kind--commitment {
  border-color: rgba(94, 154, 198, 0.52);
  background: rgba(94, 154, 198, 0.14);
}
#${ROOT_ID} .cw-ab-kind--verify {
  border-color: rgba(164, 118, 194, 0.52);
  background: rgba(164, 118, 194, 0.14);
}
#${ROOT_ID} .cw-ab-kind--follow_through {
  border-color: rgba(96, 168, 122, 0.52);
  background: rgba(96, 168, 122, 0.14);
}
#${ROOT_ID} .cw-ab-label {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#${ROOT_ID} .cw-ab-tag {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid color-mix(in srgb, var(--cw-ab-accent) 45%, var(--cw-ab-border));
  font-size: 10px;
  opacity: 0.86;
}
#${ROOT_ID} .cw-ab-draft {
  width: 100%;
  font-size: 12px;
  color: var(--cw-ab-muted);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
#${ROOT_ID} .cw-ab-empty {
  padding: 6px 4px;
  font-size: 12px;
  color: var(--cw-ab-muted);
}
#${ROOT_ID} .cw-ab-notice {
  margin-top: 7px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--cw-ab-accent) 40%, var(--cw-ab-border));
  background: color-mix(in srgb, var(--cw-ab-accent) 10%, transparent);
  font-size: 11.5px;
  color: var(--cw-ab-fg);
}
`;

  // 热重载幂等：先彻底清理旧实例及残留 DOM
  if (typeof hostWin[CLEANUP_KEY] === 'function') {
    try {
      hostWin[CLEANUP_KEY]();
    } catch {
      // 忽略旧实例清理异常，继续强制移除残留节点
    }
  }
  hostDoc.getElementById(ROOT_ID)?.remove();
  hostDoc.getElementById(STYLE_ID)?.remove();

  let disposed = false;
  let boundApi = null;
  let apiUnsubs = [];
  let hostCleanups = [];
  let refreshTimer = null;
  let isApplyingDraft = false;

  const state = {
    expanded: false,
    status: 'api_missing', // 'ready' | 'refreshing' | 'api_missing' | 'upgrade_required' | 'no_player' | 'not_ready' | 'error'
    statusMessage: TEXT.apiMissing,
    asOfFloor: -1,
    latestExtractedFloor: -1,
    extractionCurrent: true,
    hints: [],
    meta: { chatId: '', branchSignature: '', revision: -1 },
    contextKey: '',
    polishEpoch: 0,
    polishing: false,
    polishedContextKey: '',
    polishedDraftsById: new Map(),
    notice: '',
    lastInsertedDraft: null,
    pendingConfirmHintId: null,
    pendingConfirmTextareaSnapshot: null,
  };

  let styleEl = null;
  let rootEl = null;
  let toggleBtn = null;
  let toggleCaretEl = null;
  let panelEl = null;
  let panelTopEl = null;
  let lagBadgeEl = null;
  let polishBtn = null;
  let refreshBtn = null;
  let bodyEl = null;
  let noticeEl = null;

  function resolveApi() {
    return hostWin.ChronoWeaveAPI ?? globalThis.ChronoWeaveAPI ?? null;
  }

  function resolveGenerateRaw() {
    if (typeof generateRaw === 'function') return generateRaw;
    if (typeof globalThis.generateRaw === 'function') return globalThis.generateRaw;
    if (typeof hostWin.generateRaw === 'function') return hostWin.generateRaw;
    if (typeof hostWin.TavernHelper?.generateRaw === 'function') {
      return hostWin.TavernHelper.generateRaw.bind(hostWin.TavernHelper);
    }
    return null;
  }

  function getTextarea() {
    return hostDoc.querySelector('#send_textarea');
  }

  function makeContextKey(meta) {
    return `${meta.chatId ?? ''}::${meta.branchSignature ?? ''}::${meta.revision ?? -1}`;
  }

  function resetOverwriteConfirm() {
    state.pendingConfirmHintId = null;
    state.pendingConfirmTextareaSnapshot = null;
  }

  function invalidatePolishCache() {
    state.polishEpoch += 1;
    state.polishing = false;
    state.polishedContextKey = '';
    state.polishedDraftsById.clear();
  }

  function invalidateForContextChange({ clearChatDraft = false } = {}) {
    invalidatePolishCache();
    resetOverwriteConfirm();
    if (clearChatDraft) {
      state.lastInsertedDraft = null;
      state.notice = '';
    } else {
      clearNoticeIfOverwrite();
    }
    state.hints = [];
    state.contextKey = '';
    state.meta = { chatId: '', branchSignature: '', revision: -1 };
    state.asOfFloor = -1;
    state.latestExtractedFloor = -1;
    state.extractionCurrent = true;
    state.status = 'refreshing';
    state.statusMessage = TEXT.refreshingPerspective;
    render();
  }

  function readLiveActionHintsSnapshot(api) {
    if (!api || typeof api.forPlayer !== 'function') return null;
    const player = api.forPlayer();
    if (!player?.cognition || typeof player.cognition.getActionHints !== 'function') {
      return null;
    }
    const snap = player.cognition.getActionHints();
    if (!snap || typeof snap !== 'object') return null;
    return {
      player,
      snap,
      hints: normalizeHints(snap.data?.hints),
    };
  }

  function isLiveSnapshotMatchingMeta(liveSnap, meta) {
    return (
      Boolean(liveSnap) &&
      liveSnap.chatId === meta.chatId &&
      liveSnap.branchSignature === meta.branchSignature &&
      liveSnap.revision === meta.revision
    );
  }

  function areHintsMatching(currentHints, liveHints) {
    if (currentHints.length !== liveHints.length) return false;
    for (let i = 0; i < currentHints.length; i += 1) {
      if (
        currentHints[i].id !== liveHints[i].id ||
        currentHints[i].draft !== liveHints[i].draft
      ) {
        return false;
      }
    }
    return true;
  }

  function clearNoticeIfOverwrite() {
    if (state.notice === TEXT.overwriteGuard) {
      state.notice = '';
    }
  }

  function getDisplayedDraft(hint) {
    if (
      state.polishedContextKey === state.contextKey &&
      state.polishedDraftsById.has(hint.id)
    ) {
      return state.polishedDraftsById.get(hint.id);
    }
    return hint.draft;
  }

  function isHintPolished(hint) {
    return (
      state.polishedContextKey === state.contextKey &&
      state.polishedDraftsById.has(hint.id)
    );
  }

  function buildDom() {
    styleEl = hostDoc.createElement('style');
    styleEl.id = STYLE_ID;
    styleEl.textContent = CSS_TEXT;
    (hostDoc.head || hostDoc.documentElement).appendChild(styleEl);

    rootEl = hostDoc.createElement('div');
    rootEl.id = ROOT_ID;
    rootEl.setAttribute('role', 'region');
    rootEl.setAttribute('aria-label', 'ChronoWeave 行动草稿条');

    const headerEl = hostDoc.createElement('div');
    headerEl.className = 'cw-ab-header';

    toggleBtn = hostDoc.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'cw-ab-pill';
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.setAttribute('aria-controls', PANEL_ID);

    toggleCaretEl = hostDoc.createElement('span');
    toggleCaretEl.className = 'cw-ab-pill-caret';
    toggleCaretEl.setAttribute('aria-hidden', 'true');
    toggleCaretEl.textContent = '▸';

    const toggleLabelEl = hostDoc.createElement('span');
    toggleLabelEl.textContent = TEXT.toggleLabel;

    toggleBtn.appendChild(toggleCaretEl);
    toggleBtn.appendChild(toggleLabelEl);
    toggleBtn.addEventListener('click', () => {
      state.expanded = !state.expanded;
      if (state.expanded) {
        refreshData();
      } else {
        resetOverwriteConfirm();
        clearNoticeIfOverwrite();
        render();
      }
    });

    headerEl.appendChild(toggleBtn);
    rootEl.appendChild(headerEl);

    panelEl = hostDoc.createElement('div');
    panelEl.id = PANEL_ID;
    panelEl.className = 'cw-ab-panel';
    panelEl.hidden = true;

    panelTopEl = hostDoc.createElement('div');
    panelTopEl.className = 'cw-ab-panel-top';

    lagBadgeEl = hostDoc.createElement('span');
    lagBadgeEl.className = 'cw-ab-lag-badge';
    lagBadgeEl.hidden = true;

    const toolsEl = hostDoc.createElement('div');
    toolsEl.className = 'cw-ab-tools';

    polishBtn = hostDoc.createElement('button');
    polishBtn.type = 'button';
    polishBtn.className = 'cw-ab-tool-btn cw-ab-tool-btn--polish';
    polishBtn.textContent = TEXT.polishButton;
    polishBtn.hidden = true;
    polishBtn.addEventListener('click', () => {
      void handlePolishClick();
    });

    refreshBtn = hostDoc.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'cw-ab-tool-btn';
    refreshBtn.textContent = TEXT.refreshButton;
    refreshBtn.addEventListener('click', () => {
      state.notice = '';
      resetOverwriteConfirm();
      refreshData();
    });

    toolsEl.appendChild(polishBtn);
    toolsEl.appendChild(refreshBtn);

    panelTopEl.appendChild(lagBadgeEl);
    panelTopEl.appendChild(toolsEl);

    bodyEl = hostDoc.createElement('div');
    noticeEl = hostDoc.createElement('div');
    noticeEl.className = 'cw-ab-notice';
    noticeEl.hidden = true;

    panelEl.appendChild(panelTopEl);
    panelEl.appendChild(bodyEl);
    panelEl.appendChild(noticeEl);
    rootEl.appendChild(panelEl);

    rootEl.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.expanded) {
        state.expanded = false;
        resetOverwriteConfirm();
        clearNoticeIfOverwrite();
        render();
        toggleBtn.focus();
      }
    });
  }

  function ensureMounted() {
    if (disposed || !rootEl) return;
    const formSheld = hostDoc.getElementById('form_sheld');
    const sendForm = hostDoc.getElementById('send_form');

    if (formSheld) {
      rootEl.classList.remove('cw-ab--floating');
      if (rootEl.parentNode !== formSheld || formSheld.firstElementChild !== rootEl) {
        formSheld.prepend(rootEl);
      }
      return;
    }

    if (sendForm && sendForm.parentNode) {
      rootEl.classList.remove('cw-ab--floating');
      if (rootEl.parentNode !== sendForm.parentNode || rootEl.nextSibling !== sendForm) {
        sendForm.parentNode.insertBefore(rootEl, sendForm);
      }
      return;
    }

    if (hostDoc.body) {
      rootEl.classList.add('cw-ab--floating');
      if (rootEl.parentNode !== hostDoc.body) {
        hostDoc.body.appendChild(rootEl);
      }
    }
  }

  function applyDraftToTextarea(textarea, draftText) {
    isApplyingDraft = true;
    try {
      textarea.value = draftText;
      const EventCtor = hostWin.Event || Event;
      textarea.dispatchEvent(new EventCtor('input', { bubbles: true }));
      textarea.dispatchEvent(new EventCtor('change', { bubbles: true }));
      textarea.focus();
      try {
        textarea.setSelectionRange(draftText.length, draftText.length);
      } catch {
        // 忽略非标准聚焦场景的光标定位失败
      }
      state.lastInsertedDraft = draftText;
    } finally {
      isApplyingDraft = false;
    }
  }

  function handleHintClick(hint) {
    if (disposed || state.status !== 'ready') return;

    const api = boundApi || resolveApi();
    try {
      const live = readLiveActionHintsSnapshot(api);
      const stillValid =
        Boolean(live) &&
        isLiveSnapshotMatchingMeta(live.snap, state.meta) &&
        live.hints.some((item) => item.id === hint.id && item.draft === hint.draft);
      if (!stillValid) {
        refreshData();
        return;
      }
    } catch {
      refreshData();
      return;
    }

    const textarea = getTextarea();
    if (!textarea) {
      state.notice = TEXT.textareaMissing;
      render();
      return;
    }

    const draftText = getDisplayedDraft(hint);
    const currentValue = typeof textarea.value === 'string' ? textarea.value : '';
    const isEmpty = currentValue.trim().length === 0;
    const isOwnLastDraft =
      state.lastInsertedDraft !== null && currentValue === state.lastInsertedDraft;

    if (isEmpty || isOwnLastDraft) {
      resetOverwriteConfirm();
      state.notice = '';
      applyDraftToTextarea(textarea, draftText);
      render();
      return;
    }

    if (
      state.pendingConfirmHintId === hint.id &&
      state.pendingConfirmTextareaSnapshot === currentValue
    ) {
      resetOverwriteConfirm();
      state.notice = '';
      applyDraftToTextarea(textarea, draftText);
      render();
      return;
    }

    state.pendingConfirmHintId = hint.id;
    state.pendingConfirmTextareaSnapshot = currentValue;
    state.notice = TEXT.overwriteGuard;
    render();
  }

  function clearChildren(el) {
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function render() {
    if (disposed || !rootEl) return;
    ensureMounted();

    toggleBtn.setAttribute('aria-expanded', state.expanded ? 'true' : 'false');
    panelEl.hidden = !state.expanded;

    if (!state.expanded) return;

    const showLag = state.status === 'ready' && !state.extractionCurrent;
    lagBadgeEl.hidden = !showLag;
    lagBadgeEl.textContent = showLag
      ? state.latestExtractedFloor >= 0
        ? `基于截至 f${state.latestExtractedFloor} 记忆（最新楼层尚未抽取）`
        : TEXT.noExtractedMemoryLag
      : '';

    const canPolish =
      state.status === 'ready' && state.hints.length > 0 && Boolean(resolveGenerateRaw());
    polishBtn.hidden = !canPolish;
    polishBtn.disabled = !canPolish || state.polishing;
    polishBtn.textContent = state.polishing ? TEXT.polishingButton : TEXT.polishButton;

    clearChildren(bodyEl);

    if (state.status !== 'ready') {
      const emptyEl = hostDoc.createElement('div');
      emptyEl.className = 'cw-ab-empty';
      emptyEl.textContent = state.statusMessage;
      bodyEl.appendChild(emptyEl);
    } else if (state.hints.length === 0) {
      const emptyEl = hostDoc.createElement('div');
      emptyEl.className = 'cw-ab-empty';
      emptyEl.textContent = TEXT.emptyHints;
      bodyEl.appendChild(emptyEl);
    } else {
      const cardsEl = hostDoc.createElement('div');
      cardsEl.className = 'cw-ab-cards';

      for (const hint of state.hints) {
        const draftText = getDisplayedDraft(hint);
        const awaitingConfirm = state.pendingConfirmHintId === hint.id;
        const cardBtn = hostDoc.createElement('button');
        cardBtn.type = 'button';
        cardBtn.className = awaitingConfirm ? 'cw-ab-card cw-ab-card--confirm' : 'cw-ab-card';
        cardBtn.title = draftText;

        const headEl = hostDoc.createElement('div');
        headEl.className = 'cw-ab-card-head';

        const kindEl = hostDoc.createElement('span');
        const safeKind = typeof hint.kind === 'string' ? hint.kind : '';
        kindEl.className = KIND_LABELS[safeKind]
          ? `cw-ab-kind cw-ab-kind--${safeKind}`
          : 'cw-ab-kind';
        kindEl.textContent = KIND_LABELS[safeKind] || safeKind || '线索';

        const labelEl = hostDoc.createElement('span');
        labelEl.className = 'cw-ab-label';
        labelEl.textContent = hint.label;

        headEl.appendChild(kindEl);
        headEl.appendChild(labelEl);

        if (awaitingConfirm) {
          const confirmTag = hostDoc.createElement('span');
          confirmTag.className = 'cw-ab-tag';
          confirmTag.textContent = TEXT.confirmAgainTag;
          headEl.appendChild(confirmTag);
        } else if (isHintPolished(hint)) {
          const polishedTag = hostDoc.createElement('span');
          polishedTag.className = 'cw-ab-tag';
          polishedTag.textContent = TEXT.polishedTag;
          headEl.appendChild(polishedTag);
        }

        const draftEl = hostDoc.createElement('div');
        draftEl.className = 'cw-ab-draft';
        draftEl.textContent = draftText;

        cardBtn.appendChild(headEl);
        cardBtn.appendChild(draftEl);
        cardBtn.addEventListener('click', () => handleHintClick(hint));
        cardsEl.appendChild(cardBtn);
      }

      bodyEl.appendChild(cardsEl);
    }

    if (state.notice) {
      noticeEl.hidden = false;
      noticeEl.textContent = state.notice;
    } else {
      noticeEl.hidden = true;
      noticeEl.textContent = '';
    }
  }

  function unbindApi() {
    for (const unsub of apiUnsubs) {
      try {
        unsub();
      } catch {
        // 忽略已销毁 API 的退订异常
      }
    }
    apiUnsubs = [];
    boundApi = null;
  }

  function setApiMissingState() {
    unbindApi();
    invalidatePolishCache();
    resetOverwriteConfirm();
    state.status = 'api_missing';
    state.statusMessage = TEXT.apiMissing;
    state.hints = [];
    state.asOfFloor = -1;
    state.latestExtractedFloor = -1;
    state.extractionCurrent = true;
    state.meta = { chatId: '', branchSignature: '', revision: -1 };
    state.contextKey = '';
  }

  function normalizeHints(rawHints) {
    if (!Array.isArray(rawHints)) return [];
    const result = [];
    for (const item of rawHints) {
      if (!item || typeof item !== 'object') continue;
      const draft = typeof item.draft === 'string' ? item.draft.trim() : '';
      const label = typeof item.label === 'string' ? item.label.trim() : '';
      if (!draft) continue;
      result.push({
        id: typeof item.id === 'string' && item.id ? item.id : `hint-${result.length}`,
        kind: typeof item.kind === 'string' ? item.kind : '',
        label: label || draft.slice(0, 18),
        draft,
      });
      if (result.length >= MAX_HINTS) break;
    }
    return result;
  }

  function refreshData() {
    if (disposed) return;

    const api = boundApi || resolveApi();
    if (!api) {
      setApiMissingState();
      render();
      return;
    }

    if (api !== boundApi) {
      bindApi(api);
    }

    // 安全铁律：只允许调用 api.forPlayer()，绝不降级调用导演门面
    if (typeof api.forPlayer !== 'function') {
      invalidatePolishCache();
      state.status = 'upgrade_required';
      state.statusMessage = TEXT.noForPlayer;
      state.hints = [];
      state.asOfFloor = -1;
      state.latestExtractedFloor = -1;
      state.extractionCurrent = true;
      render();
      return;
    }

    try {
      const player = api.forPlayer();
      if (!player || !player.cognition || typeof player.cognition.getActionHints !== 'function') {
        invalidatePolishCache();
        state.status = 'upgrade_required';
        state.statusMessage = TEXT.noForPlayer;
        state.hints = [];
        state.asOfFloor = -1;
        state.latestExtractedFloor = -1;
        state.extractionCurrent = true;
        render();
        return;
      }

      const snap = player.cognition.getActionHints();
      const data = snap?.data ?? null;
      const nextMeta = {
        chatId: typeof snap?.chatId === 'string' ? snap.chatId : '',
        branchSignature: typeof snap?.branchSignature === 'string' ? snap.branchSignature : '',
        revision: typeof snap?.revision === 'number' ? snap.revision : -1,
      };
      const nextContextKey = makeContextKey(nextMeta);
      const chatSwitched = state.meta.chatId !== nextMeta.chatId;

      if (nextContextKey !== state.contextKey) {
        invalidatePolishCache();
        resetOverwriteConfirm();
        clearNoticeIfOverwrite();
      }
      if (chatSwitched) {
        state.lastInsertedDraft = null;
        state.notice = '';
      }

      state.status = 'ready';
      state.statusMessage = '';
      state.meta = nextMeta;
      state.contextKey = nextContextKey;
      state.asOfFloor = typeof data?.asOfFloor === 'number' ? data.asOfFloor : -1;
      state.latestExtractedFloor =
        typeof data?.latestExtractedFloor === 'number' ? data.latestExtractedFloor : -1;
      state.extractionCurrent = data?.extractionCurrent !== false;
      state.hints = normalizeHints(data?.hints);
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : undefined;
      invalidatePolishCache();
      resetOverwriteConfirm();
      state.hints = [];
      state.asOfFloor = -1;
      state.latestExtractedFloor = -1;
      state.extractionCurrent = true;

      if (code === 'DISPOSED') {
        setApiMissingState();
      } else if (code === 'NOT_FOUND' || code === 'NO_ACTIVE_CHAT') {
        state.status = 'no_player';
        state.statusMessage = TEXT.noPlayerOrMemory;
      } else if (code === 'NOT_READY') {
        state.status = 'not_ready';
        state.statusMessage = TEXT.ambiguousPerspective;
      } else {
        state.status = 'error';
        const detail = err && typeof err.message === 'string' ? err.message : '未知错误';
        state.statusMessage = `读取行动线索失败：${detail}`;
      }
    }

    render();
  }

  function scheduleRefresh(delayMs = REFRESH_DEBOUNCE_MS) {
    if (disposed) return;
    if (refreshTimer !== null) {
      hostWin.clearTimeout(refreshTimer);
    }
    refreshTimer = hostWin.setTimeout(() => {
      refreshTimer = null;
      refreshData();
    }, delayMs);
  }

  function bindApi(api) {
    if (!api || disposed) return;
    unbindApi();
    boundApi = api;

    if (api.events && typeof api.events.on === 'function') {
      const onInvalidateAndRefresh = (eventName) => () => {
        if (eventName === 'chat_changed') {
          invalidateForContextChange({ clearChatDraft: true });
        } else {
          invalidatePolishCache();
        }
        scheduleRefresh();
      };

      const subscribedEvents = [
        'graph_updated',
        'chat_changed',
        'stage_compiled',
        'covenants_updated',
        'ready',
      ];

      for (const evName of subscribedEvents) {
        try {
          const unsub = api.events.on(evName, onInvalidateAndRefresh(evName));
          if (typeof unsub === 'function') apiUnsubs.push(unsub);
        } catch (err) {
          if (err && err.code === 'DISPOSED') {
            setApiMissingState();
            return;
          }
        }
      }

      try {
        const unsubDisposed = api.events.on('disposed', () => {
          if (boundApi !== api) return;
          setApiMissingState();
          render();
        });
        if (typeof unsubDisposed === 'function') apiUnsubs.push(unsubDisposed);
      } catch {
        // 忽略已卸载状态
      }
    }

    if (typeof api.isReady === 'function' && typeof api.ready === 'function') {
      try {
        if (!api.isReady()) {
          void api
            .ready()
            .then(() => {
              if (!disposed && boundApi === api) scheduleRefresh(0);
            })
            .catch(() => {
              // 忽略等待期间被卸载的情况
            });
        }
      } catch {
        // 忽略已卸载状态
      }
    }
  }

  function collectRecentPublicAtoms(player) {
    try {
      if (!player?.memory || typeof player.memory.listEvents !== 'function') return [];
      const snap = player.memory.listEvents();
      const events = Array.isArray(snap?.data) ? snap.data : [];
      const sorted = events
        .filter((ev) => ev && typeof ev.atom === 'string' && ev.atom.trim().length > 0)
        .slice()
        .sort((a, b) => {
          const floorDiff = (a.floorId ?? -1) - (b.floorId ?? -1);
          if (floorDiff !== 0) return floorDiff;
          return (a.sequence ?? 0) - (b.sequence ?? 0);
        });
      return sorted.slice(-2).map((ev) => ev.atom.trim().slice(0, 140));
    } catch {
      return [];
    }
  }

  function parsePolishedDrafts(rawOutput, expectedCount) {
    const rawText =
      typeof rawOutput === 'string'
        ? rawOutput
        : typeof rawOutput?.text === 'string'
          ? rawOutput.text
          : typeof rawOutput?.content === 'string'
            ? rawOutput.content
            : '';

    const trimmed = rawText.trim();
    if (!trimmed) return null;

    // 容错剥离 markdown code fence
    const stripped = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    let parsed = null;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      const start = stripped.indexOf('{');
      const end = stripped.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          parsed = JSON.parse(stripped.slice(start, end + 1));
        } catch {
          return null;
        }
      } else {
        return null;
      }
    }

    if (!parsed || !Array.isArray(parsed.drafts) || parsed.drafts.length !== expectedCount) {
      return null;
    }

    const drafts = [];
    for (const item of parsed.drafts) {
      if (typeof item !== 'string' || !item.trim()) return null;
      drafts.push(item.trim());
    }
    return drafts;
  }

  async function handlePolishClick() {
    if (disposed || state.polishing || state.status !== 'ready' || state.hints.length === 0) return;

    const genRaw = resolveGenerateRaw();
    const api = boundApi || resolveApi();
    if (!genRaw || !api || typeof api.forPlayer !== 'function') return;

    let live;
    try {
      live = readLiveActionHintsSnapshot(api);
      if (
        !live ||
        !isLiveSnapshotMatchingMeta(live.snap, state.meta) ||
        !areHintsMatching(state.hints, live.hints)
      ) {
        refreshData();
        return;
      }
    } catch {
      refreshData();
      return;
    }

    const reqHints = state.hints.map((h) => ({
      id: h.id,
      label: h.label,
      draft: h.draft,
    }));
    const recentAtoms = collectRecentPublicAtoms(live.player);

    const reqEpoch = state.polishEpoch;
    const reqMeta = { ...state.meta };
    const reqContextKey = state.contextKey;

    state.polishing = true;
    state.notice = '';
    render();

    const userPayload = JSON.stringify(
      {
        recentKnownEvents: recentAtoms,
        hints: reqHints.map((h) => ({ label: h.label, draft: h.draft })),
      },
      null,
      2,
    );

    try {
      const response = await genRaw({
        ordered_prompts: [
          { role: 'system', content: POLISH_SYSTEM_PROMPT },
          { role: 'user', content: userPayload },
        ],
        should_stream: false,
        should_silence: true,
      });

      if (disposed || reqEpoch !== state.polishEpoch || state.contextKey !== reqContextKey) {
        return;
      }

      // 二次校验当前受限视角快照元信息，防止切聊天 / 切 Swipe / 图谱更新后的竞态回填
      if (boundApi !== api) {
        state.polishing = false;
        render();
        return;
      }
      try {
        const postLive = readLiveActionHintsSnapshot(api);
        if (
          !postLive ||
          !isLiveSnapshotMatchingMeta(postLive.snap, reqMeta) ||
          !areHintsMatching(reqHints, postLive.hints)
        ) {
          state.polishing = false;
          render();
          return;
        }
      } catch {
        state.polishing = false;
        render();
        return;
      }

      const currentIds = state.hints.map((h) => h.id);
      if (
        currentIds.length !== reqHints.length ||
        currentIds.some((id, idx) => id !== reqHints[idx].id)
      ) {
        return;
      }

      const polishedList = parsePolishedDrafts(response, reqHints.length);
      state.polishing = false;

      if (!polishedList) {
        state.notice = TEXT.polishParseError;
        render();
        return;
      }

      const nextMap = new Map();
      for (let i = 0; i < reqHints.length; i += 1) {
        nextMap.set(reqHints[i].id, polishedList[i]);
      }
      state.polishedDraftsById = nextMap;
      state.polishedContextKey = reqContextKey;
      resetOverwriteConfirm();
      state.notice = '';
      render();
    } catch {
      if (disposed || reqEpoch !== state.polishEpoch || state.contextKey !== reqContextKey) {
        return;
      }
      state.polishing = false;
      state.notice = TEXT.polishRequestError;
      render();
    }
  }

  function bindHostListeners() {
    const onApiReady = (event) => {
      const api = event?.detail ?? resolveApi();
      if (!api) return;
      bindApi(api);
      invalidatePolishCache();
      scheduleRefresh(0);
    };
    const onApiDisposed = () => {
      setApiMissingState();
      render();
    };
    const onTextareaInput = (event) => {
      if (isApplyingDraft) return;
      const target = event?.target;
      if (!target || target.id !== 'send_textarea') return;
      if (state.lastInsertedDraft !== null && target.value !== state.lastInsertedDraft) {
        state.lastInsertedDraft = null;
      }
      if (state.pendingConfirmHintId !== null || state.notice === TEXT.overwriteGuard) {
        resetOverwriteConfirm();
        clearNoticeIfOverwrite();
        render();
      }
    };

    hostWin.addEventListener('chronoweave:api-ready', onApiReady);
    hostWin.addEventListener('chronoweave:api-disposed', onApiDisposed);
    hostDoc.addEventListener('input', onTextareaInput, true);

    hostCleanups.push(() => {
      hostWin.removeEventListener('chronoweave:api-ready', onApiReady);
      hostWin.removeEventListener('chronoweave:api-disposed', onApiDisposed);
      hostDoc.removeEventListener('input', onTextareaInput, true);
    });

    // 兼容监听酒馆助手（Tavern Helper）事件：切换 Swipe / 删楼 / 切聊天时立刻作废过期润色并刷新
    const eventOnFn =
      typeof eventOn === 'function'
        ? eventOn
        : typeof hostWin.eventOn === 'function'
          ? hostWin.eventOn
          : typeof hostWin.TavernHelper?.eventOn === 'function'
            ? hostWin.TavernHelper.eventOn.bind(hostWin.TavernHelper)
            : null;
    const eventOffFn =
      typeof eventRemoveListener === 'function'
        ? eventRemoveListener
        : typeof hostWin.eventRemoveListener === 'function'
          ? hostWin.eventRemoveListener
          : typeof hostWin.TavernHelper?.eventRemoveListener === 'function'
            ? hostWin.TavernHelper.eventRemoveListener.bind(hostWin.TavernHelper)
            : null;
    const tavernEventsObj =
      typeof tavern_events !== 'undefined'
        ? tavern_events
        : hostWin.tavern_events ??
          hostWin.SillyTavern?.getContext?.()?.eventTypes ??
          hostWin.SillyTavern?.getContext?.()?.event_types ??
          null;

    const watchedKeys = ['MESSAGE_SWIPED', 'CHAT_CHANGED', 'MESSAGE_DELETED'];
    const createContextChangeHandler = (key) => () => {
      invalidateForContextChange({ clearChatDraft: key === 'CHAT_CHANGED' });
      scheduleRefresh();
    };

    if (eventOnFn && tavernEventsObj) {
      for (const key of watchedKeys) {
        const eventType = tavernEventsObj[key];
        if (!eventType) continue;
        const handler = createContextChangeHandler(key);
        try {
          const handle = eventOnFn(eventType, handler);
          hostCleanups.push(() => {
            try {
              if (typeof handle === 'function') handle();
              else if (handle && typeof handle.stop === 'function') handle.stop();
            } catch {
              // 忽略句柄释放异常
            }
            if (eventOffFn) {
              try {
                eventOffFn(eventType, handler);
              } catch {
                // 忽略退订异常
              }
            }
          });
        } catch {
          // 忽略单个宿主事件注册失败
        }
      }
    } else {
      const eventSource = hostWin.SillyTavern?.getContext?.()?.eventSource;
      if (eventSource && typeof eventSource.on === 'function' && tavernEventsObj) {
        for (const key of watchedKeys) {
          const eventType = tavernEventsObj[key];
          if (!eventType) continue;
          const handler = createContextChangeHandler(key);
          try {
            eventSource.on(eventType, handler);
            hostCleanups.push(() => {
              try {
                if (typeof eventSource.removeListener === 'function') {
                  eventSource.removeListener(eventType, handler);
                } else if (typeof eventSource.off === 'function') {
                  eventSource.off(eventType, handler);
                }
              } catch {
                // 忽略退订异常
              }
            });
          } catch {
            // 忽略单个事件注册失败
          }
        }
      }
    }

    // 若脚本运行在酒馆助手同源 iframe 中，iframe 关闭/重载（pagehide / unload）时自动回收宿主 DOM 与监听
    const onSelfUnload = () => cleanup();
    window.addEventListener('pagehide', onSelfUnload);
    window.addEventListener('unload', onSelfUnload);
    hostCleanups.push(() => {
      window.removeEventListener('pagehide', onSelfUnload);
      window.removeEventListener('unload', onSelfUnload);
    });
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;

    if (refreshTimer !== null) {
      hostWin.clearTimeout(refreshTimer);
      refreshTimer = null;
    }

    invalidatePolishCache();
    unbindApi();

    for (const fn of hostCleanups) {
      try {
        fn();
      } catch {
        // 忽略清理异常
      }
    }
    hostCleanups = [];

    rootEl?.remove();
    styleEl?.remove();
    rootEl = null;
    styleEl = null;

    if (hostWin[CLEANUP_KEY] === cleanup) {
      try {
        delete hostWin[CLEANUP_KEY];
      } catch {
        hostWin[CLEANUP_KEY] = undefined;
      }
    }
  }

  hostWin[CLEANUP_KEY] = cleanup;

  function start() {
    if (disposed) return;
    buildDom();
    ensureMounted();
    bindHostListeners();

    const api = resolveApi();
    if (api) {
      bindApi(api);
      refreshData();
    } else {
      setApiMissingState();
      render();
    }
  }

  if (hostDoc.readyState === 'loading') {
    const onReady = () => start();
    hostDoc.addEventListener('DOMContentLoaded', onReady, { once: true });
    hostCleanups.push(() => hostDoc.removeEventListener('DOMContentLoaded', onReady));
  } else {
    start();
  }
})();

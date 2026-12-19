import { render } from 'preact';
import { resolvePreviousExtractableFloor } from '../core/memoryProfile';
import { getHostContext } from '../st/hostBridge';
import {
  isSimulationEnabledForChat,
  type MemoGraphController,
  type MemoGraphRuntimeState,
  type RollRecallMode,
} from '../types';
import { App } from './App';
import { reportControllerError } from './runtimeGuards';
import './theme.css';

const ROOT_ID = 'memograph-root';
const MENU_ITEM_ID = 'memograph-extensions-menu-item';
const SCRIPT_BUTTONS_ID = 'memograph-script-buttons';
const QR_BAR_ID = 'qr--bar';
const MG_QR_BAR_CLASS = 'mg--qr--bar';
const MG_OWNED_ATTR = 'data-mg-owned';
const MG_SCRIPT_BTN_ATTR = 'data-mg-script-btn';
const MG_QR_BUSY_CLASS = 'mg-qr-btn--busy';
const COMBINED_CHECKBOX_ID = 'qr--isCombined';

type QuickButtonId = 'extract' | 'reextract' | 'simulate' | 'rollRecall';

const ROLL_RECALL_BUTTON_META: Record<RollRecallMode, { label: string; title: string }> = {
  rerun: {
    label: '🔁 Roll重召',
    title: '点击切换 Roll 正文记忆策略（当前：每次重新调用）',
  },
  reuse: {
    label: '🔒 Roll沿用',
    title: '点击切换 Roll 正文记忆策略（当前：保持上次记忆）',
  },
  ask: {
    label: '❓ Roll询问',
    title: '点击切换 Roll 正文记忆策略（当前：每次 Roll 询问）',
  },
};

function normalizeRollRecallMode(mode: unknown): RollRecallMode {
  return mode === 'reuse' || mode === 'ask' ? mode : 'rerun';
}

function nextRollRecallMode(mode: RollRecallMode): RollRecallMode {
  if (mode === 'rerun') return 'reuse';
  if (mode === 'reuse') return 'ask';
  return 'rerun';
}

const ASTROLABE_MENU_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke-dasharray="2.2 2.2" opacity="0.72"/><circle cx="12" cy="12" r="5"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/></svg>`;

function isQuickReplyCombined(): boolean {
  const extSettings = getHostContext()?.extensionSettings as
    | { quickReplyV2?: { isCombined?: boolean } }
    | undefined;
  if (typeof extSettings?.quickReplyV2?.isCombined === 'boolean') {
    return extSettings.quickReplyV2.isCombined;
  }
  const checkbox = document.getElementById(COMBINED_CHECKBOX_ID) as HTMLInputElement | null;
  return checkbox?.checked === true;
}

function isQuickButtonVisible(state: MemoGraphRuntimeState, id: QuickButtonId): boolean {
  const quickButtons = state.settings?.quickButtons;
  if (id === 'extract') return quickButtons?.extract !== false;
  if (id === 'reextract') return quickButtons?.reextract !== false;
  if (id === 'rollRecall') return quickButtons?.rollRecall !== false;
  return (
    quickButtons?.simulate !== false &&
    Boolean(state.settings?.simulation) &&
    isSimulationEnabledForChat(state.settings.simulation, state.chatId ?? null)
  );
}

function createScriptButton(
  id: QuickButtonId,
  label: string,
  onActivate: () => void,
): HTMLDivElement {
  const btn = document.createElement('div');
  btn.className = 'qr--button menu_button interactable';
  btn.setAttribute('role', 'button');
  btn.tabIndex = 0;
  btn.setAttribute(MG_SCRIPT_BTN_ATTR, id);
  btn.textContent = label;

  btn.addEventListener('pointerdown', (e: Event) => {
    e.preventDefault();
  });
  btn.addEventListener('click', () => {
    onActivate();
  });
  btn.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onActivate();
    }
  });

  return btn;
}

function createExtensionsMenuItem(controller: MemoGraphController): HTMLDivElement {
  const item = document.createElement('div');
  item.id = MENU_ITEM_ID;
  item.className = 'list-group-item flex-container flexGap5 mg-ext-menu-item';
  item.setAttribute('role', 'button');
  item.tabIndex = 0;

  const icon = document.createElement('span');
  icon.className = 'mg-ext-menu-icon';
  icon.innerHTML = ASTROLABE_MENU_SVG;

  const label = document.createElement('span');
  label.textContent = 'ChronoWeave';

  const badge = document.createElement('span');
  badge.className = 'mg-ext-menu-badge';
  badge.textContent = 'World';

  item.appendChild(icon);
  item.appendChild(label);
  item.appendChild(badge);

  const openWorkbench = () => {
    controller.openWorkbench();
  };

  item.addEventListener('click', openWorkbench);
  item.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openWorkbench();
    }
  });

  return item;
}

export function mountScriptButtons(controller: MemoGraphController): () => void {
  const reportError = (error: unknown) => reportControllerError(controller, error);
  const buttonDefs: Array<{
    id: QuickButtonId;
    label: string;
    busyLabel?: string;
    onActivate: () => void;
  }> = [
    {
      id: 'extract',
      label: '📝 抽取记忆',
      onActivate: () => {
        const { chronicle, settings } = controller.getState();
        const targetFloor = resolvePreviousExtractableFloor(chronicle, settings);
        if (targetFloor !== null) {
          void controller.extractPendingFloors({ floorEnd: targetFloor }).catch(reportError);
        }
      },
    },
    {
      id: 'reextract',
      label: '🔄 同步重抽',
      onActivate: () => {
        const { chronicle, settings } = controller.getState();
        const targetFloor = resolvePreviousExtractableFloor(chronicle, settings);
        if (targetFloor !== null) {
          void controller.reextractFloor(targetFloor).catch(reportError);
        }
      },
    },
    {
      id: 'simulate',
      label: '🌀 推演一拍',
      busyLabel: '⏳ 推演中…',
      onActivate: () => {
        if (controller.getState().simulationJob != null) return;
        void controller.runSimulationStep().catch((err) => {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          reportError(err);
        });
      },
    },
    {
      id: 'rollRecall',
      label: ROLL_RECALL_BUTTON_META.rerun.label,
      onActivate: () => {
        void controller
          .updateSettings((prev) => {
            const currentMode = normalizeRollRecallMode(prev.retrieval?.rollRecallMode);
            return {
              ...prev,
              retrieval: {
                ...prev.retrieval,
                rollRecallMode: nextRollRecallMode(currentMode),
              },
            };
          })
          .catch(reportError);
      },
    },
  ];

  let unmounted = false;
  let syncing = false;
  let containerRef: HTMLElement | null = null;
  let boundCombinedEl: HTMLElement | null = null;
  let observer: MutationObserver | null = null;

  const isElement = (node: Node): node is HTMLElement =>
    typeof (node as HTMLElement).getAttribute === 'function';

  const rescueForeignFromBar = (sourceBar: HTMLElement, targetBar: HTMLElement): void => {
    for (const child of Array.from(sourceBar.childNodes)) {
      if (!isElement(child)) {
        targetBar.appendChild(child);
        continue;
      }
      if (child.id === SCRIPT_BUTTONS_ID) continue;
      if (child.getAttribute(MG_OWNED_ATTR) === 'true') {
        for (const nested of Array.from(child.childNodes)) {
          if (isElement(nested) && nested.id === SCRIPT_BUTTONS_ID) continue;
          targetBar.appendChild(nested);
        }
        continue;
      }
      targetBar.appendChild(child);
    }
  };

  const resolveQrBar = (sendForm: HTMLElement): HTMLElement => {
    const bars = Array.from(sendForm.querySelectorAll('div[id="qr--bar"]')) as HTMLElement[];
    const externalBars = bars.filter((bar) => !bar.classList.contains(MG_QR_BAR_CLASS));
    const mgBars = bars.filter((bar) => bar.classList.contains(MG_QR_BAR_CLASS));

    if (externalBars.length > 0) {
      const hostBar = externalBars[0];
      for (const mgBar of mgBars) {
        rescueForeignFromBar(mgBar, hostBar);
        mgBar.remove();
      }
      return hostBar;
    }

    if (mgBars.length > 0) {
      const primary = mgBars[0];
      for (const extra of mgBars.slice(1)) {
        rescueForeignFromBar(extra, primary);
        extra.remove();
      }
      return primary;
    }

    const created = document.createElement('div');
    created.id = QR_BAR_ID;
    created.className = `${MG_QR_BAR_CLASS} flex-container flexGap5`;
    sendForm.prepend(created);
    return created;
  };

  const resolveTargetParent = (qrBar: HTMLElement, container: HTMLElement): HTMLElement => {
    if (!isQuickReplyCombined()) return qrBar;

    const groups = (Array.from(qrBar.children) as HTMLElement[]).filter(
      (el) =>
        el.classList.contains('qr--buttons') &&
        el !== container &&
        el.id !== SCRIPT_BUTTONS_ID &&
        !container.contains(el),
    );
    const externalGroup = groups.find((el) => el.getAttribute(MG_OWNED_ATTR) !== 'true');
    if (externalGroup) return externalGroup;

    const ownedGroup = groups.find((el) => el.getAttribute(MG_OWNED_ATTR) === 'true');
    if (ownedGroup) return ownedGroup;

    const created = document.createElement('div');
    created.className = 'qr--buttons';
    created.setAttribute(MG_OWNED_ATTR, 'true');
    qrBar.appendChild(created);
    return created;
  };

  const ensureContainer = (visibleDefs: typeof buttonDefs): HTMLElement => {
    let container = document.getElementById(SCRIPT_BUTTONS_ID) ?? containerRef;
    if (!container) {
      container = document.createElement('div');
      container.id = SCRIPT_BUTTONS_ID;
      container.className = 'qr--buttons flex gap-[5px]';
    }
    containerRef = container;

    const visibleIds = new Set<string>(visibleDefs.map((def) => def.id));
    const existingOwn = new Map<string, HTMLElement>();
    const currentOrder: string[] = [];

    for (const child of Array.from(container.children) as HTMLElement[]) {
      const btnId = child.getAttribute(MG_SCRIPT_BTN_ATTR);
      if (!btnId) continue;
      if (!visibleIds.has(btnId) || existingOwn.has(btnId)) {
        child.remove();
      } else {
        existingOwn.set(btnId, child);
        currentOrder.push(btnId);
      }
    }

    const desiredOrder = visibleDefs.map((def) => def.id);
    const orderMatches =
      currentOrder.length === desiredOrder.length &&
      currentOrder.every((id, idx) => id === desiredOrder[idx]);

    if (!orderMatches) {
      for (const def of visibleDefs) {
        const el = existingOwn.get(def.id) ?? createScriptButton(def.id, def.label, def.onActivate);
        container.appendChild(el);
      }
    }

    return container;
  };

  const syncButtonStates = (container: HTMLElement, state: MemoGraphRuntimeState): void => {
    const isSimBusy = state.simulationJob != null;
    const rollMode = normalizeRollRecallMode(state.settings?.retrieval?.rollRecallMode);
    const rollMeta = ROLL_RECALL_BUTTON_META[rollMode];
    for (const child of Array.from(container.children) as HTMLElement[]) {
      const btnId = child.getAttribute(MG_SCRIPT_BTN_ATTR);
      if (btnId === 'rollRecall') {
        if (child.textContent !== rollMeta.label) {
          child.textContent = rollMeta.label;
        }
        if (child.getAttribute('title') !== rollMeta.title) {
          child.setAttribute('title', rollMeta.title);
        }
        continue;
      }
      if (btnId !== 'simulate') continue;
      const def = buttonDefs.find((d) => d.id === 'simulate');
      if (isSimBusy) {
        child.classList.add(MG_QR_BUSY_CLASS);
        child.setAttribute('aria-busy', 'true');
        child.setAttribute('aria-disabled', 'true');
        child.setAttribute('data-mg-busy', 'true');
        if (def?.busyLabel && child.textContent !== def.busyLabel) {
          child.textContent = def.busyLabel;
        }
      } else {
        child.classList.remove(MG_QR_BUSY_CLASS);
        child.setAttribute('aria-busy', 'false');
        child.setAttribute('aria-disabled', 'false');
        child.setAttribute('data-mg-busy', 'false');
        if (def && child.textContent !== def.label) {
          child.textContent = def.label;
        }
      }
    }
  };

  const cleanupEmptyContainers = (scope: ParentNode, exclude?: HTMLElement): void => {
    const ownedList = Array.from(scope.querySelectorAll(`[${MG_OWNED_ATTR}="true"]`)) as HTMLElement[];
    for (const owned of ownedList) {
      if (owned !== exclude && owned.childNodes.length === 0) {
        owned.remove();
      }
    }

    const mgBars = Array.from(scope.querySelectorAll(`.${MG_QR_BAR_CLASS}`)) as HTMLElement[];
    for (const mgBar of mgBars) {
      if (mgBar !== exclude && mgBar.childNodes.length === 0) {
        mgBar.remove();
      }
    }
  };

  const cleanupScriptButtons = (): void => {
    const sendForm = document.getElementById('send_form');
    const scope: ParentNode = sendForm ?? document;
    const container = document.getElementById(SCRIPT_BUTTONS_ID) ?? containerRef;

    if (container) {
      const qrBar =
        (sendForm
          ? ((Array.from(sendForm.querySelectorAll('div[id="qr--bar"]'))[0] as HTMLElement | undefined) ??
              null)
          : null) ?? document.getElementById(QR_BAR_ID);

      for (const child of Array.from(container.childNodes)) {
        if (isElement(child) && child.hasAttribute(MG_SCRIPT_BTN_ATTR)) {
          child.remove();
        } else if (qrBar && qrBar !== container) {
          qrBar.appendChild(child);
        }
      }

      if (container.childNodes.length === 0) {
        container.remove();
        containerRef = null;
      }
    }

    cleanupEmptyContainers(scope);
  };

  const onCombinedChange = () => {
    sync();
  };

  const bindCombinedCheckbox = (): void => {
    const nextEl = document.getElementById(COMBINED_CHECKBOX_ID);
    if (nextEl === boundCombinedEl) return;
    if (boundCombinedEl) {
      boundCombinedEl.removeEventListener('change', onCombinedChange);
    }
    boundCombinedEl = nextEl;
    if (boundCombinedEl) {
      boundCombinedEl.addEventListener('change', onCombinedChange);
    }
  };

  const sync = (): void => {
    if (unmounted || syncing) return;
    syncing = true;
    try {
      bindCombinedCheckbox();

      const state = controller.getState();
      if (!state.settings.enabled) {
        cleanupScriptButtons();
        return;
      }

      const visibleDefs = buttonDefs.filter((def) => isQuickButtonVisible(state, def.id));
      if (visibleDefs.length === 0) {
        cleanupScriptButtons();
        return;
      }

      const sendForm = document.getElementById('send_form');
      if (!sendForm) return;

      const existing = document.getElementById(SCRIPT_BUTTONS_ID);
      if (existing) containerRef = existing;

      const qrBar = resolveQrBar(sendForm);
      const container = ensureContainer(visibleDefs);
      syncButtonStates(container, state);
      const targetParent = resolveTargetParent(qrBar, container);

      if (container.parentNode !== targetParent) {
        targetParent.appendChild(container);
      }

      cleanupEmptyContainers(qrBar, targetParent);
    } finally {
      syncing = false;
    }
  };

  const unsubscribe = controller.subscribe(() => {
    sync();
  });

  if (typeof MutationObserver !== 'undefined' && document.body) {
    observer = new MutationObserver(() => {
      sync();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  sync();

  return () => {
    if (unmounted) return;
    unmounted = true;

    unsubscribe();

    if (observer) {
      observer.disconnect();
      observer = null;
    }

    if (boundCombinedEl) {
      boundCombinedEl.removeEventListener('change', onCombinedChange);
      boundCombinedEl = null;
    }

    syncing = true;
    try {
      cleanupScriptButtons();
    } finally {
      syncing = false;
    }
  };
}

export function mountMemoGraphUI(controller: MemoGraphController): () => void {
  // 1. Mount isolated #memograph-root onto document.body (preserve root ID for compatibility)
  let rootEl = document.getElementById(ROOT_ID);
  if (!rootEl) {
    rootEl = document.createElement('div');
    rootEl.id = ROOT_ID;
    document.body.appendChild(rootEl);
  }
  rootEl.setAttribute('data-mg-theme', controller.getState().settings.theme);

  render(<App controller={controller} />, rootEl);

  // 2. Inject entry into SillyTavern magic wand menu (#extensionsMenu) with deduplication + observer fallback
  const ensureMenuEntry = (): boolean => {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;
    if (document.getElementById(MENU_ITEM_ID)) return true;
    menu.appendChild(createExtensionsMenuItem(controller));
    return true;
  };

  let observer: MutationObserver | null = null;
  if (!ensureMenuEntry() && typeof MutationObserver !== 'undefined' && document.body) {
    observer = new MutationObserver(() => {
      if (ensureMenuEntry() && observer) {
        observer.disconnect();
        observer = null;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // 3. Mount persistent manual action quick buttons into #send_form > #qr--bar
  const unmountScriptButtons = mountScriptButtons(controller);

  // 4. Cleanup callback
  return () => {
    unmountScriptButtons();

    if (observer) {
      observer.disconnect();
      observer = null;
    }
    const existingMenuItem = document.getElementById(MENU_ITEM_ID);
    existingMenuItem?.remove();

    const existingRoot = document.getElementById(ROOT_ID);
    if (existingRoot) {
      render(null, existingRoot);
      existingRoot.remove();
    }
  };
}

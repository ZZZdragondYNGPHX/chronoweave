import { render } from 'preact';
import { getHostContext } from '../st/hostBridge';
import type { MemoGraphController } from '../types';
import { App } from './App';
import './theme.css';

const ROOT_ID = 'memograph-root';
const MENU_ITEM_ID = 'memograph-extensions-menu-item';
const SCRIPT_BUTTONS_ID = 'memograph-script-buttons';
const QR_BAR_ID = 'qr--bar';
const MG_QR_BAR_CLASS = 'mg--qr--bar';
const MG_OWNED_ATTR = 'data-mg-owned';
const MG_SCRIPT_BTN_ATTR = 'data-mg-script-btn';
const COMBINED_CHECKBOX_ID = 'qr--isCombined';

type ErrorReportingController = MemoGraphController & {
  reportError?: (error: unknown) => void;
};

const ASTROLABE_MENU_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke-dasharray="2.2 2.2" opacity="0.72"/><circle cx="12" cy="12" r="5"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/></svg>`;

function reportControllerError(controller: MemoGraphController, error: unknown): void {
  const reporter = (controller as ErrorReportingController).reportError;
  if (typeof reporter === 'function') {
    reporter.call(controller, error);
    return;
  }
  console.error('[MemoGraph]', error);
}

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

function createScriptButton(id: string, label: string, onActivate: () => void): HTMLDivElement {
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
  label.textContent = 'MemoGraph 记忆手稿';

  const badge = document.createElement('span');
  badge.className = 'mg-ext-menu-badge';
  badge.textContent = 'Atlas';

  item.appendChild(icon);
  item.appendChild(label);
  item.appendChild(badge);

  const openAtlas = () => {
    controller.openWorkbench('atlas');
  };

  item.addEventListener('click', openAtlas);
  item.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openAtlas();
    }
  });

  return item;
}

export function mountScriptButtons(controller: MemoGraphController): () => void {
  const reportError = (error: unknown) => reportControllerError(controller, error);
  const buttonDefs: Array<{ id: string; label: string; onActivate: () => void }> = [
    {
      id: 'extract',
      label: '📝 抽取记忆',
      onActivate: () => {
        void controller.extractPendingFloors().catch(reportError);
      },
    },
    {
      id: 'reextract',
      label: '🔄 同步/重抽',
      onActivate: () => {
        const lastFloor = controller.getState().chronicle.length - 1;
        if (lastFloor >= 0) {
          void controller.reextractFloor(lastFloor).catch(reportError);
        }
      },
    },
    {
      id: 'atlas',
      label: '🗺️ 记忆手稿',
      onActivate: () => {
        controller.openWorkbench('atlas');
      },
    },
    {
      id: 'xray',
      label: '🔍 召回透视',
      onActivate: () => {
        controller.openWorkbench('xray');
        void controller.runRecallPreview().catch(reportError);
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

  const ensureContainer = (): HTMLElement => {
    let container = document.getElementById(SCRIPT_BUTTONS_ID) ?? containerRef;
    if (!container) {
      container = document.createElement('div');
      container.id = SCRIPT_BUTTONS_ID;
      container.className = 'qr--buttons flex gap-[5px]';
    }
    containerRef = container;

    for (const def of buttonDefs) {
      const exists = Array.from(container.children).some(
        (child) => child.getAttribute(MG_SCRIPT_BTN_ATTR) === def.id,
      );
      if (!exists) {
        container.appendChild(createScriptButton(def.id, def.label, def.onActivate));
      }
    }

    return container;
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

      if (!controller.getState().settings.enabled) {
        cleanupScriptButtons();
        return;
      }

      const sendForm = document.getElementById('send_form');
      if (!sendForm) return;

      const existing = document.getElementById(SCRIPT_BUTTONS_ID);
      if (existing) containerRef = existing;

      const qrBar = resolveQrBar(sendForm);
      const container = ensureContainer();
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
  // 1. Mount isolated #memograph-root onto document.body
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

  // 3. Mount persistent script buttons into #send_form > #qr--bar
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

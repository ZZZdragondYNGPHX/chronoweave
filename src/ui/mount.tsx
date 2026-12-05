import { render } from 'preact';
import type { MemoGraphController } from '../types';
import { App } from './App';
import './theme.css';

const ROOT_ID = 'memograph-root';
const MENU_ITEM_ID = 'memograph-extensions-menu-item';

const ASTROLABE_MENU_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke-dasharray="2.2 2.2" opacity="0.72"/><circle cx="12" cy="12" r="5"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/></svg>`;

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
  if (!ensureMenuEntry() && document.body) {
    observer = new MutationObserver(() => {
      if (ensureMenuEntry() && observer) {
        observer.disconnect();
        observer = null;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // 3. Cleanup callback
  return () => {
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

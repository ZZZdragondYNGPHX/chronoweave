import { isRestrictedCovenantChat } from './types/settings';
import { createChronoWeaveController } from './runtime/controller';
import { createChronoWeaveAPI } from './runtime/openApi';
import { mountMemoGraphUI } from './ui/mount';
import { HostBridge, type ChatMessage } from './st/hostBridge';
import { disableManagedTruncationRegex, removeManagedTruncationRegex } from './st/truncator';

const controller = createChronoWeaveController();
if (typeof controller.openApiReader === 'function') {
  const api = createChronoWeaveAPI(controller);
  globalThis.ChronoWeaveAPI = api;
  api.events.on('ready', () => {
    if (globalThis.ChronoWeaveAPI === api && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('chronoweave:api-ready', { detail: api }));
    }
  });
  api.events.on('disposed', event => {
    if (globalThis.ChronoWeaveAPI !== api) return;
    Reflect.deleteProperty(globalThis, 'ChronoWeaveAPI');
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('chronoweave:api-disposed', { detail: event }));
  });
}
const generateInterceptor = async (chat: ChatMessage[], _contextSize?: number, abort?: (stopInterceptors: boolean) => void, type?: string) => {
  let stopped = false;
  const stop = (all: boolean) => { stopped ||= all; abort?.(all); };
  const state = controller.getState();
  const restricted = state.settings.enabled && isRestrictedCovenantChat(state.settings.covenant, state.chatId);
  try { await controller.generateInterceptor(chat, type, restricted ? stop : abort); }
  catch (error) {
    const current = controller.getState();
    try { controller.reportError(error); controller.clearMemoryPrompt(); }
    finally {
      if (!stopped && current.settings.enabled && isRestrictedCovenantChat(current.settings.covenant, current.chatId)) stop(true);
    }
  }
};
Object.assign(globalThis, { chronoweaveGenerateInterceptor: generateInterceptor });
let disabled = false;
let unmountUI: (() => void) | null = null;

if (typeof document !== 'undefined') {
  const mount = () => {
    if (disabled) return;
    unmountUI?.();
    unmountUI = mountMemoGraphUI(controller);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true }); else mount();
}
export { controller };
export { createChronoWeaveAPI };
export type { ActorStyleExemplar, RelationshipTrajectory, L2ActorConsolidation, L2ConsolidationSummary } from './core/l2Consolidator';
export * from './types/openApi';
export { createChronoWeaveController } from './runtime/controller';

export function onDisable(): void {
  disabled = true;
  unmountUI?.();
  unmountUI = null;
  disableManagedTruncationRegex(new HostBridge());
  controller.dispose();
}
export function onUninstall(): void {
  disabled = true;
  unmountUI?.();
  unmountUI = null;
  removeManagedTruncationRegex(new HostBridge());
  controller.dispose();
}

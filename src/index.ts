import { createMemoGraphController } from './runtime/controller';
import { mountMemoGraphUI } from './ui/mount';
import { HostBridge, type ChatMessage } from './st/hostBridge';
import { disableManagedTruncationRegex, removeManagedTruncationRegex } from './st/truncator';

const controller = createMemoGraphController();
Object.assign(globalThis, {
  memographGenerateInterceptor: async (chat: ChatMessage[], _contextSize?: number, _abort?: (stopInterceptors: boolean) => void, type?: string) => {
    try { await controller.generateInterceptor(chat, type); }
    catch (error) { controller.reportError(error); controller.clearMemoryPrompt(); }
  },
});
if (typeof document !== 'undefined') {
  const mount = () => { mountMemoGraphUI(controller); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true }); else mount();
}
export { controller };

export function onDisable(): void {
  disableManagedTruncationRegex(new HostBridge());
  controller.dispose();
}
export function onUninstall(): void {
  removeManagedTruncationRegex(new HostBridge());
  controller.dispose();
}

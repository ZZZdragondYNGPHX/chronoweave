import { afterEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ generateInterceptor: vi.fn(), reportError: vi.fn(), clearMemoryPrompt: vi.fn() }));
vi.mock('../src/runtime/controller', () => ({ createMemoGraphController: () => mock }));
vi.mock('../src/ui/mount', () => ({ mountMemoGraphUI: vi.fn() }));
afterEach(() => { vi.clearAllMocks(); delete (globalThis as Record<string, unknown>).memographGenerateInterceptor; vi.resetModules(); });
it('passes the generation type and never aborts body generation on an ordinary interceptor error', async () => {
  await import('../src/index');
  const intercept = (globalThis as typeof globalThis & { memographGenerateInterceptor: (chat: unknown[], context: number, abort: (stop: boolean) => void, type?: string) => Promise<void> }).memographGenerateInterceptor;
  const abort = vi.fn(), chat: unknown[] = [];
  mock.generateInterceptor.mockResolvedValueOnce(undefined);
  await intercept(chat, 8192, abort, 'swipe'); expect(mock.generateInterceptor).toHaveBeenLastCalledWith(chat, 'swipe');
  const error = new Error('副服务故障'); mock.generateInterceptor.mockRejectedValueOnce(error);
  await expect(intercept(chat, 8192, abort, 'continue')).resolves.toBeUndefined();
  expect(mock.reportError).toHaveBeenCalledWith(error); expect(mock.clearMemoryPrompt).toHaveBeenCalledOnce(); expect(abort).not.toHaveBeenCalled();
});

it.each(['onDisable', 'onUninstall'] as const)('synchronously handles the ST %s hook without touching unrelated regex rules', async hook => {
  const dispose = vi.fn(); Object.assign(mock, { dispose });
  const managed = { id: 'memograph-managed-truncate-regex', disabled: false }, unrelated = { id: 'other', disabled: false };
  const extensionSettings = { regex: [managed, unrelated] };
  vi.stubGlobal('SillyTavern', { getContext: () => ({ extensionSettings }) });
  const entry = await import('../src/index'); entry[hook]();
  if (hook === 'onDisable') { expect(extensionSettings.regex).toEqual([managed, unrelated]); expect(managed.disabled).toBe(true); }
  else expect(extensionSettings.regex).toEqual([unrelated]);
  expect(dispose).toHaveBeenCalledOnce(); expect(unrelated.disabled).toBe(false); vi.unstubAllGlobals();
});

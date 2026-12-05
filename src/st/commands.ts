import type { MemoGraphController } from '../types/runtime';
import type { HostBridge } from './hostBridge';

const quickReplies = [
  { label: '📝 抽取记忆', message: '/mg-extract' },
  { label: '🔄 同步/重抽', message: '/mg-reextract' },
  { label: '🗺️ 记忆手稿', message: '/mg-open' },
  { label: '🔍 召回透视', message: '/mg-xray' },
];
export function registerCommands(host: HostBridge, controller: MemoGraphController, onError: (error: unknown) => void): void {
  const context = host.getContext();
  if (!context) return;
  const floor = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : host.chat.length - 1;
  const commands: Record<string, { help: string; run: (value?: unknown) => Promise<string> | string }> = {
    'mg-extract': { help: '异步抽取未处理楼层；可指定楼层号', run: value => { const task = String(value ?? '').trim() ? controller.extractFloor(floor(value)) : controller.extractPendingFloors(); void task.catch(onError); return '记忆抽取已排队'; } },
    'mg-reextract': { help: '重抽指定楼层（默认最后一楼）', run: value => { void controller.reextractFloor(floor(value)).catch(onError); return '记忆重抽已排队'; } },
    'mg-open': { help: '打开 MemoGraph 记忆手稿', run: () => { controller.openWorkbench(); return ''; } },
    'mg-xray': { help: '打开召回透视', run: async () => { controller.openWorkbench('xray'); await controller.runRecallPreview(); return ''; } },
    'mg-status': { help: '显示记忆抽取状态', run: () => { const state = controller.getState(); return `MemoGraph: ${state.chronicle.filter(f => f.status === 'ok').length}/${state.chronicle.length} 楼已抽取，${state.activeJobs.length} 个任务`; } },
  };
  for (const [name, command] of Object.entries(commands)) {
    const callback = async (_args: unknown, value: unknown) => {
      try { return await command.run(value); }
      catch (error) { onError(error); return `MemoGraph: ${String(error)}`; }
    };
    if (context.SlashCommandParser && context.SlashCommand) context.SlashCommandParser.addCommandObject(context.SlashCommand.fromProps({ name, callback, helpString: command.help, returns: 'MemoGraph 操作结果' }));
    else context.registerSlashCommand?.(name, callback, [], command.help);
  }
}
export async function syncQuickReplies(host: HostBridge): Promise<{ ok: boolean; message: string }> {
  const api = (globalThis as typeof globalThis & { quickReplyApi?: { createSet: (name: string, options?: Record<string, unknown>) => unknown; getSetByName?: (name: string) => unknown; createQuickReply: (setName: string, label: string, options: { message: string }) => unknown; updateQuickReply?: (setName: string, label: string, options: { message: string }) => unknown; listQuickReplies?: (setName: string) => string[]; addGlobalSet?: (name: string, isVisible: boolean) => unknown } }).quickReplyApi;
  if (api) {
    const exists = api.getSetByName?.('MemoGraph');
    if (!exists) await api.createSet('MemoGraph', { disableSend: false, injectInput: false, placeBeforeInput: false });
    const previous = api.listQuickReplies?.('MemoGraph') ?? [];
    for (const reply of quickReplies) {
      if (previous.includes(reply.label) && api.updateQuickReply) await api.updateQuickReply('MemoGraph', reply.label, { message: reply.message });
      else if (!previous.includes(reply.label)) await api.createQuickReply('MemoGraph', reply.label, { message: reply.message });
    }
    await api.addGlobalSet?.('MemoGraph', true);
    return { ok: true, message: 'MemoGraph Quick Reply 按钮已同步' };
  }
  if (!host.hasCommand('qr-create')) return { ok: false, message: '未检测到 Quick Reply 扩展或命令未启用' };
  const execute = host.getContext()?.executeSlashCommandsWithOptions;
  if (!execute) return { ok: false, message: '宿主未提供 Quick Reply API 或 Slash Command 执行器' };
  const results = [await execute('/qr-set-create MemoGraph')];
  for (const reply of quickReplies) results.push(await execute(`/qr-create set=MemoGraph label="${reply.label}" ${reply.message}`));
  if (results.some(result => result && typeof result === 'object' && 'isAborted' in result && result.isAborted)) return { ok: false, message: 'Quick Reply 命令执行被中止' };
  return { ok: true, message: 'MemoGraph Quick Reply 按钮已同步' };
}

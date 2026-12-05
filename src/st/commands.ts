import type { MemoGraphController } from '../types/runtime';
import type { HostBridge } from './hostBridge';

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

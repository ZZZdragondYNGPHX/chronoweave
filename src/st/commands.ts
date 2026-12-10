import type { MemoGraphController } from '../types/runtime';
import type { HostBridge } from './hostBridge';

export function registerCommands(host: HostBridge, controller: MemoGraphController, onError: (error: unknown) => void): void {
  const context = host.getContext();
  if (!context) return;
  const floor = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : host.chat.length - 1;
  const commands: Record<string, { help: string; run: (value?: unknown) => Promise<string> | string }> = {
    'cw-extract': { help: 'ChronoWeave：抽取未处理楼层，可指定楼层号', run: value => { const task = String(value ?? '').trim() ? controller.extractFloor(floor(value)) : controller.extractPendingFloors(); void task.catch(onError); return 'ChronoWeave：记忆抽取已排队'; } },
    'cw-reextract': { help: 'ChronoWeave：重抽指定楼层，默认最后一楼', run: value => { void controller.reextractFloor(floor(value)).catch(onError); return 'ChronoWeave：记忆重抽已排队'; } },
    'cw-open': { help: '打开 ChronoWeave 工作台', run: () => { controller.openWorkbench(); return ''; } },
    'cw-xray': { help: 'ChronoWeave：打开召回透视', run: async () => { controller.openWorkbench('xray'); await controller.runRecallPreview(); return ''; } },
    'cw-status': { help: 'ChronoWeave：显示记忆抽取状态', run: () => { const state = controller.getState(); return `ChronoWeave：${state.chronicle.filter(f => f.status === 'ok').length}/${state.chronicle.length} 楼已抽取，${state.activeJobs.length} 个任务`; } },
    'cw-sim': { help: 'ChronoWeave：后台推演；传入正整数天数（如 3d）进行时光跃迁', run: value => {
      const argument = String(value ?? '').trim();
      if (argument && !/^[1-9]\d*d$/i.test(argument)) throw new Error('请使用正整数天数，例如 3d');
      const days = argument ? Number(argument.slice(0, -1)) : undefined;
      if (days !== undefined && !Number.isSafeInteger(days)) throw new Error('天数过大');
      const simSettings = controller.getState().settings.simulation;
      if (!Object.values(simSettings.modules).some(Boolean)) throw new Error('请先在推演策略中启用至少一个推演模块');
      if (days !== undefined && !simSettings.modules.timeProgression) throw new Error('请先在推演策略中启用「时间推进」模块');
      void controller.runSimulationStep(days === undefined ? { mode: 'ripple' } : { mode: 'epoch', timeAdvance: { days } }).catch(onError);
      return 'ChronoWeave：推演已排队';
    } },
  };
  for (const suffix of ['open', 'extract', 'reextract', 'xray', 'status']) commands[`mg-${suffix}`] = commands[`cw-${suffix}`];
  for (const [name, command] of Object.entries(commands)) {
    const callback = async (_args: unknown, value: unknown) => {
      try { return await command.run(value); }
      catch (error) { onError(error); return `ChronoWeave：${String(error)}`; }
    };
    if (context.SlashCommandParser && context.SlashCommand) context.SlashCommandParser.addCommandObject(context.SlashCommand.fromProps({ name, callback, helpString: command.help, returns: 'ChronoWeave 操作结果' }));
    else context.registerSlashCommand?.(name, callback, [], command.help);
  }
}

import type { MemoGraphController } from '../types/runtime';
import type { ActiveCovenantOpportunity, SwipeBranchDiffReport } from '../types/covenant';
import type { HostBridge } from './hostBridge';

const dimensionNames = { facts: '事实', epistemic: '认知', states: '状态', covenants: '默契', simulation: '推演' };
const knowledgeNames: Record<string, string> = { KNOWS: '知情', UNAWARE_OF: '不知情', CONCEALS: '隐瞒', MISBELIEVES: '误信' };
const opportunityNames: Record<ActiveCovenantOpportunity['mode'], string> = {
  initiate: '主动发起', respond: '回应', intercept: '截胡', aftermath_intercepted: '截胡余波', aftermath_missed: '错过余波',
};

function summarizeDiff(report: SwipeBranchDiffReport): string {
  const { floorId, divergences, branches } = report;
  const dimensions = divergences.map(key => dimensionNames[key]).join('、') || '无';
  return [`ChronoWeave：第 ${floorId} 楼，分叉维度：${dimensions}`, ...branches.map(branch => {
    const knowledge = branch.epistemic[0]?.after, world = branch.simulation[0]?.after;
    const details = { facts: '', epistemic: knowledge && (knowledgeNames[knowledge.kind] ?? knowledge.label),
      states: branch.states[0]?.after?.label, covenants: branch.covenants[0]?.after?.title,
      simulation: world?.visibility === 'latent' ? '潜伏中' : world?.observableSummary };
    const changes = divergences.map(key => {
      const detail = details[key]?.replace(/\s+/g, ' ').slice(0, 32);
      return `${dimensionNames[key]}${branch[key].length}${detail ? '·' + detail : ''}`;
    }).join('、');
    const preview = (branch.facts.find(change => change.after)?.after?.atom || branch.text).replace(/\s+/g, ' ').slice(0, 60);
    const status = branch.status === 'ok' ? changes : branch.status === 'stale_edit' ? '正文已变，请重抽' : '暂无有效抽取';
    return `Swipe ${branch.swipeId}${branch.swipeId === report.activeSwipeId ? '（当前）' : ''}：${preview}${status ? `（${status}）` : ''}`;
  })].join('\n');
}

export function registerCommands(host: HostBridge, controller: MemoGraphController, onError: (error: unknown) => void): void {
  const context = host.getContext();
  if (!context) return;
  const floor = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : host.chat.length - 1;
  const openAlerts = () => controller.getState().continuityAlerts?.filter(alert => alert.resolution === 'open').length ?? 0;
  const commands: Record<string, { help: string; run: (value?: unknown) => Promise<string> | string }> = {
    'cw-extract': { help: 'ChronoWeave：抽取未处理楼层，可指定楼层号', run: value => { const task = String(value ?? '').trim() ? controller.extractFloor(floor(value)) : controller.extractPendingFloors(); void task.catch(onError); return 'ChronoWeave：记忆抽取已排队'; } },
    'cw-reextract': { help: 'ChronoWeave：重抽指定楼层，默认最后一楼', run: value => { void controller.reextractFloor(floor(value)).catch(onError); return 'ChronoWeave：记忆重抽已排队'; } },
    'cw-open': { help: '打开 ChronoWeave 工作台', run: () => { controller.openWorkbench(); return ''; } },
    'cw-xray': { help: 'ChronoWeave：打开召回透视', run: async () => { controller.openWorkbench('xray'); await controller.runRecallPreview(); return ''; } },
    'cw-status': { help: 'ChronoWeave：显示记忆抽取状态', run: () => { const state = controller.getState(); return `ChronoWeave：${state.chronicle.filter(f => f.status === 'ok').length}/${state.chronicle.length} 楼已抽取，${state.activeJobs.length} 个任务`; } },
    'cw-covenant': { help: 'ChronoWeave：打开推演中的默契与舞台，查看活跃默契和待处理告警', run: () => {
      controller.setSimulationTab('covenants');
      controller.openWorkbench('simulation');
      const active = [...controller.getState().projectedCovenants?.covenants.values() ?? []]
        .filter(record => !record.vetoed && record.lifecycle !== 'broken' && record.lifecycle !== 'retired');
      return `ChronoWeave：${active.length} 条活跃默契，${openAlerts()} 条待处理哨兵告警`;
    } },
    'cw-stage': { help: 'ChronoWeave：本地预览在场角色、视角与默契契机', run: async () => {
      const stage = await controller.previewCognitiveStage?.();
      if (!stage) return 'ChronoWeave：当前聊天暂无舞台简报';
      const { projectedGraph, projectedCovenants } = controller.getState();
      const name = (id: string) => projectedGraph?.entities.get(id)?.name ?? id;
      const actors = stage.onstageEntityIds.filter(id => projectedGraph?.entities.get(id)?.kind === 'character').map(name);
      const perspective = stage.perspective.mode === 'character' ? `角色视角（${stage.perspective.entityIds?.map(name).join('、')}）` : '全知视角';
      const opportunity = stage.opportunity;
      const cue = opportunity ? `${name(opportunity.actorId)}${opportunityNames[opportunity.mode]}「${projectedCovenants?.covenants.get(opportunity.covenantId)?.title ?? opportunity.covenantId}」` : '无';
      return `ChronoWeave：在场角色：${actors.join('、') || '无'}，${perspective}，默契契机：${cue}，${openAlerts()} 条待处理告警`;
    } },
    'cw-diff': { help: 'ChronoWeave：比较指定楼层的 Swipe，默认最近有多个 Swipe 的楼层', run: async value => {
      const argument = String(value ?? '').trim();
      if (argument && !/^\d+$/.test(argument)) throw new Error('请指定非负整数楼层号');
      const chat = host.chat;
      let floorId = argument ? Number(argument) : chat.length - 1;
      if (!argument) while (floorId >= 0 && (chat[floorId].swipes?.length ?? 0) < 2) floorId--;
      if (floorId < 0) return 'ChronoWeave：没有包含多个 Swipe 的楼层';
      if (!Number.isSafeInteger(floorId) || !chat[floorId]) throw new Error('指定楼层不存在');
      const report = await controller.computeSwipeDiff?.(floorId);
      return report ? summarizeDiff(report) : 'ChronoWeave：暂时无法比较该楼层';
    } },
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

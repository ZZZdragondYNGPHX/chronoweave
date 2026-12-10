import {
  isSimulationEnabledForChat,
  type MemoGraphController,
  type MemoGraphRuntimeState,
} from '../types';

export interface SimulationRunAvailability {
  hasSimPreset: boolean;
  hasAnySimModule: boolean;
  canRunSim: boolean;
  canRunTimeLeap: boolean;
  disabledReason: string | null;
}

export function getSimulationRunAvailability(
  state: MemoGraphRuntimeState,
): SimulationRunAvailability {
  const { settings, chatId, projectedSimulation, chronicle, simulationJob } = state;
  const presetId = settings.simulation.presetId ?? settings.activeExtractPresetId;
  const hasSimPreset = Boolean(
    presetId && settings.llmPresets.some((p) => p.id === presetId),
  );
  const hasAnySimModule = Object.values(settings.simulation.modules).some(Boolean);
  const simEnabledForChat = isSimulationEnabledForChat(settings.simulation, chatId);
  const canRunSim =
    settings.enabled &&
    simEnabledForChat &&
    hasAnySimModule &&
    hasSimPreset &&
    Boolean(projectedSimulation) &&
    chronicle.length > 0 &&
    !simulationJob;
  const canRunTimeLeap = canRunSim && settings.simulation.modules.timeProgression;

  let disabledReason: string | null = null;
  if (!settings.enabled) {
    disabledReason = 'ChronoWeave 插件总开关已停用';
  } else if (!simEnabledForChat) {
    disabledReason = '当前对话未开启世界推演';
  } else if (!hasAnySimModule) {
    disabledReason = '所有推演子模块均已关闭，请先在「推演策略」开启至少一个模块';
  } else if (!hasSimPreset) {
    disabledReason = '请先在「通用 → 模型与渠道」配置副模型渠道';
  } else if (chronicle.length === 0) {
    disabledReason = '当前对话暂无剧情楼层';
  } else if (!projectedSimulation) {
    disabledReason = '世界推演状态尚未加载完成';
  } else if (simulationJob) {
    disabledReason = '正在推演中';
  }

  return {
    hasSimPreset,
    hasAnySimModule,
    canRunSim,
    canRunTimeLeap,
    disabledReason,
  };
}

export function reportControllerError(
  controller: MemoGraphController,
  error: unknown,
): void {
  const reporter = (
    controller as MemoGraphController & { reportError?: (err: unknown) => void }
  ).reportError;
  if (typeof reporter === 'function') {
    reporter.call(controller, error);
    return;
  }
  console.error('[ChronoWeave]', error);
}

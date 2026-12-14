import type { MemoGraphController, MemoGraphRuntimeState } from '../../../types';
import { CompatGuardView } from './CompatGuardView';
import { LogsView } from './LogsView';
import { ModelsChannelsView } from './ModelsChannelsView';
import { StorageBackupView } from './StorageBackupView';

interface GeneralDomainViewProps {
  state: MemoGraphRuntimeState;
  controller: MemoGraphController;
  onOpenRetrievalMode: () => void;
  onOpenWorldSimulationPolicy: () => void;
}

export function GeneralDomainView({
  state,
  controller,
  onOpenRetrievalMode,
  onOpenWorldSimulationPolicy,
}: GeneralDomainViewProps) {
  if (state.generalTab === 'compat') {
    return <CompatGuardView settings={state.settings} controller={controller} />;
  }

  if (state.generalTab === 'storage') {
    return (
      <StorageBackupView
        chatId={state.chatId}
        projectedGraph={state.projectedGraph}
        controller={controller}
      />
    );
  }

  if (state.generalTab === 'logs') {
    return (
      <LogsView
        logs={state.devLogs}
        developer={state.settings.developer}
        controller={controller}
      />
    );
  }

  return (
    <ModelsChannelsView
      chatId={state.chatId}
      settings={state.settings}
      controller={controller}
      onOpenRetrievalMode={onOpenRetrievalMode}
      onOpenWorldSimulationPolicy={onOpenWorldSimulationPolicy}
    />
  );
}

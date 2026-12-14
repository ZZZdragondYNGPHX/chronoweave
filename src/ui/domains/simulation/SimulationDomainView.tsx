import { useState } from 'preact/hooks';
import {
  isSimulationEnabledForChat,
  type MemoGraphController,
  type MemoGraphRuntimeState,
} from '../../../types';
import { CovenantStageView } from './CovenantStageView';
import { SimulationDisabledCard, type SimPerspective } from './SimulationEmptyState';
import { SimulationPolicyView, type SimulationPolicySubView } from './SimulationPolicyView';
import { WorldCastView } from './WorldCastView';
import { WorldEventsView } from './WorldEventsView';
import { WorldSandboxView } from './WorldSandboxView';

interface SimulationDomainViewProps {
  state: MemoGraphRuntimeState;
  controller: MemoGraphController;
  pendingPolicySubView?: SimulationPolicySubView | null;
  onConsumePendingPolicySubView?: () => void;
}

export function SimulationDomainView({
  state,
  controller,
  pendingPolicySubView,
  onConsumePendingPolicySubView,
}: SimulationDomainViewProps) {
  const [perspective, setPerspective] = useState<SimPerspective>('player');
  const simEnabledForChat = isSimulationEnabledForChat(state.settings.simulation, state.chatId);

  if (state.simulationTab === 'policy') {
    return (
      <SimulationPolicyView
        state={state}
        controller={controller}
        onGoModels={() => controller.setGeneralTab('models')}
        pendingSubView={pendingPolicySubView}
        onConsumePendingSubView={onConsumePendingPolicySubView}
      />
    );
  }

  if (state.simulationTab === 'covenants') {
    return (
      <CovenantStageView
        state={state}
        controller={controller}
        perspective={perspective}
        onPerspectiveChange={setPerspective}
      />
    );
  }

  if (!simEnabledForChat) {
    return (
      <SimulationDisabledCard
        chatId={state.chatId}
        simulation={state.settings.simulation}
        controller={controller}
        onGoPolicy={() => controller.setSimulationTab('policy')}
      />
    );
  }

  if (state.simulationTab === 'cast') {
    return (
      <WorldCastView
        state={state}
        controller={controller}
        perspective={perspective}
        onPerspectiveChange={setPerspective}
      />
    );
  }

  if (state.simulationTab === 'events') {
    return (
      <WorldEventsView
        state={state}
        controller={controller}
        perspective={perspective}
        onPerspectiveChange={setPerspective}
      />
    );
  }

  return (
    <WorldSandboxView
      state={state}
      controller={controller}
      perspective={perspective}
      onPerspectiveChange={setPerspective}
      onGoModels={() => controller.setGeneralTab('models')}
    />
  );
}

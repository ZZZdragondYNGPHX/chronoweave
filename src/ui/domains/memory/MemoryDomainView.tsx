import { useMemo } from 'preact/hooks';
import { sliceProjectedGraphAsOfFloor } from '../../../core/temporal';
import type { MemoGraphController, MemoGraphRuntimeState } from '../../../types';
import { ChronicleView } from '../../components/ChronicleView';
import { GraphCanvas, type GraphSelection } from '../../components/GraphCanvas';
import { NodeInspector } from '../../components/NodeInspector';
import { RecallXRayView } from '../../components/RecallXRayView';
import { TimeScrubber } from '../../components/TimeScrubber';
import { MemoryRulesView, type MemoryRuleSegment } from './MemoryRulesView';

interface MemoryDomainViewProps {
  state: MemoGraphRuntimeState;
  controller: MemoGraphController;
  selection: GraphSelection;
  onSelect: (sel: GraphSelection) => void;
  scrubberFloor: number | null;
  onScrubberFloorChange: (floor: number | null) => void;
  xrayOverlay: boolean;
  onToggleXrayOverlay: () => void;
  onInspectRecallInAtlas: () => void;
  hasExtractPreset: boolean;
  canExtractPrevious: boolean;
  onExtractPrevious: () => void;
  pendingRuleSegment?: MemoryRuleSegment | null;
  onConsumePendingRuleSegment?: () => void;
}

export function MemoryDomainView({
  state,
  controller,
  selection,
  onSelect,
  scrubberFloor,
  onScrubberFloorChange,
  xrayOverlay,
  onToggleXrayOverlay,
  onInspectRecallInAtlas,
  hasExtractPreset,
  canExtractPrevious,
  onExtractPrevious,
  pendingRuleSegment,
  onConsumePendingRuleSegment,
}: MemoryDomainViewProps) {
  const isExtracting = state.activeJobs.length > 0;
  const inspectorGraph = useMemo(() => {
    if (!state.projectedGraph || scrubberFloor === null) return state.projectedGraph;
    return sliceProjectedGraphAsOfFloor(
      state.projectedGraph,
      Math.max(0, Math.floor(scrubberFloor)),
      { preserveDeletions: true },
    );
  }, [state.projectedGraph, scrubberFloor]);

  if (state.memoryTab === 'atlas') {
    return (
      <div class="mg-atlas-stage">
        <GraphCanvas
          graph={state.projectedGraph}
          chapters={state.chapters}
          projectedCovenants={state.projectedCovenants}
          theme={state.settings.theme}
          maxFloor={scrubberFloor}
          selection={selection}
          onSelect={onSelect}
          lastRecall={state.lastRecall}
          xrayOverlay={xrayOverlay}
          onToggleXray={onToggleXrayOverlay}
          hasExtractPreset={hasExtractPreset}
          hasChronicleFloors={state.chronicle.length > 0}
          canExtractPrevious={canExtractPrevious}
          onGoConfigure={() => controller.setGeneralTab('models')}
          onGoRules={() => controller.setMemoryTab('rules')}
          onExtractPrevious={onExtractPrevious}
          isExtracting={isExtracting}
        />

        <TimeScrubber
          chronicle={state.chronicle}
          truncationPlan={state.truncationPlan}
          graph={state.projectedGraph}
          value={scrubberFloor}
          onChange={onScrubberFloorChange}
          hasInspectorOpen={selection !== null}
        />

        {selection && (
          <NodeInspector
            selection={selection}
            graph={inspectorGraph}
            branchGraph={state.projectedGraph}
            projectedCovenants={state.projectedCovenants}
            continuityAlerts={state.continuityAlerts}
            controller={controller}
            onSelect={onSelect}
            onClose={() => onSelect(null)}
          />
        )}
      </div>
    );
  }

  if (state.memoryTab === 'chronicle') {
    return (
      <ChronicleView
        chatId={state.chatId}
        chronicle={state.chronicle}
        truncationPlan={state.truncationPlan}
        projectedGraph={state.projectedGraph}
        activeJobs={state.activeJobs}
        chapters={state.chapters}
        compactingChapter={state.compactingChapter}
        extractUserFloors={state.settings.trigger.extractUserFloors}
        includeFloor0InGraph={state.settings.truncation.includeFloor0InGraph}
        controller={controller}
      />
    );
  }

  if (state.memoryTab === 'xray') {
    return (
      <RecallXRayView
        chatId={state.chatId}
        lastRecall={state.lastRecall}
        lastStageBriefing={state.lastStageBriefing}
        graph={state.projectedGraph}
        chapters={state.chapters}
        settings={state.settings}
        controller={controller}
        onInspectInAtlas={onInspectRecallInAtlas}
        onOpenRetrievalSettings={() => controller.setMemoryTab('rules')}
      />
    );
  }

  return (
    <MemoryRulesView
      chatId={state.chatId}
      settings={state.settings}
      characterKey={state.characterKey}
      characterName={state.characterName}
      chronicle={state.chronicle}
      projectedGraph={state.projectedGraph}
      controller={controller}
      pendingSegment={pendingRuleSegment}
      onConsumePendingSegment={onConsumePendingRuleSegment}
    />
  );
}

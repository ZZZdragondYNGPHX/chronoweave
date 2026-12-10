import { Database, Filter, GitMerge, Scissors } from 'lucide-preact';
import { useState } from 'preact/hooks';
import type {
  FloorChronicleItem,
  MemoGraphController,
  MemoGraphSettings,
  ProjectedGraph,
} from '../../../types';
import { BudgetTriggerSection } from './BudgetTriggerSection';
import { GovernanceSection } from './GovernanceSection';
import { RetrievalRulesSection } from './RetrievalRulesSection';
import { TagCleaningSection } from './TagCleaningSection';

export type MemoryRuleSegment = 'retrieval' | 'budget' | 'tags' | 'governance';

interface MemoryRulesViewProps {
  chatId: string | null;
  settings: MemoGraphSettings;
  characterKey: string | null;
  characterName: string;
  chronicle: FloorChronicleItem[];
  projectedGraph: ProjectedGraph | null;
  controller: MemoGraphController;
  initialSegment?: MemoryRuleSegment;
}

const RULE_SEGMENTS: ReadonlyArray<{
  id: MemoryRuleSegment;
  label: string;
}> = [
  { id: 'retrieval', label: '检索模式' },
  { id: 'budget', label: '截断与预算' },
  { id: 'tags', label: '标签清洗' },
  { id: 'governance', label: '压缩与治理' },
];

export function MemoryRulesView({
  chatId,
  settings,
  characterKey,
  characterName,
  chronicle,
  projectedGraph,
  controller,
  initialSegment = 'retrieval',
}: MemoryRulesViewProps) {
  const [segment, setSegment] = useState<MemoryRuleSegment>(initialSegment);

  const renderSegmentIcon = (id: MemoryRuleSegment) => {
    if (id === 'retrieval') return <Database size={14} />;
    if (id === 'budget') return <Scissors size={14} />;
    if (id === 'tags') return <Filter size={14} />;
    return <GitMerge size={14} />;
  };

  return (
    <div class="mg-page mg-page--narrow">
      <div class="mg-segment-bar" role="tablist" aria-label="记忆规则分组">
        {RULE_SEGMENTS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={segment === item.id}
            class={`mg-segment-pill ${segment === item.id ? 'mg-segment-pill--active' : ''}`}
            onClick={() => setSegment(item.id)}
          >
            {renderSegmentIcon(item.id)}
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      {segment === 'retrieval' && (
        <RetrievalRulesSection
          settings={settings}
          controller={controller}
          onGoModels={() => controller.setGeneralTab('models')}
        />
      )}

      {segment === 'budget' && (
        <BudgetTriggerSection settings={settings} controller={controller} />
      )}

      {segment === 'tags' && (
        <TagCleaningSection
          chatId={chatId}
          settings={settings}
          characterKey={characterKey}
          characterName={characterName}
          chronicle={chronicle}
          controller={controller}
        />
      )}

      {segment === 'governance' && (
        <GovernanceSection
          settings={settings}
          projectedGraph={projectedGraph}
          controller={controller}
        />
      )}
    </div>
  );
}

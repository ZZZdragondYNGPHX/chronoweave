import {
  ChevronRight,
  Database,
  Filter,
  GitMerge,
  Scissors,
  Sparkles,
} from 'lucide-preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { detectMemoryMode, getMemoryModeLabel } from '../../../core/memoryMode';
import { applyMemoryProfile, matchesMemoryProfile } from '../../../core/memoryProfile';
import type {
  FloorChronicleItem,
  MemoGraphController,
  MemoGraphSettings,
  MemoryProfile,
  ProjectedGraph,
  TriggerMode,
  TruncationMode,
} from '../../../types';
import { SubViewFrame } from '../../components/SubViewFrame';
import { BudgetTriggerSection } from './BudgetTriggerSection';
import { ExtractionTriggerSection } from './ExtractionTriggerSection';
import { GovernanceSection } from './GovernanceSection';
import { RetrievalRulesSection } from './RetrievalRulesSection';
import { TagCleaningSection } from './TagCleaningSection';

export type MemoryRuleSegment = 'extraction' | 'budget' | 'retrieval' | 'tags' | 'governance';

interface MemoryRulesViewProps {
  chatId: string | null;
  settings: MemoGraphSettings;
  characterKey: string | null;
  characterName: string;
  chronicle: FloorChronicleItem[];
  projectedGraph: ProjectedGraph | null;
  controller: MemoGraphController;
  initialSegment?: MemoryRuleSegment;
  pendingSegment?: MemoryRuleSegment | null;
  onConsumePendingSegment?: () => void;
}

const TRIGGER_LABELS: Record<TriggerMode, { label: string; badge: string; tone: string }> = {
  manual_qr: { label: '手动抽取', badge: '手动', tone: 'mg-badge--muted' },
  auto_previous: { label: '自动抽取上楼层', badge: '自动·上楼', tone: 'mg-badge--success' },
};

const MEMORY_PROFILE_CARDS: ReadonlyArray<{
  profile: MemoryProfile;
  title: string;
  tag: string;
  desc: string;
}> = [
  {
    profile: 'economy',
    title: '轻量',
    tag: '极速省流',
    desc: '近 2 楼 · 8k · 1 楼尾韵',
  },
  {
    profile: 'balanced',
    title: '均衡',
    tag: '默认',
    desc: '近 3 楼 · 12k · 3 楼热桥接',
  },
  {
    profile: 'epic',
    title: '史诗',
    tag: '千楼精研',
    desc: '近 4 楼 · 16k · 4 楼热桥接 · 自动分章',
  },
];

const TRUNCATION_LABELS: Record<TruncationMode, string> = {
  regex: '受管正则',
  interceptor: '请求裁剪',
  disabled: '不主动截断',
};

const INJECT_POS_LABELS: Record<MemoGraphSettings['budget']['injectPosition'], string> = {
  in_chat: 'In-Chat',
  before_prompt: 'Before Prompt',
  after_prompt: 'After Prompt',
};

export function MemoryRulesView({
  chatId,
  settings,
  characterKey,
  characterName,
  chronicle,
  projectedGraph,
  controller,
  initialSegment,
  pendingSegment,
  onConsumePendingSegment,
}: MemoryRulesViewProps) {
  const [activeSubView, setActiveSubView] = useState<MemoryRuleSegment | null>(
    () => pendingSegment ?? initialSegment ?? null,
  );

  useEffect(() => {
    if (pendingSegment) {
      setActiveSubView(pendingSegment);
      onConsumePendingSegment?.();
    }
  }, [pendingSegment, onConsumePendingSegment]);

  const currentMemoryMode = useMemo(() => detectMemoryMode(settings), [settings]);
  const memoryModeLabel = getMemoryModeLabel(currentMemoryMode);
  const profileCustomized = !matchesMemoryProfile(settings, settings.memoryProfile);

  const activeExtractPreset = useMemo(
    () => settings.llmPresets.find((p) => p.id === settings.activeExtractPresetId) ?? null,
    [settings.llmPresets, settings.activeExtractPresetId],
  );

  const activeEnhancements = useMemo(() => {
    const items: string[] = [];
    if (
      settings.activeEmbeddingPresetId &&
      settings.embeddingPresets.some((p) => p.id === settings.activeEmbeddingPresetId)
    ) {
      items.push('Embedding');
    }
    if (
      settings.activeRerankPresetId &&
      settings.rerankPresets.some((p) => p.id === settings.activeRerankPresetId)
    ) {
      items.push('Rerank');
    }
    if (settings.retrieval.queryRewriteEnabled) items.push('Query 重写');
    if (settings.retrieval.decisionEnabled) items.push('Decision 裁判');
    return items;
  }, [settings]);

  const effectiveRulesSummary = useMemo(() => {
    const hasCharOverride = Boolean(
      characterKey && settings.characterRuleOverrides[characterKey],
    );
    const rules =
      hasCharOverride && characterKey
        ? settings.characterRuleOverrides[characterKey]
        : settings.tagRules;
    const enabledCount = rules.filter((r) => r.enabled).length;
    return {
      total: rules.length,
      enabled: enabledCount,
      hasCharOverride,
    };
  }, [characterKey, settings.characterRuleOverrides, settings.tagRules]);

  const triggerMeta = TRIGGER_LABELS[settings.trigger.mode] ?? TRIGGER_LABELS.manual_qr;

  if (activeSubView === 'extraction') {
    return (
      <SubViewFrame
        parentLabel="记忆规则"
        title="抽取与触发"
        badge={<span class={`mg-badge ${triggerMeta.tone}`}>{triggerMeta.label}</span>}
        onBack={() => setActiveSubView(null)}
      >
        <ExtractionTriggerSection settings={settings} controller={controller} />
      </SubViewFrame>
    );
  }

  if (activeSubView === 'budget') {
    return (
      <SubViewFrame
        parentLabel="记忆规则"
        title="截断与预算"
        badge={
          <span class="mg-badge mg-badge--entity mg-mono">
            近 {settings.truncation.keepRecentFloors} 楼
            {settings.truncation.maxSentTokens > 0
              ? ` / ${Math.round(settings.truncation.maxSentTokens / 1000)}k`
              : ''}{' '}
            · {settings.budget.totalTokens}t
          </span>
        }
        onBack={() => setActiveSubView(null)}
      >
        <BudgetTriggerSection settings={settings} controller={controller} />
      </SubViewFrame>
    );
  }

  if (activeSubView === 'retrieval') {
    return (
      <SubViewFrame
        parentLabel="记忆规则"
        title="记忆检索"
        badge={
          <span
            class={`mg-badge ${
              currentMemoryMode === 'custom' ? 'mg-badge--loop' : 'mg-badge--entity'
            }`}
          >
            {memoryModeLabel}
          </span>
        }
        onBack={() => setActiveSubView(null)}
      >
        <RetrievalRulesSection
          settings={settings}
          controller={controller}
          onGoModels={() => controller.setGeneralTab('models')}
        />
      </SubViewFrame>
    );
  }

  if (activeSubView === 'tags') {
    return (
      <SubViewFrame
        parentLabel="记忆规则"
        title="标签清洗"
        badge={
          <span class="mg-badge mg-badge--entity mg-mono">
            {effectiveRulesSummary.enabled}/{effectiveRulesSummary.total} 条生效
          </span>
        }
        onBack={() => setActiveSubView(null)}
      >
        <TagCleaningSection
          chatId={chatId}
          settings={settings}
          characterKey={characterKey}
          characterName={characterName}
          chronicle={chronicle}
          controller={controller}
        />
      </SubViewFrame>
    );
  }

  if (activeSubView === 'governance') {
    return (
      <SubViewFrame
        parentLabel="记忆规则"
        title="压缩与治理"
        badge={
          <span class="mg-badge mg-mono">
            {projectedGraph ? `${projectedGraph.entities.size} 实体` : '图谱未加载'}
          </span>
        }
        onBack={() => setActiveSubView(null)}
      >
        <GovernanceSection
          settings={settings}
          projectedGraph={projectedGraph}
          controller={controller}
        />
      </SubViewFrame>
    );
  }

  const hubCards: ReadonlyArray<{
    id: MemoryRuleSegment;
    title: string;
    summary: string;
    badgeLabel: string;
    badgeCls: string;
    icon: ReturnType<typeof Sparkles>;
    accent: 'entity' | 'event' | 'loop' | 'tom' | 'success';
  }> = [
    {
      id: 'extraction',
      title: '抽取与触发',
      summary: `${triggerMeta.label} · ${
        settings.trigger.extractUserFloors ? '单抽用户楼' : '合抽用户楼'
      }`,
      badgeLabel: triggerMeta.badge,
      badgeCls: triggerMeta.tone,
      icon: <Sparkles size={18} />,
      accent: 'event',
    },
    {
      id: 'budget',
      title: '截断与预算',
      summary: `近 ${settings.truncation.keepRecentFloors} 楼${
        settings.truncation.maxSentTokens > 0
          ? ` / ${Math.round(settings.truncation.maxSentTokens / 1000)}k`
          : ''
      } · 预算 ${settings.budget.totalTokens}t · ${
        INJECT_POS_LABELS[settings.budget.injectPosition]
      }`,
      badgeLabel: TRUNCATION_LABELS[settings.truncation.mode],
      badgeCls:
        settings.truncation.mode === 'disabled' ? 'mg-badge--muted' : 'mg-badge--entity',
      icon: <Scissors size={18} />,
      accent: 'entity',
    },
    {
      id: 'retrieval',
      title: '记忆检索',
      summary: `抽取：${activeExtractPreset ? activeExtractPreset.name : '未配置'} · ${
        activeEnhancements.length > 0 ? activeEnhancements.join(' · ') : '纯本地检索'
      }${
        settings.retrieval.rollRecallMode === 'reuse'
          ? ' · Roll保持上次'
          : settings.retrieval.rollRecallMode === 'ask'
            ? ' · Roll每次询问'
            : ''
      }`,
      badgeLabel: memoryModeLabel,
      badgeCls: currentMemoryMode === 'custom' ? 'mg-badge--loop' : 'mg-badge--entity',
      icon: <Database size={18} />,
      accent: 'tom',
    },
    {
      id: 'tags',
      title: '标签清洗',
      summary: `${
        effectiveRulesSummary.hasCharOverride
          ? `角色「${characterName}」已启用专属覆盖`
          : '当前使用全局清洗规则'
      } · 共 ${effectiveRulesSummary.total} 条规则`,
      badgeLabel: `${effectiveRulesSummary.enabled} 条生效`,
      badgeCls: 'mg-badge--success',
      icon: <Filter size={18} />,
      accent: 'success',
    },
    {
      id: 'governance',
      title: '压缩与治理',
      summary: `自动章节弧${
        settings.compaction.autoChapterEnabled
          ? `（每 ${settings.compaction.autoChapterInterval} 楼）`
          : '未开启'
      } · 切片向量保留${
        settings.compaction.spanVectorKeepRecentFloors === 0
          ? '全部楼层'
          : `近 ${settings.compaction.spanVectorKeepRecentFloors} 楼`
      }`,
      badgeLabel: projectedGraph ? `${projectedGraph.entities.size} 实体` : '待加载',
      badgeCls: 'mg-badge',
      icon: <GitMerge size={18} />,
      accent: 'loop',
    },
  ];

  return (
    <div class="mg-page mg-page--narrow">
      <div class="mg-hub-intro">
        <h2 class="mg-section-heading" style={{ margin: 0 }}>
          记忆规则中枢
        </h2>
      </div>

      <div class="mg-card mg-section-card" style={{ marginBottom: '16px' }}>
        <div class="mg-row-between" style={{ marginBottom: '12px' }}>
          <h3 class="mg-section-heading" style={{ margin: 0 }}>
            记忆档位
          </h3>
          {profileCustomized && (
            <span class="mg-badge mg-badge--loop">已自定义 · 点档位重置</span>
          )}
        </div>

        <div class="mg-mode-cards mg-mode-cards--3col" role="group" aria-label="记忆档位">
          {MEMORY_PROFILE_CARDS.map((item) => {
            const isSelected = settings.memoryProfile === item.profile;
            return (
              <button
                key={item.profile}
                type="button"
                aria-pressed={isSelected}
                class={`mg-mode-card ${isSelected ? 'mg-mode-card--active' : ''}`}
                onClick={() =>
                  void controller.updateSettings((prev) => applyMemoryProfile(prev, item.profile))
                }
              >
                <div class="mg-mode-card-head">
                  <span class="mg-mode-card-title">{item.title}</span>
                  <span
                    class={`mg-badge ${
                      isSelected
                        ? profileCustomized
                          ? 'mg-badge--loop'
                          : 'mg-badge--success'
                        : 'mg-mode-card-tag'
                    }`}
                  >
                    {isSelected && profileCustomized ? '已偏离' : item.tag}
                  </span>
                </div>
                <div class="mg-mode-card-desc">{item.desc}</div>
              </button>
            );
          })}
        </div>
      </div>

      <div class="mg-hub-grid" role="list" aria-label="记忆规则模块">
        {hubCards.map((card) => (
          <button
            key={card.id}
            type="button"
            role="listitem"
            class="mg-hub-card"
            onClick={() => setActiveSubView(card.id)}
          >
            <span class={`mg-hub-icon mg-hub-icon--${card.accent}`} aria-hidden="true">
              {card.icon}
            </span>

            <div class="mg-hub-card-main">
              <div class="mg-hub-card-top">
                <strong class="mg-hub-card-title">{card.title}</strong>
                <span class={`mg-badge ${card.badgeCls}`}>{card.badgeLabel}</span>
              </div>
              <p class="mg-hub-card-summary">{card.summary}</p>
            </div>

            <ChevronRight size={16} class="mg-hub-chevron" aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  );
}
